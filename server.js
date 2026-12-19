// Blur Client cosmetic sync server.
// Needs only Node.js 18 or newer, no packages. Start: node server.js  (port from the PORT variable, default 8080)
//
// Endpoints (all POST, JSON):
//   /v1/auth/start   {name}              -> {serverId}
//   /v1/auth/finish  {name, serverId}    -> {token}        (checked with Mojang, like a Minecraft server does)
//   /v1/sync         {token?, cosmetics?, emote?, emoteSeq?, want: [uuid]} -> {players: {uuid: {c, e, s}}}
// Everything is kept in memory: players disappear 30 seconds after their last sync.

"use strict";
const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8080;
const ALLOWED = new Set(["hat", "wings", "aura", "light_cape", "companion", "custom_character", "skins_3d", "emotes"]);
const MAX_BODY = 32 * 1024;
const ONLINE_MS = 30 * 1000;

const players = new Map();   // uuid -> {c, e, s, seen}
const tokens = new Map();    // token -> {uuid, exp}
const pending = new Map();   // serverId -> {name, exp}
const rate = new Map();      // ip -> {n, t}

function dashed(id) {
  const h = String(id).replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) return null;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function limited(ip) {
  const now = Date.now();
  let r = rate.get(ip);
  if (!r || now - r.t > 10_000) { r = { n: 0, t: now }; rate.set(ip, r); }
  r.n++;
  return r.n > 60; // 60 requests per 10 seconds per address
}

/** Only keep known cosmetics with simple setting values, so nobody can store junk on the server. */
function clean(cos) {
  const out = {};
  if (!cos || typeof cos !== "object") return out;
  for (const [id, settings] of Object.entries(cos)) {
    if (!ALLOWED.has(id) || !settings || typeof settings !== "object") continue;
    const s = {};
    let n = 0;
    for (const [k, v] of Object.entries(settings)) {
      if (++n > 24 || typeof k !== "string" || k.length > 40) break;
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 40)) s[k] = v;
    }
    out[id] = s;
  }
  return out;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

async function handle(path, b) {
  const now = Date.now();
  if (path === "/v1/auth/start") {
    const name = String(b.name || "");
    if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) return [400, { error: "bad name" }];
    const serverId = crypto.randomBytes(16).toString("hex");
    pending.set(serverId, { name, exp: now + 60_000 });
    return [200, { serverId }];
  }
  if (path === "/v1/auth/finish") {
    const p = pending.get(String(b.serverId || ""));
    pending.delete(String(b.serverId || ""));
    if (!p || p.exp < now || p.name !== String(b.name || "")) return [400, { error: "unknown login" }];
    const url = "https://sessionserver.mojang.com/session/minecraft/hasJoined?username="
      + encodeURIComponent(p.name) + "&serverId=" + encodeURIComponent(b.serverId);
    const r = await fetch(url);
    if (r.status !== 200) return [401, { error: "not verified" }];
    const prof = await r.json();
    const uuid = dashed(prof.id);
    if (!uuid) return [401, { error: "not verified" }];
    const token = crypto.randomBytes(24).toString("hex");
    tokens.set(token, { uuid, exp: now + 12 * 3600_000 });
    return [200, { token }];
  }
  if (path === "/v1/sync") {
    if (b.token !== undefined) {
      const t = tokens.get(String(b.token));
      if (!t || t.exp < now) return [401, { error: "login again" }];
      const emote = Number.isInteger(b.emote) && b.emote >= -1 && b.emote < 32 ? b.emote : -1;
      const seq = Number.isInteger(b.emoteSeq) ? b.emoteSeq : 0;
      players.set(t.uuid, { c: clean(b.cosmetics), e: emote, s: seq, seen: now });
    }
    const out = {};
    const want = Array.isArray(b.want) ? b.want.slice(0, 300) : [];
    for (const w of want) {
      const id = dashed(w);
      const p = id && players.get(id);
      if (p && now - p.seen < ONLINE_MS) out[id] = { c: p.c, e: p.e, s: p.s };
    }
    return [200, { players: out }];
  }
  return [404, { error: "not found" }];
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    return send(res, 200, { ok: true, name: "Blur sync", online: [...players.values()].filter(p => Date.now() - p.seen < ONLINE_MS).length });
  }
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (limited(ip)) return send(res, 429, { error: "slow down" });
  let size = 0;
  const chunks = [];
  req.on("data", c => {
    size += c.length;
    if (size > MAX_BODY) { send(res, 413, { error: "too big" }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return send(res, 400, { error: "bad json" }); }
    try {
      const [code, obj] = await handle(req.url, body || {});
      send(res, code, obj);
    } catch (e) {
      send(res, 500, { error: "server error" });
    }
  });
});

// forget old data every minute
setInterval(() => {
  const now = Date.now();
  for (const [k, p] of players) if (now - p.seen > 5 * 60_000) players.delete(k);
  for (const [k, t] of tokens) if (t.exp < now) tokens.delete(k);
  for (const [k, p] of pending) if (p.exp < now) pending.delete(k);
  for (const [k, r] of rate) if (now - r.t > 60_000) rate.delete(k);
}, 60_000);

server.listen(PORT, () => console.log(`Blur sync server running on port ${PORT}`));
