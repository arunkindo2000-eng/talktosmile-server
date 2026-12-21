const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);

// ======================================
// CONFIGURATION
// ======================================

const PORT = process.env.PORT || 3000;

const allowedOrigins = (
  process.env.ALLOWED_ORIGINS ||
  "https://talktosmile.online,https://www.talktosmile.online"
)
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

const allowAllOrigins = allowedOrigins.includes("*");

const MAX_USERNAME_LENGTH = 20;
const MAX_MESSAGE_LENGTH = 500;
const RELAX_AFTER_MS = 20000; // after this, a country filter is dropped so nobody waits forever

// Country codes shown in the setup page (self-declared by users).
const COUNTRY_NAMES = {
  IN: "🇮🇳 India", US: "🇺🇸 United States", GB: "🇬🇧 United Kingdom",
  PK: "🇵🇰 Pakistan", BD: "🇧🇩 Bangladesh", NP: "🇳🇵 Nepal", LK: "🇱🇰 Sri Lanka",
  AE: "🇦🇪 UAE", SA: "🇸🇦 Saudi Arabia", CA: "🇨🇦 Canada", AU: "🇦🇺 Australia",
  DE: "🇩🇪 Germany", FR: "🇫🇷 France", TR: "🇹🇷 Turkey", EG: "🇪🇬 Egypt",
  NG: "🇳🇬 Nigeria", ZA: "🇿🇦 South Africa", BR: "🇧🇷 Brazil", PH: "🇵🇭 Philippines",
  ID: "🇮🇩 Indonesia", MY: "🇲🇾 Malaysia", SG: "🇸🇬 Singapore"
};

app.set("trust proxy", 1);

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (!origin || allowAllOrigins || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      console.warn("BLOCKED ORIGIN:", origin);
      return callback(null, false);
    },
    methods: ["GET", "POST"]
  },
  transports: ["websocket", "polling"],
  pingInterval: 25000,
  pingTimeout: 20000,
  connectTimeout: 20000,
  maxHttpBufferSize: 1e5
});

app.use(express.json({ limit: "10kb" }));

// Optional: save group chat history permanently in Firestore.
// Without FIREBASE_SERVICE_ACCOUNT the history is kept in memory (lost when the server restarts).
let db = null;

if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const admin = require("firebase-admin");

    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
    });

    db = admin.firestore();
    console.log("Firestore history enabled");
  } catch (error) {
    console.warn("Firestore disabled:", error.message);
  }
}

// ======================================
// DATA
// ======================================

// Waiting users: socketId -> { username, mode, me, want, relaxed }
const waitingUsers = new Map();
// Active users: socketId -> partnerSocketId
const activeUsers = new Map();
// Room lookup: socketId -> roomId
const roomOf = new Map();
// Usernames: socketId -> username
const usernames = new Map();
// Chat preferences: socketId -> { mode, me, want }
const prefs = new Map();
// Timers that relax the country filter: socketId -> timeout
const relaxTimers = new Map();

const messageLimits = new Map();
const signalLimits = new Map();

// Safety: report / block / temporary ban (kept in memory, reset when the server restarts)
const clientIds = new Map();      // socketId -> persistent client id from the browser
const blocks = new Map();         // clientId -> Set of clientIds it blocked
const reportsAgainst = new Map(); // clientId -> [{ by, at }]
const bans = new Map();           // clientId (or "ip:x") -> banned-until timestamp
const reportLimits = new Map();

// Friends (the friend lists themselves live in each browser; the server only relays requests)
const onlineById = new Map();     // public ID -> Set of socket ids
const socketPid = new Map();      // socket id -> public ID
const friendRequests = new Map(); // "fromSocket>toSocket" -> timestamp
const invites = new Map();        // "fromSocket>toSocket" -> timestamp
const friendLimits = new Map();
const INVITE_TTL_MS = 60 * 1000;

const REPORT_REASONS = ["abuse", "sexual", "spam", "underage", "other"];
const REPORTS_TO_BAN = 3;                 // distinct reporters within the window
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
const BAN_MS = 60 * 60 * 1000;            // 1 hour
// IP bans can hit innocent people on shared mobile networks, so they are off by default.
const BAN_BY_IP = process.env.BAN_BY_IP === "true";

