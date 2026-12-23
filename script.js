import { io } from "https://cdn.socket.io/4.7.5/socket.io.esm.min.js";

// ======================================
// CONFIG  (change SERVER_URL!)
// ======================================

// Your backend URL (Render / Railway etc). Must be https://
const SERVER_URL = "https://talktosmile-server.onrender.com";

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" }
  // Add a TURN server so voice works on mobile data / strict networks:
  // { urls: "turn:YOUR_TURN_HOST:3478", username: "USER", credential: "PASS" }
];

// ======================================
// FIREBASE (optional - chat works even if this fails)
// ======================================

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCv6ISry_cbpR89phb1D68wkM4V_DHQPQY",
  authDomain: "talktosmile-16bca.firebaseapp.com",
  projectId: "talktosmile-16bca",
  appId: "1:550139117184:web:2e43df28e41d034a44f065",
  measurementId: "G-3DN5B2TE4M"
};

const FIREBASE_VERSION = "10.12.2";
let analytics = null;
let logEventFn = null;

async function initFirebase() {
  if (FIREBASE_CONFIG.apiKey.startsWith("YOUR_")) return;

  try {
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/`;

    const [appMod, authMod, analyticsMod] = await Promise.all([
      import(base + "firebase-app.js"),
      import(base + "firebase-auth.js"),
      import(base + "firebase-analytics.js")
    ]);

    const app = appMod.initializeApp(FIREBASE_CONFIG);

    await authMod.signInAnonymously(authMod.getAuth(app)).catch(() => {});

    if (await analyticsMod.isSupported()) {
      analytics = analyticsMod.getAnalytics(app);
      logEventFn = analyticsMod.logEvent;
    }
  } catch (error) {
    console.warn("Firebase unavailable:", error);
  }
}

function track(name, params = {}) {
  try {
    if (analytics && logEventFn) logEventFn(analytics, name, params);
  } catch (error) {
    /* ignore analytics errors */
  }
}

// ======================================
// ELEMENTS
// ======================================

const $ = (id) => document.getElementById(id);

const usernameInput = $("usernameInput");
const onlineCount = $("onlineCount");
const onlineWrap = $("onlineWrap");
const onlineLabel = $("onlineLabel");
const statusEl = $("status");
const startBtn = $("startBtn");
const nextBtn = $("nextBtn");
const disconnectBtn = $("disconnectBtn");
const voiceBtn = $("voiceBtn");
const muteBtn = $("muteBtn");
const endVoiceBtn = $("endVoiceBtn");
const remoteAudio = $("remoteAudio");
const chatBox = $("chatBox");
const msgInput = $("msgInput");
const sendBtn = $("sendBtn");

// Added: chat preferences from the setup page, partner country, report / block
const prefs = window.TTS_PREFS || { mode: "text", type: "1to1", country: "ANY", me: "ANY" };
const partnerCountryEl = $("partnerCountry");

// Video (only used when the page is opened in video mode)
const wantVideo = prefs.mode === "video";
const remoteVideo = $("remoteVideo");
const localVideo = $("localVideo");
const videoBox = $("videoBox");
const revealBtn = $("revealBtn");
const camBtn = $("camBtn");
let pendingOffer = null;
const reportBtn = $("reportBtn");
const blockBtn = $("blockBtn");
const reportDlg = $("reportDlg");
const reportReason = $("reportReason");
const reportSend = $("reportSend");
const reportCancel = $("reportCancel");

// Friends
const friendBtn = $("friendBtn");
const noticeEl = $("notice");
const friendsList = $("friendsList");
const friendsSummary = $("friendsSummary");

// A random id kept in this browser so blocks and bans survive a reconnect.
function getClientId() {
  try {
    let id = localStorage.getItem("tts_cid");

    if (!id) {
      id =
        (window.crypto && crypto.randomUUID && crypto.randomUUID()) ||
        "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem("tts_cid", id);
    }

    return id;
  } catch (error) {
    return "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

const clientId = getClientId();

// Public ID (shown to the user and to the stranger) and number of visits from this browser.
const myIdEl = $("myId");
let myId = "";
let visits = 1;

try {
  visits = (Number(localStorage.getItem("tts_visits")) || 0) + 1;
  localStorage.setItem("tts_visits", String(visits));

  if (!usernameInput.value) usernameInput.value = localStorage.getItem("tts_nick") || "";
} catch (error) {
  /* storage can be blocked */
}

// ======================================
// STATE
// ======================================

let state = "idle"; // idle | waiting | chatting
let roomId = null;
let partnerName = "Stranger";

let pc = null;
let localStream = null;
let pendingCandidates = [];
let muted = false;
let partner = null;        // { id, name, country } of the current stranger
let onlineFriends = [];    // public IDs of friends who are online now

// ======================================
// SOCKET
// ======================================

const SERVER_URL_MISSING = SERVER_URL.includes("YOUR-SERVER-URL");

const socket = io(SERVER_URL, {
  transports: ["websocket", "polling"],
  reconnectionDelayMax: 5000,
  autoConnect: !SERVER_URL_MISSING
});

// ======================================
// UI HELPERS
// ======================================

function setOnline(count) {
  if (typeof count !== "number") {
    onlineWrap.hidden = true;
    return;
  }

  onlineCount.textContent = count;
  onlineLabel.textContent = count === 1 ? "User Online" : "Users Online";
  onlineWrap.hidden = false;
}

function setStatus(text) {
  statusEl.textContent = "Status: " + text;
}

function clearPlaceholder() {
  const placeholder = chatBox.querySelector(".chat-placeholder");
  if (placeholder) placeholder.remove();
}

function addMessage(kind, name, text) {
  clearPlaceholder();

  const row = document.createElement("div");
  row.style.cssText = "margin:0 0 10px;line-height:1.5;font-size:15px;";

  if (kind === "system") {
    row.style.cssText += "text-align:center;color:#64748b;font-size:13px;";
    row.textContent = text;
  } else {
    const who = document.createElement("strong");
    who.style.color = kind === "me" ? "#22d3ee" : "#a78bfa";
    who.textContent = name + ": ";

    const body = document.createElement("span");
    body.style.color = "#e2e8f0";
    body.textContent = text; // textContent prevents HTML injection

    row.append(who, body);
  }

  chatBox.appendChild(row);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function resetChatBox(message) {
  chatBox.textContent = "";
  if (message) addMessage("system", "", message);
}

function setPartnerCountry(label, pid) {
  if (!partnerCountryEl) return;

  const parts = [];
  if (label) parts.push(label);
  if (pid) parts.push("ID SMILE-" + pid);

  partnerCountryEl.textContent = parts.length ? "Talking to: " + parts.join(" · ") : "";
}

function updateButtons() {
  const connected = socket.connected;
  const voiceActive = !!pc;

  startBtn.disabled = !connected || state !== "idle";
  nextBtn.disabled = !connected || state === "idle";
  disconnectBtn.disabled = !connected || state === "idle";

  voiceBtn.disabled = state !== "chatting" || voiceActive;
  muteBtn.disabled = !voiceActive;
  endVoiceBtn.disabled = !voiceActive;
  if (camBtn) camBtn.disabled = !voiceActive;

  msgInput.disabled = state !== "chatting";
  sendBtn.disabled = state !== "chatting";

  if (reportBtn) reportBtn.disabled = state !== "chatting";
  if (blockBtn) blockBtn.disabled = state !== "chatting";

  if (friendBtn) {
    const already = Boolean(partner && partner.id && isFriend(partner.id));
    friendBtn.disabled = state !== "chatting" || !partner || !partner.id || already;
    friendBtn.textContent = already ? "⭐ Friends ✓" : "⭐ Add Friend";
  }
}

function setState(next) {
  state = next;

  if (next !== "chatting") {
    partner = null;
    clearNotice("request");
  }

  updateButtons();
}

// ======================================
// VOICE (WebRTC)
// ======================================

// ======================================
// FRIENDS (list is saved in this browser only)
// ======================================

function loadFriends() {
  try {
    const list = JSON.parse(localStorage.getItem("tts_friends") || "[]");
    return Array.isArray(list) ? list.filter((f) => f && typeof f.id === "string") : [];
  } catch (error) {
    return [];
  }
}

function saveFriends(list) {
  try {
    localStorage.setItem("tts_friends", JSON.stringify(list.slice(-100)));
  } catch (error) {
    /* storage can be blocked */
  }
}

function isFriend(id) {
  return loadFriends().some((f) => f.id === id);
}

function addFriend(friend) {
  if (!friend || !friend.id || friend.id === myId) return;

  const list = loadFriends().filter((f) => f.id !== friend.id);

  list.push({
    id: friend.id,
    name: String(friend.username || friend.name || "Friend").slice(0, 20),
    country: friend.country || "",
    t: Date.now()
  });

  saveFriends(list);
  renderFriends();
  updateButtons();
}

function removeFriend(id) {
  saveFriends(loadFriends().filter((f) => f.id !== id));
  renderFriends();
  updateButtons();
}

function requestFriendStatus() {
  const ids = loadFriends().map((f) => f.id);
  if (socket.connected && ids.length) socket.emit("friends-status", { ids });
}

function renderFriends() {
  if (!friendsList) return;

  const list = loadFriends();
  friendsSummary.textContent = `⭐ My Friends (${list.length})`;
  friendsList.textContent = "";

  if (!list.length) {
    const p = document.createElement("p");
    p.className = "fn";
    p.textContent = "No friends yet. Tap ⭐ Add Friend during a chat.";
    friendsList.appendChild(p);
    return;
  }

  for (const f of list) {
    const online = onlineFriends.includes(f.id);

    const row = document.createElement("div");
    row.className = "fr";

    const dot = document.createElement("span");
    dot.className = "fdot" + (online ? " on" : "");
    dot.title = online ? "Online" : "Offline";

    const info = document.createElement("span");
    info.className = "fi";
    info.textContent = `${f.name} · SMILE-${f.id}${f.country ? " · " + f.country : ""}`;

    const invite = document.createElement("button");
    invite.type = "button";
    invite.className = "fb2";
    invite.textContent = "💬 Invite";
    invite.disabled = !online || !socket.connected;
    invite.addEventListener("click", () => {
      socket.emit("invite-friend", { id: f.id });
      setStatus("Invite sent to " + f.name + "...");
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "fb2 rm";
    remove.textContent = "✕";
    remove.setAttribute("aria-label", "Remove friend");
    remove.addEventListener("click", () => removeFriend(f.id));

    row.append(dot, info, invite, remove);
    friendsList.appendChild(row);
  }
}

// kind: "request" (cleared when the chat ends) or "invite" (stays until answered)
function showNotice(kind, text, buttons) {
  if (!noticeEl) return;

  noticeEl.textContent = "";
  noticeEl.dataset.kind = kind;
  noticeEl.hidden = false;

  const msg = document.createElement("span");
  msg.textContent = text;
  noticeEl.appendChild(msg);

  for (const b of buttons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = b.label;
    btn.addEventListener("click", () => {
      clearNotice();
      b.run();
    });
    noticeEl.appendChild(btn);
  }
}

function clearNotice(kind) {
  if (!noticeEl) return;
  if (kind && noticeEl.dataset.kind !== kind) return;

  noticeEl.hidden = true;
  noticeEl.textContent = "";
}

function closeVoice() {
  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }

  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }

  pendingCandidates = [];
  muted = false;
  muteBtn.textContent = "🔊 Mute";
  remoteAudio.srcObject = null;

  if (remoteVideo) { remoteVideo.srcObject = null; remoteVideo.classList.add("blur"); }
  if (localVideo) localVideo.srcObject = null;
  if (videoBox) videoBox.hidden = true;
  if (revealBtn) revealBtn.hidden = true;
  if (camBtn) camBtn.hidden = true;

  updateButtons();
}

function showLocalVideo(stream) {
  if (!localVideo) return;

  localVideo.srcObject = stream;
  localVideo.muted = true;
  localVideo.play().catch(() => {});

  if (videoBox) videoBox.hidden = false;
  if (camBtn) { camBtn.hidden = false; camBtn.textContent = "📷 Camera off"; }
}

// The other person's video always starts blurred. Their sound plays through the audio element.
function showRemoteVideo(stream) {
  if (!remoteVideo) return;

  remoteVideo.srcObject = stream;
  remoteVideo.muted = true;
  remoteVideo.classList.add("blur");
  remoteVideo.play().catch(() => {});

  if (revealBtn) revealBtn.hidden = false;
  if (videoBox) videoBox.hidden = false;
}

function revealVideo() {
  if (remoteVideo) remoteVideo.classList.remove("blur");
  if (revealBtn) revealBtn.hidden = true;
}

function toggleCamera() {
  if (!localStream) return;

  const tracks = localStream.getVideoTracks();
  if (!tracks.length) return;

  const on = !tracks[0].enabled;
  tracks.forEach((t) => { t.enabled = on; });
  camBtn.textContent = on ? "📷 Camera off" : "📷 Camera on";
}

async function createPeer(withVideo = false) {
  const stream = await navigator.mediaDevices.getUserMedia(
    withVideo
      ? { audio: true, video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } } }
      : { audio: true }
  );
  const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  stream.getTracks().forEach((track) => peer.addTrack(track, stream));

  peer.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit("ice-candidate", { roomId, candidate: event.candidate });
    }
  };

  peer.ontrack = (event) => {
    remoteAudio.srcObject = event.streams[0];
    remoteAudio.play().catch(() => {});

    if (event.track.kind === "video") showRemoteVideo(event.streams[0]);
  };

  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "connected") {
      addMessage("system", "", withVideo ? "📹 Video connected. Their video is blurred until you tap Show." : "🎙 Voice connected");
    }

    if (peer.connectionState === "failed") {
      addMessage("system", "", "Voice connection failed. Try again.");
      closeVoice();
    }
  };

  localStream = stream;
  if (withVideo) showLocalVideo(stream);
  pc = peer;
  updateButtons();

  return peer;
}

async function flushCandidates() {
  const queued = pendingCandidates;
  pendingCandidates = [];

  for (const candidate of queued) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      console.warn("ICE error:", error);
    }
  }
}

async function startVoice() {
  if (state !== "chatting" || pc) return;

  try {
    const peer = await createPeer(wantVideo);
    const offer = await peer.createOffer();

    await peer.setLocalDescription(offer);

    socket.emit("offer", { roomId, sdp: offer, video: wantVideo });
    track(wantVideo ? "video_start" : "voice_start");

    addMessage("system", "", wantVideo ? "Asking the stranger to start video. They must accept first..." : "Calling stranger...");
  } catch (error) {
    console.error(error);
    addMessage("system", "", wantVideo ? "Could not use the camera or microphone. Please allow permission." : "Could not access microphone. Please allow mic permission.");
    closeVoice();
  }
}

function endVoice() {
  if (pc) socket.emit("voice-end");
  closeVoice();
  addMessage("system", "", "Voice ended");
}

function toggleMute() {
  if (!localStream) return;

  muted = !muted;

  localStream.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });

  muteBtn.textContent = muted ? "🔇 Unmute" : "🔊 Mute";
}

// ======================================
// CHAT ACTIONS
// ======================================

function startChat() {
  if (!socket.connected) {
    setStatus("Server not connected yet...");
    return;
  }

  const username = usernameInput.value.trim();

  if (!username) {
    setStatus("Please enter a nickname first");
    usernameInput.focus();
    return;
  }

  try { localStorage.setItem("tts_nick", username); } catch (error) { /* ignore */ }

  resetChatBox("Looking for someone to talk to...");
  setPartnerCountry("");

  socket.emit("start-chat", {
    username,
    mode: prefs.mode,
    type: prefs.type,
    country: prefs.country,
    me: prefs.me,
    cid: clientId
  });

  track("chat_start", { mode: prefs.mode });
  setState("waiting");
  setStatus("Searching for a stranger...");
}

function nextStranger() {
  closeVoice();
  roomId = null;

  resetChatBox("Looking for someone new...");
  setPartnerCountry("");
  socket.emit("next-stranger");
  setState("waiting");
  setStatus("Searching for a stranger...");
}

function disconnectChat() {
  closeVoice();
  roomId = null;

  socket.emit("stop-chat");
  setPartnerCountry("");
  setState("idle");
  setStatus("Disconnected");
  addMessage("system", "", "You disconnected.");
}

function sendMessage() {
  const text = msgInput.value.trim();

  if (!text || state !== "chatting") return;

  socket.emit("message", { text });
  addMessage("me", "You", text);

  msgInput.value = "";
  msgInput.focus();
}

// ---- Report and block ----

function openReport() {
  if (state !== "chatting" || !reportDlg) return;

  // Blur their video again as soon as someone starts a report.
  if (remoteVideo) remoteVideo.classList.add("blur");
  if (revealBtn && remoteVideo && remoteVideo.srcObject) revealBtn.hidden = false;

  if (typeof reportDlg.showModal === "function") {
    reportDlg.showModal();
  }
}

function closeReport() {
  if (reportDlg && reportDlg.open) reportDlg.close();
}

function sendReport() {
  if (state !== "chatting") {
    closeReport();
    return;
  }

  socket.emit("report-user", { reason: reportReason ? reportReason.value : "other" });
  closeReport();
}

function blockAndNext() {
  if (state !== "chatting") return;

  closeVoice();
  roomId = null;

  resetChatBox("🚫 User blocked. Looking for someone new...");
  setPartnerCountry("");
  socket.emit("block-user");
  setState("waiting");
  setStatus("Searching for a stranger...");
}

// ======================================
// SOCKET EVENTS
// ======================================

socket.on("connect", () => {
  setOnline(null);
  setStatus("Connected ✅");
  socket.emit("hello", { cid: clientId });
  requestFriendStatus();
  updateButtons();
});

socket.on("your-id", (data) => {
  if (!data || !data.id) return;

  myId = String(data.id);

  if (myIdEl) {
    myIdEl.textContent = "🆔 Your ID: SMILE-" + myId + (visits > 1 ? " · Visit #" + visits : "");
  }

  if (!usernameInput.value) usernameInput.value = "Smile" + myId.slice(0, 4);
});

socket.on("connect_error", (error) => {
  console.warn("Socket connect error:", error && error.message);
  setOnline(null);
  setStatus("Server unreachable, retrying... (can take up to a minute)");
  updateButtons();
});

socket.on("disconnect", () => {
  setOnline(null);
  closeVoice();
  roomId = null;
  setPartnerCountry("");
  setState("idle");
  setStatus("Connection lost, reconnecting...");
});

socket.on("online-count", (count) => {
  setOnline(Number(count));
});

socket.on("waiting", () => {
  setState("waiting");
  setStatus("Waiting for a stranger to join...");
});

socket.on("matched", (data) => {
  roomId = data.roomId;
  partnerName = data.username || "Stranger";

  resetChatBox(`You are now connected with ${partnerName}. Say hi! 👋`);
  partner = { id: data.pid || "", name: partnerName, country: data.country || "" };
  clearNotice();
  setPartnerCountry(data.country, data.pid);
  setState("chatting");
  setStatus(`Chatting with ${partnerName}`);
  track("chat_matched");
  msgInput.focus();
});

socket.on("message", (data) => {
  addMessage("stranger", data.username || partnerName, data.text);
});

socket.on("partner-disconnected", () => {
  closeVoice();
  closeReport();
  roomId = null;

  setPartnerCountry("");
  setState("idle");
  setStatus("Stranger left the chat");
  addMessage("system", "", "Stranger disconnected. Press Start Chat to find someone new.");
});

socket.on("chat-stopped", () => {
  setState("idle");
});

socket.on("friend-request", (data) => {
  if (state !== "chatting" || !data || !data.id) return;

  showNotice("request", `⭐ ${data.username || "Stranger"} (SMILE-${data.id}) wants to be your friend`, [
    { label: "Accept", run: () => socket.emit("friend-accept") },
    { label: "Ignore", run: () => {} }
  ]);
});

socket.on("friend-request-sent", () => {
  addMessage("system", "", "⭐ Friend request sent. If they accept, you will see them in My Friends.");
});

socket.on("friend-accepted", (data) => {
  if (!data || !data.id) return;

  addFriend(data);
  addMessage("system", "", `⭐ ${data.username || "Stranger"} is now your friend!`);
  requestFriendStatus();
});

socket.on("friends-online", (data) => {
  onlineFriends = data && Array.isArray(data.online) ? data.online : [];
  renderFriends();
});

socket.on("friend-invite", (data) => {
  // Only friends can invite you; invites from anyone else are ignored.
  if (!data || !data.id || !isFriend(data.id)) return;

  showNotice("invite", `💬 ${data.username || "Your friend"} (SMILE-${data.id}) invites you to chat`, [
    { label: "Accept", run: () => socket.emit("invite-accept", { id: data.id }) },
    { label: "Ignore", run: () => {} },
    { label: "Block", run: () => { socket.emit("invite-block", { id: data.id }); removeFriend(data.id); } }
  ]);

  setTimeout(() => clearNotice("invite"), 60000);
});

socket.on("invite-result", (data) => {
  if (data && data.ok) setStatus("Invite sent, waiting for your friend...");
  else setStatus(data && data.reason === "expired" ? "That invite expired" : "Your friend is not online right now");
});

socket.on("report-ack", () => {
  addMessage("system", "", "✅ Thanks, your report was sent. You can press Block & Next.");
});

socket.on("banned", (data) => {
  closeVoice();
  closeReport();
  roomId = null;

  const minutes = data && data.minutes ? data.minutes : 60;

  setPartnerCountry("");
  setState("idle");
  setStatus("Temporarily blocked");
  addMessage(
    "system",
    "",
    `You were reported by several users and are blocked for about ${minutes} minutes. Please follow the rules.`
  );
});

socket.on("voice-end", () => {
  if (pc) {
    closeVoice();
    addMessage("system", "", "Stranger ended the voice call");
  }
});

// ---- WebRTC signaling ----

async function answerOffer(data, withVideo) {
  try {
    const peer = await createPeer(withVideo);

    await peer.setRemoteDescription(data.sdp);
    await flushCandidates();

    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);

    socket.emit("answer", { roomId, sdp: answer });

    addMessage("system", "", withVideo ? "Video call started. Their video stays blurred until you tap Show." : "Stranger started a voice call");
  } catch (error) {
    console.error(error);
    addMessage("system", "", withVideo ? "Could not start video. Please allow camera and microphone." : "Could not join voice. Please allow mic permission.");
    closeVoice();
  }
}

socket.on("offer", async (data) => {
  if (state !== "chatting" || pc || !data) return;

  // A video call only works on the video page.
  if (data.video && !wantVideo) return;

  // Every call (voice or video) starts only after the other person taps Accept.
  const text = data.video ? "📹 Your match wants to start a video call" : "🎙 Your match wants to start a voice call";

  showNotice("request", text, [
    { label: "Accept", run: () => answerOffer(data, Boolean(data.video)) },
    { label: "Decline", run: () => { pendingCandidates = []; socket.emit("voice-end"); } }
  ]);
});

socket.on("answer", async (data) => {
  if (!pc) return;

  try {
    await pc.setRemoteDescription(data.sdp);
    await flushCandidates();
  } catch (error) {
    console.error(error);
  }
});

socket.on("ice-candidate", async (data) => {
  if (!data || !data.candidate) return;

  if (!pc || !pc.remoteDescription) {
    pendingCandidates.push(data.candidate);
    return;
  }

  try {
    await pc.addIceCandidate(data.candidate);
  } catch (error) {
    console.warn("ICE error:", error);
  }
});

// ======================================
// BUTTON EVENTS
// ======================================

startBtn.addEventListener("click", startChat);
nextBtn.addEventListener("click", nextStranger);
disconnectBtn.addEventListener("click", disconnectChat);
voiceBtn.addEventListener("click", startVoice);
if (camBtn) camBtn.addEventListener("click", toggleCamera);
if (revealBtn) revealBtn.addEventListener("click", revealVideo);
muteBtn.addEventListener("click", toggleMute);
endVoiceBtn.addEventListener("click", endVoice);
sendBtn.addEventListener("click", sendMessage);

if (myIdEl) {
  myIdEl.addEventListener("click", () => {
    if (!myId || !navigator.clipboard) return;

    navigator.clipboard.writeText("SMILE-" + myId)
      .then(() => setStatus("ID copied ✅"))
      .catch(() => {});
  });
}

if (friendBtn) {
  friendBtn.addEventListener("click", () => {
    if (state !== "chatting" || !partner) return;

    socket.emit("friend-request");
    friendBtn.disabled = true;
  });
}

if (reportBtn) reportBtn.addEventListener("click", openReport);
if (blockBtn) blockBtn.addEventListener("click", blockAndNext);
if (reportSend) reportSend.addEventListener("click", sendReport);
if (reportCancel) reportCancel.addEventListener("click", closeReport);

msgInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    sendMessage();
  }
});

usernameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") startChat();
});

// ======================================
// INIT
// ======================================

setOnline(null);

if (SERVER_URL_MISSING) {
  setStatus("⚠ Server URL not set in script.js");
  console.error("Set SERVER_URL at the top of script.js to your backend URL.");
} else {
  setStatus("Connecting to server...");
}

renderFriends();
setInterval(requestFriendStatus, 25000);

// Shows at the bottom of the page so you can see which script is running.
const verEl = $("ver");
if (verEl) verEl.textContent = "script: v15 ✅ video + consent";

updateButtons();
initFirebase();
