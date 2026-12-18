"use strict";
// Group voice rooms. People join a room, the leader (admin) can manage it.
// Audio goes directly between the people (mesh), this file only handles rooms, roles and signaling.

const crypto = require("crypto");

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_ROOMS = 60;
const MIN_PEOPLE = 2;
const MAX_PEOPLE = 8;
const DEFAULT_PEOPLE = 6;
const MAX_MODS = 2;
const MAX_BANS = 100;

module.exports = function createVoiceRooms(deps) {
  const {
    io, cleanClientId, cleanUsername, banRemainingMs, getIp, isWithinLimit,
    registerReport, publicId, leaveChat, leaveGroup, clientIds, usernames, trackOnline
  } = deps;

  const rooms = new Map();   // room id -> room
  const roomOf = new Map();  // socket id -> room id
  const limits = { create: new Map(), msg: new Map(), signal: new Map(), admin: new Map(), list: new Map(), report: new Map() };

  const channel = (room) => "vr:" + room.id;

  function newCode() {
    let code;

    do {
      code = Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join("");
    } while (rooms.has(code));

    return code;
  }

  const hashPass = (room, pass) =>
    crypto.createHash("sha256").update(room.id + ":" + pass).digest("hex");

  function cleanText(value, max, fallback) {
    if (typeof value !== "string") return fallback;
    const text = value.replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, max);
    return text || fallback;
  }

  const membersView = (room) =>
    [...room.members.entries()].map(([sid, m]) => ({
      sid, name: m.name, uid: m.uid, role: m.role, muted: m.muted, mic: m.mic
    }));

  const roomView = (room) => ({
    id: room.id,
    name: room.name,
    locked: room.locked,
    protected: Boolean(room.hash),
    isPublic: room.isPublic,
    max: room.max,
    newMuted: room.newMuted,
    count: room.members.size
  });

  function broadcast(room) {
    io.to(channel(room)).emit("vr-members", { room: roomView(room), members: membersView(room) });
  }

  function system(room, text) {
    io.to(channel(room)).emit("vr-system", { text });
  }

  function roomFor(socketId) {
    const id = roomOf.get(socketId);
    return id ? rooms.get(id) : null;
  }

  function addMember(room, socket, name, cid, role) {
    clientIds.set(socket.id, cid);
    trackOnline(socket.id, cid);
    usernames.set(socket.id, name);

    room.members.set(socket.id, {
      name, cid, uid: publicId(cid), role,
      muted: role === "member" && room.newMuted,
      mic: true
    });

    roomOf.set(socket.id, room.id);
    socket.join(channel(room));
  }

  function announceJoin(socket, room) {
    const me = room.members.get(socket.id);

    socket.emit("vr-joined", {
      room: roomView(room),
      you: { sid: socket.id, uid: me.uid, role: me.role },
      members: membersView(room)
    });

    broadcast(room);
    system(room, `${me.name} joined`);
  }

  function removeMember(socketId) {
    const room = roomFor(socketId);
    roomOf.delete(socketId);
    if (!room) return;

    const member = room.members.get(socketId);
    room.members.delete(socketId);

    const target = io.sockets.sockets.get(socketId);
    if (target) target.leave(channel(room));

    if (!room.members.size) {
      rooms.delete(room.id);
      return;
    }

    // If the leader left, the oldest moderator (or oldest member) becomes leader.
    if (member && member.role === "admin") {
      const all = [...room.members.values()];
      const next = all.find((m) => m.role === "mod") || all[0];

      next.role = "admin";
      next.muted = false;
      room.adminCid = next.cid;
      system(room, `${next.name} is now the room leader`);
    }

    if (member) system(room, `${member.name} left`);
    broadcast(room);
  }

  function kickMember(room, socketId, message, ban) {
    const member = room.members.get(socketId);
    if (!member) return;

    if (ban && room.banned.size < MAX_BANS) room.banned.add(member.cid);

    io.to(socketId).emit("vr-kicked", { message });
    removeMember(socketId);
  }

  function closeRoom(room, message) {
    for (const sid of [...room.members.keys()]) {
      io.to(sid).emit("vr-closed", { message });
      roomOf.delete(sid);

      const target = io.sockets.sockets.get(sid);
      if (target) target.leave(channel(room));
    }

    room.members.clear();
    rooms.delete(room.id);
  }

  function checkBan(socket, cid) {
    const left = banRemainingMs(cid, getIp(socket));

    if (left > 0) {
      socket.emit("banned", { minutes: Math.ceil(left / 60000) });
      return true;
    }

    return false;
  }

  function attach(socket) {
    const fail = (message) => socket.emit("vr-error", { message });

    socket.on("vr-list", () => {
      if (!isWithinLimit(limits.list, socket.id, 20, 60000)) return;

      const list = [...rooms.values()]
        .filter((r) => r.isPublic)
        .map(roomView)
        .sort((a, b) => b.count - a.count)
        .slice(0, 30);

      socket.emit("vr-rooms", list);
    });

    socket.on("vr-create", (data) => {
      const info = data && typeof data === "object" ? data : {};

      if (!isWithinLimit(limits.create, getIp(socket), 3, 60 * 60 * 1000)) {
        return fail("You created too many rooms. Please try again later.");
      }

      if (rooms.size >= MAX_ROOMS) return fail("Too many rooms right now. Please try again later.");

      const cid = cleanClientId(info.cid, socket.id);
      if (checkBan(socket, cid)) return;

      removeMember(socket.id);
      leaveChat(socket.id, true);
      leaveGroup(socket.id);

      const max = Math.min(MAX_PEOPLE, Math.max(MIN_PEOPLE, parseInt(info.max, 10) || DEFAULT_PEOPLE));
      const name = cleanUsername(info.username);

      const room = {
        id: newCode(),
        name: cleanText(info.name, 30, name + "'s room"),
        adminCid: cid,
        members: new Map(),
        locked: false,
        hash: null,
        isPublic: info.isPublic !== false,
        max,
        banned: new Set(),
        newMuted: false
      };

      const pass = typeof info.password === "string" ? info.password.slice(0, 40) : "";
      if (pass) room.hash = hashPass(room, pass);

      rooms.set(room.id, room);
      addMember(room, socket, name, cid, "admin");
      announceJoin(socket, room);
    });

    socket.on("vr-join", (data) => {
      const info = data && typeof data === "object" ? data : {};
      const id = String(info.room || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
      const room = rooms.get(id);

      if (!room) return fail("Room not found. Check the code.");

      const cid = cleanClientId(info.cid, socket.id);
      if (checkBan(socket, cid)) return;

      if (room.banned.has(cid)) return fail("You were removed from this room.");

      const alreadyIn = [...room.members.entries()].some(([sid, m]) => m.cid === cid && sid !== socket.id);
      if (alreadyIn) return fail("You are already in this room on another tab.");

      const hasAdmin = [...room.members.values()].some((m) => m.role === "admin");
      const returningLeader = cid === room.adminCid && !hasAdmin;

      if (room.members.size >= room.max && !room.members.has(socket.id)) return fail("This room is full.");
      if (room.locked && !returningLeader) return fail("This room is locked by the leader.");

      if (room.hash && !returningLeader) {
        const pass = typeof info.password === "string" ? info.password.slice(0, 40) : "";
        if (hashPass(room, pass) !== room.hash) return fail("Wrong password.");
      }

      removeMember(socket.id);
      leaveChat(socket.id, true);
      leaveGroup(socket.id);

      addMember(room, socket, cleanUsername(info.username), cid, returningLeader ? "admin" : "member");
      announceJoin(socket, room);
    });

    socket.on("vr-leave", () => {
      removeMember(socket.id);
      socket.emit("vr-left");
    });

    // WebRTC signaling between two people in the same room.
    socket.on("vr-signal", (data) => {
      if (!isWithinLimit(limits.signal, socket.id, 400, 10000)) return;

      const room = roomFor(socket.id);
      if (!room || !data || typeof data.to !== "string") return;
      if (data.to === socket.id || !room.members.has(data.to)) return;
      if (!data.data || typeof data.data !== "object") return;

      io.to(data.to).emit("vr-signal", { from: socket.id, data: data.data });
    });

    socket.on("vr-mic", (data) => {
      const room = roomFor(socket.id);
      if (!room) return;

      room.members.get(socket.id).mic = Boolean(data && data.on);
      broadcast(room);
    });

    socket.on("vr-message", (data) => {
      if (!isWithinLimit(limits.msg, socket.id, 12, 5000)) return;

      const room = roomFor(socket.id);
      const text = cleanText(data && data.text, 300, "");
      if (!room || !text) return;

      const me = room.members.get(socket.id);

      io.to(channel(room)).emit("vr-message", {
        sid: socket.id, name: me.name, uid: me.uid, text, ts: Date.now()
      });
    });

    // Leader / moderator actions.
    socket.on("vr-admin", (data) => {
      if (!isWithinLimit(limits.admin, socket.id, 40, 10000)) return;

      const room = roomFor(socket.id);
      if (!room || !data || typeof data.action !== "string") return;

      const me = room.members.get(socket.id);
      const isAdmin = me.role === "admin";
      const isMod = me.role === "mod";
      if (!isAdmin && !isMod) return;

      const target = typeof data.target === "string" ? room.members.get(data.target) : null;
      const targetSid = data.target;
      const canManage = target && targetSid !== socket.id && (isAdmin || (isMod && target.role === "member"));

      switch (data.action) {
        case "mute":
        case "unmute":
          if (!canManage) return;
          target.muted = data.action === "mute";
          return broadcast(room);

        case "kick":
          if (!canManage) return;
          system(room, `${target.name} was removed by ${me.name}`);
          return kickMember(room, targetSid, "You were removed from the room by the leader.", false);

        case "ban":
          if (!isAdmin || !target || targetSid === socket.id) return;
          system(room, `${target.name} was banned by ${me.name}`);
          return kickMember(room, targetSid, "You were banned from this room.", true);

        case "mod":
        case "unmod": {
          if (!isAdmin || !target || targetSid === socket.id || target.role === "admin") return;

          const mods = [...room.members.values()].filter((m) => m.role === "mod").length;
          if (data.action === "mod" && target.role === "member" && mods >= MAX_MODS) return;

          target.role = data.action === "mod" ? "mod" : "member";
          return broadcast(room);
        }

        case "transfer":
          if (!isAdmin || !target || targetSid === socket.id) return;

          me.role = "member";
          target.role = "admin";
          target.muted = false;
          room.adminCid = target.cid;
          system(room, `${target.name} is now the room leader`);
          return broadcast(room);

        case "lock":
        case "unlock":
          if (!isAdmin) return;
          room.locked = data.action === "lock";
          system(room, room.locked ? "Room locked. No new people can join." : "Room unlocked.");
          return broadcast(room);

        case "newmuted":
          if (!isAdmin) return;
          room.newMuted = Boolean(data.value);
          system(room, room.newMuted ? "New people will join muted." : "New people can speak when they join.");
          return broadcast(room);

        case "muteall":
        case "unmuteall":
          if (!isAdmin) return;
          for (const m of room.members.values()) {
            if (m.role === "member") m.muted = data.action === "muteall";
          }
          return broadcast(room);

        case "rename":
          if (!isAdmin) return;
          room.name = cleanText(data.value, 30, room.name);
          return broadcast(room);

        case "close":
          if (!isAdmin) return;
          return closeRoom(room, "The room was closed by the leader.");

        default:
      }
    });

    socket.on("vr-report", (data) => {
      if (!isWithinLimit(limits.report, socket.id, 5, 60000)) return;

      const room = roomFor(socket.id);
      if (!room || !data || typeof data.sid !== "string") return;

      const target = room.members.get(data.sid);
      const me = room.members.get(socket.id);
      if (!target || data.sid === socket.id) return;

      const reasons = ["abuse", "sexual", "spam", "underage", "other"];
      const reason = reasons.includes(data.reason) ? data.reason : "other";

      socket.emit("report-ack");

      const banned = registerReport(me.cid, target.cid, data.sid, reason, target.name);

      if (banned) {
        system(room, `${target.name} was removed after several reports`);
        removeMember(data.sid);
      }
    });
  }

  return { attach, leave: removeMember, roomCount: () => rooms.size };
};