// Group chat
const GROUP_HISTORY_LIMIT = 50;                      // messages shown to someone who joins a room
const GROUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;  // saved history expires after 7 days (Firestore TTL on "expireAt")
const groupUsers = new Map();   // socketId -> { room, username, cid, uid }
const groupHistory = new Map(); // room -> last messages
const uidToCid = new Map();     // public short id -> clientId (used for reports)

// ======================================
// BASIC ROUTES
// ======================================

app.get("/", (req, res) => {
  res.json({
    name: "TalkToSmile Server",
    status: "running",
    features: [
      "Random matching",
      "Text and voice modes",
      "Country filter",
      "Report and block",
      "Group chat with saved history",
      "Visitor statistics",
      "Group voice rooms",
      "Video chat (1-to-1)",
      "WebRTC signaling",
      "Next stranger",
      "Disconnect"
    ]
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    online: io.engine.clientsCount,
    waiting: waitingUsers.size,
    chatting: activeUsers.size
  });
});

app.get("/ping", (req, res) => {
  res.status(200).send("pong");
});

// ======================================
// VISITOR STATISTICS (shown on the welcome page)
// ======================================

// Optional: add the number of visitors you had BEFORE this counter started (only a real number,
// for example from Google Analytics). Set STATS_BASE_TOTAL on the host.
const STATS_BASE_TOTAL = Math.max(0, parseInt(process.env.STATS_BASE_TOTAL || "0", 10) || 0);
const MAX_NEW_VISITORS_PER_IP_HOUR = 20;

const stats = { total: 0, returning: 0, todayKey: "", today: 0 };
const visitorCache = new Map(); // anonymous visitor hash -> { first, last, days }
const visitIpLimits = new Map();
let statsTimer = null;

// Day boundary in India time (UTC+5:30).
function dayKey() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function rollDay() {
  const key = dayKey();

  if (stats.todayKey !== key) {
    stats.todayKey = key;
    stats.today = 0;
  }
}

function scheduleStatsSave() {
  if (!db || statsTimer) return;

  statsTimer = setTimeout(async () => {
    statsTimer = null;

    try {
      await db.collection("stats").doc("site").set(stats, { merge: true });
    } catch (error) {
      console.warn("Stats save failed:", error.message);
    }
  }, 10000);

  if (statsTimer.unref) statsTimer.unref();
}

async function loadStats() {
  if (db) {
    try {
      const doc = await db.collection("stats").doc("site").get();

      if (doc.exists) {
        const saved = doc.data();
        stats.total = saved.total || 0;
        stats.returning = saved.returning || 0;
        stats.todayKey = saved.todayKey || "";
        stats.today = saved.today || 0;
      }
    } catch (error) {
      console.warn("Stats load failed:", error.message);
    }
  }

  rollDay();
}

// Counts one visitor. Only a hash of the browser id is kept, never the id itself or the IP.
async function registerVisit(cid, ip) {
  rollDay();

  const hash = crypto.createHash("sha1").update("visit:" + cid).digest("hex");
  let visitor = visitorCache.get(hash);

  if (!visitor && db) {
    try {
      const doc = await db.collection("siteVisitors").doc(hash).get();
      if (doc.exists) visitor = doc.data();
    } catch (error) {
      console.warn("Visitor lookup failed:", error.message);
    }
  }

  const today = stats.todayKey;
  let changed = false;

  if (!visitor) {
    // Stop one network from inflating the numbers with made-up ids.
    if (!isWithinLimit(visitIpLimits, ip, MAX_NEW_VISITORS_PER_IP_HOUR, 60 * 60 * 1000)) return;

    visitor = { first: today, last: today, days: 1 };
    stats.total += 1;
    stats.today += 1;
    changed = true;
  } else if (visitor.last !== today) {
    visitor.last = today;
    visitor.days = (visitor.days || 1) + 1;
    stats.today += 1;

    // "Comes back regularly" = visited on at least 2 different days.
    if (visitor.days === 2) stats.returning += 1;
    changed = true;
  }

  visitorCache.set(hash, visitor);

  if (visitorCache.size > 5000) {
    visitorCache.delete(visitorCache.keys().next().value);
  }

  if (changed) {
    if (db) db.collection("siteVisitors").doc(hash).set(visitor).catch(() => {});
    scheduleStatsSave();
  }
}

