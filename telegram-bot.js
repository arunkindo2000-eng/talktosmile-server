"use strict";
// TalkToSmile Friends bot: people create a profile, browse other profiles and send friend requests.
// Contact details are shared ONLY after both people agree. 18+ only.

const crypto = require("crypto");
const { Telegraf, Markup } = require("telegraf");

const COUNTRIES = {
  IN: "🇮🇳 India", US: "🇺🇸 United States", GB: "🇬🇧 United Kingdom", PK: "🇵🇰 Pakistan",
  BD: "🇧🇩 Bangladesh", NP: "🇳🇵 Nepal", LK: "🇱🇰 Sri Lanka", AE: "🇦🇪 UAE",
  SA: "🇸🇦 Saudi Arabia", CA: "🇨🇦 Canada", AU: "🇦🇺 Australia", DE: "🇩🇪 Germany",
  FR: "🇫🇷 France", TR: "🇹🇷 Turkey", EG: "🇪🇬 Egypt", NG: "🇳🇬 Nigeria",
  ZA: "🇿🇦 South Africa", BR: "🇧🇷 Brazil", PH: "🇵🇭 Philippines", ID: "🇮🇩 Indonesia",
  MY: "🇲🇾 Malaysia", SG: "🇸🇬 Singapore", OTHER: "🌍 Other"
};

const INTERESTS = ["Music", "Movies", "Gaming", "Cricket", "Travel", "Books", "Tech", "Food", "Fitness", "Art", "Anime", "Chatting"];
const GENDERS = { M: "Male", F: "Female", O: "Other" };

const REQUESTS_PER_DAY = 20;
const REPORTS_TO_HIDE = 3;
const BIO_MAX = 150;
const NAME_MAX = 20;
const LINK_RE = /(https?:\/\/|www\.|t\.me|telegram\.me|@\w)/i;

const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const uniq = (arr) => [...new Set(arr)];
const cap = (arr, n) => arr.slice(-n);

// ---------------------------------------------------------------
// Storage: Firestore when FIREBASE_SERVICE_ACCOUNT is set, otherwise memory (lost on restart)
// ---------------------------------------------------------------

function makeMemoryDb() {
  const users = new Map();

  return {
    kind: "memory",
    async get(id) { return users.has(String(id)) ? { ...users.get(String(id)) } : null; },
    async set(id, data) { users.set(String(id), { ...(users.get(String(id)) || {}), ...data }); },
    async del(id) { users.delete(String(id)); },
    async active() { return [...users.values()].filter((u) => u.status === "active").map((u) => ({ ...u })); }
  };
}

function makeFirestoreDb() {
  const admin = require("firebase-admin");

  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  }

  const col = admin.firestore().collection("tgUsers");

  return {
    kind: "firestore",
    async get(id) { const d = await col.doc(String(id)).get(); return d.exists ? d.data() : null; },
    async set(id, data) { await col.doc(String(id)).set(data, { merge: true }); },
    async del(id) { await col.doc(String(id)).delete(); },
    async active() {
      const snap = await col.where("status", "==", "active").limit(500).get();
      return snap.docs.map((d) => d.data());
    }
  };
}

function createDb() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      const db = makeFirestoreDb();
      console.log("Telegram bot: using Firestore");
      return db;
    } catch (error) {
      console.warn("Telegram bot: Firestore unavailable, using memory:", error.message);
    }
  } else {
    console.warn("Telegram bot: no FIREBASE_SERVICE_ACCOUNT, profiles are kept in memory only");
  }

  return makeMemoryDb();
}

// ---------------------------------------------------------------
// Bot logic
// ---------------------------------------------------------------

