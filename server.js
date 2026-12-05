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

const MAX_USERNAME_LENGTH = 200;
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
  return value === "voice" ? "voice" : "text";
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
  return a.mode === b.mode && accepts(a, b) && accepts(b, a);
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
    country: countryLabel(joinerEntry.me),
    initiator: true
  });

  io.to(joinerId).emit("matched", {
    roomId,
    partnerId: waiterId,
    username: waiterEntry.username,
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

  const p = prefs.get(socketId) || { mode: "text", me: "ANY", want: "ANY" };

  const entry = {
    username: usernames.get(socketId) || "Guest",
    mode: p.mode,
    me: p.me,
    want: p.want,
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

io.on("connection", (socket) => {
  console.log("USER CONNECTED:", socket.id);

  usernames.set(socket.id, "Guest");

  socket.emit("online-count", io.engine.clientsCount);
  broadcastOnlineCount();

  // ----------------------------------
  // START CHAT
  // ----------------------------------

  socket.on("start-chat", (data) => {
    const info = data && typeof data === "object" ? data : {};

    usernames.set(
      socket.id,
      cleanUsername(typeof data === "string" ? data : info.username)
    );

    prefs.set(socket.id, {
      mode: cleanMode(info.mode),
      me: cleanCountry(info.me),
      want: cleanCountry(info.country)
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

    leaveChat(socket.id, true);

    usernames.delete(socket.id);
    prefs.delete(socket.id);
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

server.listen(PORT, "0.0.0.0", () => {
  console.log(`TalkToSmile server running on port ${PORT}`);
  console.log("Allowed origins:", allowAllOrigins ? "ALL" : allowedOrigins.join(", "));
});