function publicStats() {
  rollDay();

  return {
    total: stats.total + STATS_BASE_TOTAL,
    returning: stats.returning,
    today: stats.today,
    online: io.engine.clientsCount
  };
}

function statsHeaders(req, res) {
  const origin = req.headers.origin;

  if (origin && (allowAllOrigins || allowedOrigins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader("Cache-Control", "no-store");
}

app.get("/stats", (req, res) => {
  statsHeaders(req, res);
  res.json(publicStats());
});

// The welcome page calls this once per page load: it counts the visit and returns the numbers.
app.get("/visit", async (req, res) => {
  statsHeaders(req, res);

  const cid = cleanClientId(req.query.cid, null);
  const agent = String(req.headers["user-agent"] || "");

  if (cid && !/bot|crawl|spider|headless|lighthouse|preview/i.test(agent)) {
    try {
      await registerVisit(cid, req.ip);
    } catch (error) {
      console.warn("Visit failed:", error.message);
    }
  }

  res.json(publicStats());
});

// Clean old entries from the rate-limit map.
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;

  for (const [key, times] of visitIpLimits) {
    if (!times.length || times[times.length - 1] < cutoff) visitIpLimits.delete(key);
  }
}, 10 * 60 * 1000).unref();

// ======================================
// ONLINE COUNT
// ======================================

function broadcastOnlineCount() {
  io.emit("online-count", io.engine.clientsCount);
}

// ======================================
// HELPERS
// ======================================

function cleanUsername(value) {
  if (typeof value !== "string") return "Guest";

  const name = value
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .trim()
    .slice(0, MAX_USERNAME_LENGTH);

  return name || "Guest";
}

// Returns a valid 2-letter code from the list, otherwise "ANY".
function cleanCountry(value) {
  if (typeof value !== "string") return "ANY";
  const code = value.trim().toUpperCase();
  return COUNTRY_NAMES[code] ? code : "ANY";
}

function cleanMode(value) {
  return value === "voice" || value === "video" ? value : "text";
}

function cleanClientId(value, fallback) {
  if (typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value)) return value;
  return fallback;
}

function getIp(socket) {
  const xff = socket.handshake.headers["x-forwarded-for"];
  const raw = (typeof xff === "string" ? xff.split(",")[0] : socket.handshake.address) || "";
  return "ip:" + raw.trim();
}

function banRemainingMs(cid, ip) {
  const now = Date.now();
  let left = 0;

  for (const key of BAN_BY_IP ? [cid, ip] : [cid]) {
    const until = bans.get(key);
    if (!until) continue;

    if (until <= now) {
      bans.delete(key);
      continue;
    }

    left = Math.max(left, until - now);
  }

  return left;
}

function isBlocked(a, b) {
  return Boolean((blocks.get(a) && blocks.get(a).has(b)) || (blocks.get(b) && blocks.get(b).has(a)));
}

// ---- Group chat helpers ----

function groupRoomName(country) {
  return "grp-" + (country === "ANY" ? "GLOBAL" : country);
}

function groupLabel(country) {
  return country === "ANY" ? "🌍 Global Lounge" : COUNTRY_NAMES[country] + " Room";
}

function roomCount(room) {
  const members = io.sockets.adapter.rooms.get(room);
  return members ? members.size : 0;
}

async function loadGroupHistory(room) {
  if (!groupHistory.has(room)) {
    let list = [];

    if (db) {
      try {
        const snap = await db
          .collection("groupRooms").doc(room).collection("messages")
          .orderBy("ts", "desc")
          .limit(GROUP_HISTORY_LIMIT)
          .get();

        list = snap.docs
          .map((d) => {
            const m = d.data();
            return { id: m.id, uid: m.uid, username: m.username, text: m.text, ts: m.ts };
          })
          .reverse();
      } catch (error) {
        console.warn("History load failed:", error.message);
      }
    }

    if (!groupHistory.has(room)) groupHistory.set(room, list);
  }

  return groupHistory.get(room);
}

function pushGroupHistory(room, msg) {
  const list = groupHistory.get(room) || [];

  list.push(msg);
  while (list.length > GROUP_HISTORY_LIMIT) list.shift();

  groupHistory.set(room, list);
}