function registerHandlers(bot, db, adminId) {
  const mainMenu = Markup.keyboard([["🔎 Browse", "👤 My profile"], ["🤝 Friends", "⚙️ Filter"]]).resize();

  const ready = (u) => Boolean(u && u.step === "done" && u.status === "active");
  const idOf = (ctx) => String(ctx.from.id);
  const getMe = (ctx) => db.get(idOf(ctx));

  const cardText = (u) => {
    const lines = [`👤 <b>${esc(u.name)}</b>, ${esc(u.age)}`];
    if (u.gender && GENDERS[u.gender]) lines.push(`⚧ ${GENDERS[u.gender]}`);
    lines.push(`🌍 ${COUNTRIES[u.country] || COUNTRIES.OTHER}`);
    lines.push(`🎯 ${esc((u.interests || []).join(", "))}`);
    if (u.bio) lines.push(`📝 ${esc(u.bio)}`);
    return lines.join("\n");
  };

  async function sendCard(chatId, u, kb) {
    const extra = { parse_mode: "HTML", ...(kb || {}) };

    if (u.photo) {
      try {
        return await bot.telegram.sendPhoto(chatId, u.photo, { caption: cardText(u), ...extra });
      } catch (error) { /* fall back to text */ }
    }

    return bot.telegram.sendMessage(chatId, cardText(u), extra);
  }

  const contactOf = (u) =>
    u.username ? `@${esc(u.username)}` : `<a href="tg://user?id=${esc(u.id)}">${esc(u.name)}</a>`;

  // ---- wizard ----

  const countryKeyboard = () => {
    const buttons = Object.entries(COUNTRIES).map(([code, label]) => Markup.button.callback(label, `c:${code}`));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    return Markup.inlineKeyboard(rows);
  };

  const interestRows = (selected) => {
    const buttons = INTERESTS.map((name, i) =>
      Markup.button.callback((selected.includes(name) ? "✅ " : "") + name, `i:${i}`)
    );
    const rows = [];
    for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
    rows.push([Markup.button.callback("Done ➡️", "idone")]);
    return rows;
  };

  async function askStep(ctx, u) {
    switch (u.step) {
      case "name":
        return ctx.reply(`What should we call you? Send a nickname (max ${NAME_MAX} characters).`);
      case "age":
        return ctx.reply("How old are you? Send a number. You must be 18 or older.");
      case "gender":
        return ctx.reply("Gender (optional):", Markup.inlineKeyboard([[
          Markup.button.callback("Male", "g:M"), Markup.button.callback("Female", "g:F"),
          Markup.button.callback("Other", "g:O"), Markup.button.callback("Skip", "g:S")
        ]]));
      case "country":
        return ctx.reply("Which country are you from?", countryKeyboard());
      case "interests":
        return ctx.reply("Pick your interests, then tap Done:", Markup.inlineKeyboard(interestRows(u.interests || [])));
      case "bio":
        return ctx.reply(`Write a short bio (max ${BIO_MAX} characters, no links or @usernames). Send "skip" to leave it empty.`);
      case "photo":
        return ctx.reply("Send a profile photo (optional). Only send a photo you are happy to show other users.",
          Markup.inlineKeyboard([[Markup.button.callback("Skip photo", "skipphoto")]]));
      default:
        return ctx.reply("Use the menu below 👇", mainMenu);
    }
  }

  async function finishProfile(ctx, id) {
    await db.set(id, { step: "done", status: "active" });
    const u = await db.get(id);

    await ctx.reply("🎉 Your profile is ready! This is how others will see it:", mainMenu);
    await sendCard(ctx.from.id, u);
    return ctx.reply("Tap 🔎 Browse to meet people. Contact details are shared only after both of you agree.", mainMenu);
  }

  // ---- middleware ----

  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== "private") return;

    if (ctx.from) {
      const u = await db.get(String(ctx.from.id));

      if (u && u.status === "banned") {
        if (ctx.reply) await ctx.reply("Your account has been blocked from this bot.");
        return;
      }

      if (u && (ctx.from.username || null) !== (u.username || null)) {
        await db.set(String(ctx.from.id), { username: ctx.from.username || null });
      }
    }

    return next();
  });

  // ---- start and age gate ----

  bot.start(async (ctx) => {
    const id = idOf(ctx);
    const u = await db.get(id);

    if (u && u.ageOk) {
      if (u.step === "done") return ctx.reply("Welcome back! 👋", mainMenu);
      return askStep(ctx, u);
    }

    await db.set(id, {
      id, username: ctx.from.username || null, status: "new", step: "age_gate", ageOk: false,
      seen: [], sent: [], friends: [], blocked: [], reportedBy: [], reports: 0, filter: "ANY", created: Date.now()
    });

    return ctx.reply(
      "👋 Welcome to TalkToSmile Friends!\n\nCreate a profile, browse people and make new friends. " +
      "Your contact details are shared only after both of you agree.\n\n" +
      "This bot is for people aged 18 and above. Never share personal information with strangers.",
      Markup.inlineKeyboard([
        [Markup.button.callback("✅ I am 18 or older", "age_ok")],
        [Markup.button.callback("❌ I am under 18", "age_no")]
      ])
    );
  });

  bot.action("age_ok", async (ctx) => {
    await ctx.answerCbQuery();
    const id = idOf(ctx);
    await db.set(id, { ageOk: true, step: "name" });
    return askStep(ctx, await db.get(id));
  });

  bot.action("age_no", async (ctx) => {
    await ctx.answerCbQuery();
    await db.del(idOf(ctx));
    return ctx.reply("Sorry, this bot is only for people aged 18 and above.");
  });

  bot.action(/^g:([MFOS])$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = idOf(ctx);
    const u = await db.get(id);
    if (!u || u.step !== "gender") return;

    await db.set(id, { gender: ctx.match[1] === "S" ? "" : ctx.match[1], step: "country" });
    return askStep(ctx, await db.get(id));
  });

  bot.action(/^c:([A-Z]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = idOf(ctx);
    const u = await db.get(id);
    if (!u || u.step !== "country" || !COUNTRIES[ctx.match[1]]) return;

    await db.set(id, { country: ctx.match[1], step: "interests", interests: [] });
    return askStep(ctx, await db.get(id));
  });

  bot.action(/^i:(\d+)$/, async (ctx) => {
    const id = idOf(ctx);
    const u = await db.get(id);
    const name = INTERESTS[Number(ctx.match[1])];

    if (!u || u.step !== "interests" || !name) return ctx.answerCbQuery();

    const list = u.interests || [];
    const next = list.includes(name) ? list.filter((x) => x !== name) : [...list, name].slice(0, 6);

    await db.set(id, { interests: next });
    await ctx.answerCbQuery(next.length >= 6 ? "Maximum 6 interests" : undefined);

    try {
      await ctx.editMessageReplyMarkup(Markup.inlineKeyboard(interestRows(next)).reply_markup);
    } catch (error) { /* message may be unchanged */ }
  });

  bot.action("idone", async (ctx) => {
    const id = idOf(ctx);
    const u = await db.get(id);
    if (!u || u.step !== "interests") return ctx.answerCbQuery();

    if (!(u.interests || []).length) return ctx.answerCbQuery("Pick at least one interest");

    await ctx.answerCbQuery();
    await db.set(id, { step: "bio" });
    return askStep(ctx, await db.get(id));
  });

  bot.action("skipphoto", async (ctx) => {
    await ctx.answerCbQuery();
    const id = idOf(ctx);
    const u = await db.get(id);
    if (!u || u.step !== "photo") return;
    return finishProfile(ctx, id);
  });

  bot.on("photo", async (ctx) => {
    const id = idOf(ctx);
    const u = await db.get(id);
    if (!u || u.step !== "photo") return;

    const sizes = ctx.message.photo;
    await db.set(id, { photo: sizes[sizes.length - 1].file_id });
    return finishProfile(ctx, id);
  });

  // ---- menu buttons (registered before the text handler) ----

  async function showNext(ctx) {
    const u = await getMe(ctx);

    if (!u || u.step !== "done") return u ? askStep(ctx, u) : ctx.reply("Send /start to begin.");
    if (u.status !== "active") return ctx.reply("Your profile is paused or hidden. Open 👤 My profile to resume.", mainMenu);

    const candidates = (await db.active()).filter((c) =>
      c.id !== u.id &&
      c.step === "done" &&
      !(u.seen || []).includes(c.id) &&
      !(u.blocked || []).includes(c.id) &&
      !(c.blocked || []).includes(u.id) &&
      !(u.friends || []).includes(c.id) &&
      (u.filter !== "SAME" || c.country === u.country)
    );

    if (!candidates.length) {
      return ctx.reply("No new profiles right now. Please check again later, or change ⚙️ Filter. 🙂", mainMenu);
    }

    const score = (c) => (c.interests || []).filter((x) => (u.interests || []).includes(x)).length + Math.random();
    candidates.sort((a, b) => score(b) - score(a));

    const pick = candidates[0];
    await db.set(u.id, { seen: cap(uniq([...(u.seen || []), pick.id]), 500) });

    return sendCard(ctx.from.id, pick, Markup.inlineKeyboard([
      [Markup.button.callback("🤝 Add friend", `fr:${pick.id}`), Markup.button.callback("⏭ Next", "nx")],
      [Markup.button.callback("🚩 Report", `rp:${pick.id}`), Markup.button.callback("🚫 Block", `bl:${pick.id}`)]
    ]));
  }

  bot.command("browse", showNext);
  bot.hears("🔎 Browse", showNext);

  bot.action("nx", async (ctx) => { await ctx.answerCbQuery(); return showNext(ctx); });

  async function showProfile(ctx) {
    const u = await getMe(ctx);
    if (!u || u.step !== "done") return u ? askStep(ctx, u) : ctx.reply("Send /start to begin.");

    await sendCard(ctx.from.id, u);

    return ctx.reply(
      `Status: ${u.status === "active" ? "✅ visible" : u.status}`,
      Markup.inlineKeyboard([
        [Markup.button.callback("✏️ Edit", "edit"), Markup.button.callback(u.status === "active" ? "⏸ Pause" : "▶️ Resume", u.status === "active" ? "pause" : "resume")],
        [Markup.button.callback("🗑 Delete my data", "del")]
      ])
    );
  }

  bot.command("profile", showProfile);
  bot.hears("👤 My profile", showProfile);

  bot.action("edit", async (ctx) => {
    await ctx.answerCbQuery();
    const id = idOf(ctx);
    await db.set(id, { step: "name", status: "new" });
    return askStep(ctx, await db.get(id));
  });

  bot.action("pause", async (ctx) => { await ctx.answerCbQuery(); await db.set(idOf(ctx), { status: "paused" }); return ctx.reply("⏸ Your profile is hidden. You can resume anytime."); });
  bot.action("resume", async (ctx) => { await ctx.answerCbQuery(); await db.set(idOf(ctx), { status: "active" }); return ctx.reply("▶️ Your profile is visible again.", mainMenu); });

  bot.action("del", async (ctx) => {
    await ctx.answerCbQuery();
    return ctx.reply("Delete your profile and all your data? This cannot be undone.", Markup.inlineKeyboard([[
      Markup.button.callback("Yes, delete", "delok"), Markup.button.callback("Cancel", "nodel")
    ]]));
  });
  bot.action("nodel", async (ctx) => { await ctx.answerCbQuery(); return ctx.reply("Cancelled.", mainMenu); });
  bot.action("delok", async (ctx) => {
    await ctx.answerCbQuery();
    await db.del(idOf(ctx));
    return ctx.reply("🗑 Your profile and data were deleted. Send /start to create a new one.");
  });

  async function showFilter(ctx) {
    return ctx.reply("Whose profiles do you want to see?", Markup.inlineKeyboard([[
      Markup.button.callback("🌍 Anywhere", "f:ANY"), Markup.button.callback("📍 My country only", "f:SAME")
    ]]));
  }

  bot.command("filter", showFilter);
  bot.hears("⚙️ Filter", showFilter);

  bot.action(/^f:(ANY|SAME)$/, async (ctx) => {
    await ctx.answerCbQuery();
    await db.set(idOf(ctx), { filter: ctx.match[1], seen: [] });
    return ctx.reply(ctx.match[1] === "SAME" ? "📍 Showing people from your country." : "🌍 Showing people from anywhere.", mainMenu);
  });

  async function showFriends(ctx) {
    const u = await getMe(ctx);
    if (!u) return ctx.reply("Send /start to begin.");

    const list = [];

    for (const fid of (u.friends || []).slice(-30)) {
      const f = await db.get(fid);
      if (f) list.push(`• ${esc(f.name)} (${COUNTRIES[f.country] || "🌍"}): ${contactOf(f)}`);
    }

    return ctx.reply(list.length ? "🤝 <b>Your friends</b>\n" + list.join("\n") : "No friends yet. Tap 🔎 Browse to meet people!",
      { parse_mode: "HTML", ...mainMenu });
  }

  bot.command("friends", showFriends);
  bot.hears("🤝 Friends", showFriends);

  bot.command("help", (ctx) =>
    ctx.reply("Commands: /browse /profile /friends /filter\nTo report someone use the 🚩 button under their profile. Never share personal information with people you just met.", mainMenu)
  );

  // ---- friend requests ----

  async function makeFriends(a, b) {
    await db.set(a.id, { friends: uniq([...(a.friends || []), b.id]) });
    await db.set(b.id, { friends: uniq([...(b.friends || []), a.id]) });

    const tip = "\n\nTip: keep chats safe. Never share passwords, money or personal details.";

    await bot.telegram.sendMessage(a.id, `🎉 You and <b>${esc(b.name)}</b> are now friends!\nSay hi: ${contactOf(b)}${tip}`, { parse_mode: "HTML" }).catch(() => {});
    await bot.telegram.sendMessage(b.id, `🎉 You and <b>${esc(a.name)}</b> are now friends!\nSay hi: ${contactOf(a)}${tip}`, { parse_mode: "HTML" }).catch(() => {});
  }

  bot.action(/^fr:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();

    const a = await getMe(ctx);
    const bId = ctx.match[1];
    if (!ready(a)) return;

    const b = await db.get(bId);

    if (!b || b.status !== "active" || (b.blocked || []).includes(a.id) || (a.blocked || []).includes(bId)) {
      await ctx.reply("This profile is no longer available.");
      return showNext(ctx);
    }

    if ((a.friends || []).includes(bId)) return ctx.reply("You are already friends 🙂");

    const day = new Date().toISOString().slice(0, 10);
    const used = a.dayKey === day ? a.dayCount || 0 : 0;

    if (used >= REQUESTS_PER_DAY) return ctx.reply("You reached today's limit of friend requests. Try again tomorrow 🙂");

    const sent = uniq([...(a.sent || []), bId]);
    await db.set(a.id, { sent, dayKey: day, dayCount: used + 1 });

    // They already asked you: instant match.
    if ((b.sent || []).includes(a.id)) {
      await makeFriends({ ...a, sent }, b);
      return;
    }

    try {
      await bot.telegram.sendMessage(bId, "🤝 Someone would like to be your friend:");
      await sendCard(bId, a, Markup.inlineKeyboard([
        [Markup.button.callback("✅ Accept", `ac:${a.id}`), Markup.button.callback("❌ Decline", `dc:${a.id}`)],
        [Markup.button.callback("🚩 Report", `rp:${a.id}`), Markup.button.callback("🚫 Block", `bl:${a.id}`)]
      ]));
    } catch (error) {
      console.warn("Could not deliver friend request:", error.message);
    }

    await ctx.reply("✅ Friend request sent! If they accept, you both get each other's contact.");
    return showNext(ctx);
  });

  bot.action(/^ac:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();

    const me = await getMe(ctx);
    const a = await db.get(ctx.match[1]);
    if (!ready(me) || !a) return;

    if (!(a.sent || []).includes(me.id)) return ctx.reply("This request is no longer valid.");
    if ((me.friends || []).includes(a.id)) return ctx.reply("You are already friends 🙂");

    return makeFriends(a, me);
  });

  bot.action(/^dc:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const me = await getMe(ctx);
    if (!me) return;

    await db.set(me.id, { seen: cap(uniq([...(me.seen || []), ctx.match[1]]), 500) });
    return ctx.reply("Request declined.");
  });

  bot.action(/^bl:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const me = await getMe(ctx);
    if (!me) return;

    await db.set(me.id, { blocked: cap(uniq([...(me.blocked || []), ctx.match[1]]), 500) });
    await ctx.reply("🚫 Blocked. You will not see each other again.");
    return ready(me) ? showNext(ctx) : undefined;
  });

  bot.action(/^rp:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();

    const me = await getMe(ctx);
    const targetId = ctx.match[1];
    const t = await db.get(targetId);
    if (!me) return;

    if (t) {
      const reportedBy = uniq([...(t.reportedBy || []), me.id]);
      const patch = { reportedBy, reports: reportedBy.length };
      if (reportedBy.length >= REPORTS_TO_HIDE && t.status === "active") patch.status = "hidden";
      await db.set(targetId, patch);

      if (adminId) {
        await bot.telegram.sendMessage(adminId,
          `🚩 Report #${reportedBy.length}\nUser: ${t.name} (id ${targetId}) ${t.username ? "@" + t.username : ""}\nStatus: ${patch.status || t.status}\nTo ban: /ban ${targetId}`).catch(() => {});
      }
    }

    await db.set(me.id, { blocked: cap(uniq([...(me.blocked || []), targetId]), 500) });
    await ctx.reply("✅ Thanks, your report was sent and this person is blocked for you.");
    return ready(me) ? showNext(ctx) : undefined;
  });

  // ---- admin ----

  const isAdmin = (ctx) => adminId && String(ctx.from.id) === String(adminId);

  bot.command("ban", async (ctx) => {
    if (!isAdmin(ctx)) return;
    const target = (ctx.message.text.split(/\s+/)[1] || "").trim();
    if (!/^\d+$/.test(target)) return ctx.reply("Usage: /ban <user id>");
    await db.set(target, { status: "banned" });
    return ctx.reply(`Banned ${target}`);
  });

  bot.command("stats", async (ctx) => {
    if (!isAdmin(ctx)) return;
    const active = await db.active();
    return ctx.reply(`Active profiles: ${active.length}\nStorage: ${db.kind}`);
  });

  // ---- text input for the wizard (keep last) ----

  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return next();

    const id = idOf(ctx);
    const u = await db.get(id);

    if (!u) return ctx.reply("Send /start to begin.");

    if (u.step === "name") {
      if (text.length < 2 || text.length > NAME_MAX || LINK_RE.test(text)) {
        return ctx.reply(`Please send a nickname of 2 to ${NAME_MAX} characters, without links.`);
      }
      await db.set(id, { name: text, step: "age" });
      return askStep(ctx, await db.get(id));
    }

    if (u.step === "age") {
      const age = Number(text);
      if (!Number.isInteger(age) || age < 18 || age > 99) {
        return ctx.reply("Please send your age as a number. You must be 18 or older.");
      }
      await db.set(id, { age, step: "gender" });
      return askStep(ctx, await db.get(id));
    }

    if (u.step === "bio") {
      const bio = text.toLowerCase() === "skip" ? "" : text;
      if (bio.length > BIO_MAX || LINK_RE.test(bio)) {
        return ctx.reply(`Bio must be up to ${BIO_MAX} characters, with no links or @usernames.`);
      }
      await db.set(id, { bio, step: "photo" });
      return askStep(ctx, await db.get(id));
    }

    if (u.step !== "done") return askStep(ctx, u);

    return ctx.reply("Use the menu below 👇", mainMenu);
  });
}

// ---------------------------------------------------------------
// Express hook (webhook)
// ---------------------------------------------------------------

function attachTelegramBot(app) {
  const token = process.env.BOT_TOKEN;
  if (!token) return null;

  const bot = new Telegraf(token);
  registerHandlers(bot, createDb(), process.env.ADMIN_ID);

  bot.catch((error) => console.error("Telegram bot error:", error.message));

  const hash = crypto.createHash("sha256").update(token).digest("hex");
  const path = "/telegram/" + hash.slice(0, 32);
  const secretToken = hash.slice(32, 64);

  app.use(bot.webhookCallback(path, { secretToken }));

  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;

  if (base) {
    bot.telegram
      .setWebhook(base.replace(/\/$/, "") + path, { secret_token: secretToken })
      .then(() => console.log("Telegram webhook set"))
      .catch((error) => console.error("Telegram setWebhook failed:", error.message));
  } else {
    console.warn("Telegram bot: set PUBLIC_URL (or deploy on Render) so the webhook can be registered");
  }

  return bot;
}

module.exports = attachTelegramBot;
module.exports.registerHandlers = registerHandlers;
module.exports.makeMemoryDb = makeMemoryDb;