function saveGroupMessage(room, msg) {
  if (!db) return;

  db.collection("groupRooms").doc(room).collection("messages")
    .add({ ...msg, expireAt: new Date(Date.now() + GROUP_RETENTION_MS) })
    .catch((error) => console.warn("History save failed:", error.message));
}

function leaveGroup(socketId) {
  const user = groupUsers.get(socketId);
  if (!user) return;

  groupUsers.delete(socketId);

  const target = io.sockets.sockets.get(socketId);
  if (target) target.leave(user.room);

  io.to(user.room).emit("group-count", roomCount(user.room));
  io.to(user.room).emit("group-system", `${user.username} left the room`);
}

// Records a report. Returns true if the reported user just got a temporary ban.
function registerReport(reporter, reported, reportedSocketId, reason, username) {
  const now = Date.now();

  const list = (reportsAgainst.get(reported) || []).filter(
    (r) => now - r.at < REPORT_WINDOW_MS
  );

  if (!list.some((r) => r.by === reporter)) list.push({ by: reporter, at: now });
  reportsAgainst.set(reported, list);

  // Only the reason and username are logged. Chat messages are never logged.
  console.warn(`REPORT: reason=${reason} user="${username}" id=${reported} reports=${list.length}`);

  if (list.length < REPORTS_TO_BAN) return false;

  bans.set(reported, now + BAN_MS);

  const target = reportedSocketId && io.sockets.sockets.get(reportedSocketId);

  if (BAN_BY_IP && target) bans.set(getIp(target), now + BAN_MS);

  console.warn(`TEMP BAN (${BAN_MS / 60000} min): ${reported}`);

  if (target) target.emit("banned", { minutes: BAN_MS / 60000 });

  return true;
}

// Short public ID derived from the browser's client id. The same browser always gets the same ID.
function publicId(cid) {
  return crypto.createHash("sha1").update(String(cid)).digest("hex").slice(0, 6).toUpperCase();
}

function trackOnline(socketId, cid) {
  const pid = publicId(cid);
  const old = socketPid.get(socketId);

  if (old && old !== pid) {
    const oldSet = onlineById.get(old);
    if (oldSet) {
      oldSet.delete(socketId);
      if (!oldSet.size) onlineById.delete(old);
    }
  }

  socketPid.set(socketId, pid);
  if (!onlineById.has(pid)) onlineById.set(pid, new Set());
  onlineById.get(pid).add(socketId);
}

function untrackOnline(socketId) {
  const pid = socketPid.get(socketId);
  socketPid.delete(socketId);
  if (!pid) return;

  const set = onlineById.get(pid);
  if (set) {
    set.delete(socketId);
    if (!set.size) onlineById.delete(pid);
  }
}

function acceptFriend(requesterId, accepterId) {
  const info = (sid) => ({
    id: publicId(clientIds.get(sid) || sid),
    username: usernames.get(sid) || "Guest",
    country: countryLabel((prefs.get(sid) || {}).me)
  });

  io.to(requesterId).emit("friend-accepted", info(accepterId));
  io.to(accepterId).emit("friend-accepted", info(requesterId));
}

function countryLabel(code) {
  return COUNTRY_NAMES[code] || "";
}

function removeFromWaiting(socketId) {
  waitingUsers.delete(socketId);

  const timer = relaxTimers.get(socketId);
  if (timer) {
    clearTimeout(timer);
    relaxTimers.delete(socketId);
  }
}

function getPartner(socketId) {
  return activeUsers.get(socketId);
}

function getRoom(socketId) {
  return roomOf.get(socketId) || null;
}

function isWithinLimit(map, socketId, maxCount, windowMs) {
  const now = Date.now();

  const recent = (map.get(socketId) || []).filter(
    (timestamp) => now - timestamp < windowMs
  );

  if (recent.length >= maxCount) {
    map.set(socketId, recent);
    return false;
  }

  recent.push(now);
  map.set(socketId, recent);

  return true;
}

// Does user x accept user y? (x wants a country, y says where they are from)
function accepts(x, y) {
  return x.relaxed || x.want === "ANY" || y.me === x.want;
}

// Same mode (text/voice) and both sides accept each other.
function compatible(a, b) {
  return a.mode === b.mode && !isBlocked(a.cid, b.cid) && accepts(a, b) && accepts(b, a);
}

// ======================================
// END ACTIVE CHAT
// ======================================

function leaveChat(socketId, notifyPartner = true) {
  removeFromWaiting(socketId);

  const partnerId = getPartner(socketId);

  if (!partnerId) return;

  activeUsers.delete(socketId);
  activeUsers.delete(partnerId);

  friendRequests.delete(`${socketId}>${partnerId}`);
  friendRequests.delete(`${partnerId}>${socketId}`);

  roomOf.delete(socketId);
  roomOf.delete(partnerId);

  if (notifyPartner) {
    io.to(partnerId).emit("partner-disconnected");
  }
}

// ======================================
// RANDOM MATCHING
// ======================================

// Creates the room and tells both users. `joiner` is the socket that just arrived.
function pair(joinerId, joinerEntry, waiterId, waiterEntry) {
  removeFromWaiting(joinerId);
  removeFromWaiting(waiterId);

  const roomId = crypto.randomUUID();

  activeUsers.set(joinerId, waiterId);
  activeUsers.set(waiterId, joinerId);

  roomOf.set(joinerId, roomId);
  roomOf.set(waiterId, roomId);

  // First waiting user becomes the WebRTC initiator.
  io.to(waiterId).emit("matched", {
    roomId,
    partnerId: joinerId,
    username: joinerEntry.username,
    pid: publicId(joinerEntry.cid),
    country: countryLabel(joinerEntry.me),
    initiator: true
  });

  io.to(joinerId).emit("matched", {
    roomId,
    partnerId: waiterId,
    username: waiterEntry.username,
    pid: publicId(waiterEntry.cid),
    country: countryLabel(waiterEntry.me),
    initiator: false
  });

  console.log(
    `MATCH [${joinerEntry.mode}]: ${waiterEntry.username} <-> ${joinerEntry.username}`
  );
}

function findCompatibleWaiter(entry, selfId) {
  for (const [waitingId, other] of [...waitingUsers.entries()]) {
    const stillConnected = io.sockets.sockets.has(waitingId);

    if (!stillConnected) {
      removeFromWaiting(waitingId);
      continue;
    }

    if (
      waitingId !== selfId &&
      !activeUsers.has(waitingId) &&
      compatible(entry, other)
    ) {
      return waitingId;
    }
  }

  return null;
}

// After a while, stop insisting on the chosen country so users are not stuck.
function scheduleRelax(socketId) {
  const entry = waitingUsers.get(socketId);
  if (!entry || entry.want === "ANY") return;

  const timer = setTimeout(() => {
    relaxTimers.delete(socketId);

    const current = waitingUsers.get(socketId);
    if (!current) return;

    current.relaxed = true;

    const partnerId = findCompatibleWaiter(current, socketId);

    if (partnerId) {
      pair(socketId, current, partnerId, waitingUsers.get(partnerId));
    }
  }, RELAX_AFTER_MS);

  relaxTimers.set(socketId, timer);
}

function findMatch(socket) {
  if (!socket.connected) return;

  const socketId = socket.id;

  leaveChat(socketId, true);
  removeFromWaiting(socketId);

  const p = prefs.get(socketId) || { mode: "text", me: "ANY", want: "ANY", cid: socketId };

  const entry = {
    username: usernames.get(socketId) || "Guest",
    mode: p.mode,
    me: p.me,
    want: p.want,
    cid: p.cid,
    relaxed: false
  };

  const partnerId = findCompatibleWaiter(entry, socketId);

  if (!partnerId) {
    waitingUsers.set(socketId, entry);
    socket.emit("waiting");
    scheduleRelax(socketId);
    return;
  }

  pair(socketId, entry, partnerId, waitingUsers.get(partnerId));
}

// ======================================
// SOCKET CONNECTION
// ======================================

// Group voice rooms (see voice-rooms.js)
const voiceRooms = require("./voice-rooms")({
  io, cleanClientId, cleanUsername, banRemainingMs, getIp, isWithinLimit,
  registerReport, publicId, leaveChat, leaveGroup, clientIds, usernames, trackOnline
});

io.on("connection", (socket) => {
  console.log("USER CONNECTED:", socket.id);

  voiceRooms.attach(socket);

  usernames.set(socket.id, "Guest");

  socket.emit("online-count", io.engine.clientsCount);
  broadcastOnlineCount();

  // ----------------------------------
  // START CHAT
  // ----------------------------------

  // The browser says hello with its client id so it can see its own ID before chatting.
  socket.on("hello", (data) => {
    const cid = cleanClientId(data && data.cid, socket.id);

    clientIds.set(socket.id, cid);
    trackOnline(socket.id, cid);
    socket.emit("your-id", { id: publicId(cid) });
  });

  socket.on("start-chat", (data) => {
    const info = data && typeof data === "object" ? data : {};

    usernames.set(
      socket.id,
      cleanUsername(typeof data === "string" ? data : info.username)
    );

    const cid = cleanClientId(info.cid, socket.id);
    clientIds.set(socket.id, cid);
    trackOnline(socket.id, cid);
    socket.emit("your-id", { id: publicId(cid) });

    const left = banRemainingMs(cid, getIp(socket));

    if (left > 0) {
      socket.emit("banned", { minutes: Math.ceil(left / 60000) });
      return;
    }

    prefs.set(socket.id, {
      mode: cleanMode(info.mode),
      me: cleanCountry(info.me),
      want: cleanCountry(info.country),
      cid
    });

    findMatch(socket);
  });

  socket.on("next-stranger", () => {
    findMatch(socket);
  });

  socket.on("stop-chat", () => {
    leaveChat(socket.id, true);
    socket.emit("chat-stopped");
  });

  // ----------------------------------
  // TEXT MESSAGE
  // ----------------------------------

  socket.on("message", (data) => {
    if (!isWithinLimit(messageLimits, socket.id, 15, 5000)) return;

    const partnerId = getPartner(socket.id);
    if (!partnerId) return;

    const text = typeof data === "string" ? data : data?.text;
    if (typeof text !== "string") return;

    const message = text.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!message) return;

    io.to(partnerId).emit("message", {
      text: message,
      username: usernames.get(socket.id) || "Guest"
    });
  });

  // ----------------------------------
  // REPORT USER
  // ----------------------------------

  // ----------------------------------
  // FRIENDS
  // ----------------------------------

  socket.on("friend-request", () => {
    if (!isWithinLimit(friendLimits, socket.id, 5, 60000)) return;

    const partnerId = getPartner(socket.id);
    if (!partnerId) return;

    const myCid = clientIds.get(socket.id);
    const theirCid = clientIds.get(partnerId);

    if (!myCid || !theirCid || myCid === theirCid || isBlocked(myCid, theirCid)) return;

    // If they already asked us, it is a match.
    if (friendRequests.has(`${partnerId}>${socket.id}`)) {
      friendRequests.delete(`${partnerId}>${socket.id}`);
      acceptFriend(partnerId, socket.id);
      return;
    }

    friendRequests.set(`${socket.id}>${partnerId}`, Date.now());

    io.to(partnerId).emit("friend-request", {
      id: publicId(myCid),
      username: usernames.get(socket.id) || "Guest"
    });

    socket.emit("friend-request-sent");
  });

  socket.on("friend-accept", () => {
    const partnerId = getPartner(socket.id);
    if (!partnerId) return;

    const key = `${partnerId}>${socket.id}`;
    if (!friendRequests.has(key)) return;

    friendRequests.delete(key);
    acceptFriend(partnerId, socket.id);
  });

  socket.on("friends-status", (data) => {
    if (!isWithinLimit(friendLimits, socket.id, 30, 60000)) return;

    const myCid = clientIds.get(socket.id);
    const ids = Array.isArray(data && data.ids) ? data.ids.slice(0, 100) : [];

    const online = ids.filter((id) => {
      if (typeof id !== "string" || !/^[0-9A-F]{6}$/.test(id)) return false;

      return [...(onlineById.get(id) || [])].some((sid) => {
        const cid = clientIds.get(sid);
        return sid !== socket.id && cid && cid !== myCid && !isBlocked(myCid, cid);
      });
    });

    socket.emit("friends-online", { online });
  });

  socket.on("invite-friend", (data) => {
    if (!isWithinLimit(friendLimits, socket.id, 8, 60000)) return;

    const id = data && typeof data.id === "string" ? data.id : "";
    const myCid = clientIds.get(socket.id);
    if (!myCid || !/^[0-9A-F]{6}$/.test(id)) return;

    const target = [...(onlineById.get(id) || [])].find((sid) => {
      const cid = clientIds.get(sid);
      return sid !== socket.id && cid && cid !== myCid && !isBlocked(myCid, cid);
    });

    if (!target) {
      socket.emit("invite-result", { ok: false, reason: "offline" });
      return;
    }

    invites.set(`${socket.id}>${target}`, Date.now());

    io.to(target).emit("friend-invite", {
      id: publicId(myCid),
      username: usernames.get(socket.id) || "Guest"
    });

    socket.emit("invite-result", { ok: true });
  });

  socket.on("invite-accept", (data) => {
    const id = data && typeof data.id === "string" ? data.id : "";
    const now = Date.now();

    const inviter = [...(onlineById.get(id) || [])].find((sid) => {
      const sent = invites.get(`${sid}>${socket.id}`);
      return sent && now - sent < INVITE_TTL_MS;
    });

    if (!inviter) {
      socket.emit("invite-result", { ok: false, reason: "expired" });
      return;
    }

    invites.delete(`${inviter}>${socket.id}`);

    for (const sid of [inviter, socket.id]) {
      leaveChat(sid, true);
      leaveGroup(sid);
    }

    const entryOf = (sid) => ({
      username: usernames.get(sid) || "Guest",
      mode: "text",
      me: (prefs.get(sid) || {}).me || "ANY",
      want: "ANY",
      cid: clientIds.get(sid) || sid,
      relaxed: true
    });

    pair(socket.id, entryOf(socket.id), inviter, entryOf(inviter));
  });

  socket.on("invite-block", (data) => {
    const id = data && typeof data.id === "string" ? data.id : "";
    const me = clientIds.get(socket.id);
    if (!me || !/^[0-9A-F]{6}$/.test(id)) return;

    for (const sid of onlineById.get(id) || []) {
      const other = clientIds.get(sid);

      if (other && other !== me) {
        if (!blocks.has(me)) blocks.set(me, new Set());
        if (blocks.get(me).size < 200) blocks.get(me).add(other);
      }
    }
  });

  socket.on("report-user", (data) => {
    if (!isWithinLimit(reportLimits, socket.id, 5, 60000)) return;

    const partnerId = getPartner(socket.id);
    if (!partnerId) return;

    const reason = REPORT_REASONS.includes(data && data.reason) ? data.reason : "other";
    const reporter = clientIds.get(socket.id) || socket.id;
    const reported = clientIds.get(partnerId) || partnerId;

    socket.emit("report-ack");

    if (registerReport(reporter, reported, partnerId, reason, usernames.get(partnerId))) {
      leaveChat(partnerId, true);
    }
  });

  // ----------------------------------
  // BLOCK USER (then find someone new)
  // ----------------------------------

  socket.on("block-user", () => {
    const partnerId = getPartner(socket.id);

    if (partnerId) {
      const me = clientIds.get(socket.id) || socket.id;
      const other = clientIds.get(partnerId) || partnerId;

      if (!blocks.has(me)) blocks.set(me, new Set());
      if (blocks.get(me).size < 200) blocks.get(me).add(other);
    }

    findMatch(socket);
  });

  // ----------------------------------
  // GROUP CHAT
  // ----------------------------------

  socket.on("join-group", async (data) => {
    const info = data && typeof data === "object" ? data : {};
    const cid = cleanClientId(info.cid, socket.id);
    const left = banRemainingMs(cid, getIp(socket));

    if (left > 0) {
      socket.emit("banned", { minutes: Math.ceil(left / 60000) });
      return;
    }

    leaveChat(socket.id, true);
    leaveGroup(socket.id);

    const username = cleanUsername(info.username);
    const country = cleanCountry(info.country);
    const room = groupRoomName(country);
    const uid = crypto.createHash("sha1").update(cid).digest("hex").slice(0, 6);

    clientIds.set(socket.id, cid);
    trackOnline(socket.id, cid);
    usernames.set(socket.id, username);
    uidToCid.set(uid, cid);
    groupUsers.set(socket.id, { room, username, cid, uid });
    socket.join(room);

    const history = await loadGroupHistory(room);

    // The user may have left while the history was loading.
    if (!groupUsers.has(socket.id)) return;

    socket.emit("group-joined", { label: groupLabel(country), uid, id: publicId(cid), count: roomCount(room) });
    socket.emit("group-history", history);

    io.to(room).emit("group-count", roomCount(room));
    socket.to(room).emit("group-system", `${username} joined the room`);
  });

  socket.on("leave-group", () => leaveGroup(socket.id));

  socket.on("group-message", (data) => {
    const user = groupUsers.get(socket.id);
    if (!user) return;

    if (!isWithinLimit(messageLimits, socket.id, 15, 5000)) return;

    const text = typeof data === "string" ? data : data && data.text;
    if (typeof text !== "string") return;

    const body = text.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!body) return;

    const msg = {
      id: crypto.randomUUID(),
      uid: user.uid,
      username: user.username,
      text: body,
      ts: Date.now()
    };

    pushGroupHistory(user.room, msg);
    saveGroupMessage(user.room, msg);

    io.to(user.room).emit("group-message", msg);
  });

  socket.on("group-report", (data) => {
    if (!isWithinLimit(reportLimits, socket.id, 5, 60000)) return;

    const user = groupUsers.get(socket.id);
    if (!user) return;

    const uid = data && typeof data.uid === "string" ? data.uid : "";
    const reported = uidToCid.get(uid);

    if (!reported || reported === user.cid) {
      socket.emit("report-ack");
      return;
    }

    const reason = REPORT_REASONS.includes(data.reason) ? data.reason : "other";

    let targetSocketId = null;
    let targetName = "unknown";

    for (const [sid, member] of groupUsers) {
      if (member.uid === uid) {
        targetSocketId = sid;
        targetName = member.username;
        break;
      }
    }

    const banned = registerReport(user.cid, reported, targetSocketId, reason, targetName);

    socket.emit("report-ack");

    if (banned && targetSocketId) leaveGroup(targetSocketId);
  });

  // ==================================
  // WEBRTC SIGNALING
  // ==================================

  function forwardSignal(eventName, data) {
    if (!isWithinLimit(signalLimits, socket.id, 200, 10000)) return;

    const partnerId = getPartner(socket.id);
    if (!partnerId) return;

    const roomId = getRoom(socket.id);
    if (!roomId) return;

    if (
      data &&
      typeof data === "object" &&
      data.roomId &&
      data.roomId !== roomId
    ) {
      return;
    }

    io.to(partnerId).emit(eventName, data);
  }

  socket.on("offer", (data) => forwardSignal("offer", data));
  socket.on("answer", (data) => forwardSignal("answer", data));
  socket.on("ice-candidate", (data) => forwardSignal("ice-candidate", data));

  socket.on("voice-end", () => {
    const partnerId = getPartner(socket.id);

    if (partnerId) {
      io.to(partnerId).emit("voice-end");
    }
  });

  // ----------------------------------
  // DISCONNECT
  // ----------------------------------

  socket.on("disconnect", (reason) => {
    console.log("USER DISCONNECTED:", socket.id, reason);

    voiceRooms.leave(socket.id);
    leaveChat(socket.id, true);
    leaveGroup(socket.id);

    usernames.delete(socket.id);
    prefs.delete(socket.id);
    clientIds.delete(socket.id);
    reportLimits.delete(socket.id);
    friendLimits.delete(socket.id);
    untrackOnline(socket.id);
    messageLimits.delete(socket.id);
    signalLimits.delete(socket.id);

    broadcastOnlineCount();
  });
});

// ======================================
// ERROR HANDLING AND SHUTDOWN
// ======================================

process.on("unhandledRejection", (error) => {
  console.error("UNHANDLED REJECTION:", error);
});

process.on("uncaughtException", (error) => {
  console.error("UNCAUGHT EXCEPTION:", error);
});

function shutdown(signal) {
  console.log(`${signal} received. Shutting down...`);

  io.close(() => {
    server.close(() => process.exit(0));
  });

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ======================================
// SERVER START
// ======================================

// ======================================
// TELEGRAM FRIENDS BOT (only runs when BOT_TOKEN is set)
// ======================================

if (process.env.BOT_TOKEN) {
  try {
    require("./telegram-bot")(app);
  } catch (error) {
    console.error("Telegram bot failed to start:", error.message);
  }
}

loadStats();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`TalkToSmile server running on port ${PORT}`);
  console.log("Allowed origins:", allowAllOrigins ? "ALL" : allowedOrigins.join(", "));
});
