#!/usr/bin/env node
"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");
const { WebSocketServer, WebSocket } = require("ws");
const { URL } = require("url");
const { createBackupRelay, sendTelegram } = require("./backup-relay");
const { createPortalBackup } = require("./portal-backup");

const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || "80");
const indexPath = path.join(__dirname, "index.html");
const html = fs.readFileSync(indexPath, "utf8");
const notiPath = path.join(__dirname, "noti.html");
const notiHtml = fs.readFileSync(notiPath, "utf8");
const nodeStorePath = process.env.NODE_STORE || "/etc/wg-captive-portal-nodes.json";
const adminPassword = process.env.ADMIN_PASSWORD || "change-this-password";
const sessionSecret = process.env.SESSION_SECRET || adminPassword;
const telegramConfigPath = process.env.TELEGRAM_CONFIG_PATH || path.join(path.dirname(nodeStorePath), "wg-captive-portal-telegram.json");

function getTelegramConfig() {
  if (fs.existsSync(telegramConfigPath)) {
    const value = JSON.parse(fs.readFileSync(telegramConfigPath, "utf8"));
    return { botToken: String(value.botToken || ""), chatId: String(value.chatId || "") };
  }
  return { botToken: process.env.TELEGRAM_BOT_TOKEN || "", chatId: process.env.TELEGRAM_CHAT_ID || "" };
}
function saveTelegramConfig(input) {
  const previous = getTelegramConfig();
  const botToken = String(input.botToken || "").trim() || previous.botToken;
  const chatId = String(input.chatId || "").trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{15,}$/.test(botToken) || !/^(?:-?\d{1,30}|@[A-Za-z0-9_]{5,32})$/.test(chatId)) {
    throw new Error("Bot token hoặc Chat ID không hợp lệ.");
  }
  fs.mkdirSync(path.dirname(telegramConfigPath), { recursive: true });
  const temp = telegramConfigPath + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({ botToken, chatId }), { mode: 0o600 });
    fs.renameSync(temp, telegramConfigPath);
    fs.chmodSync(telegramConfigPath, 0o600);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function sendJson(res, code, payload) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, body) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) req.destroy(new Error("Request body too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}


function isAdminPath(url) {
  return url.pathname === "/admin" || url.pathname.startsWith("/admin/");
}

function loadStoredNodes() {
  try {
    const data = JSON.parse(fs.readFileSync(nodeStorePath, "utf8"));
    return Array.isArray(data.nodes) ? data.nodes : [];
  } catch {
    return [];
  }
}

function saveStoredNodes(nodes) {
  fs.mkdirSync(path.dirname(nodeStorePath), { recursive: true });
  const temp = nodeStorePath + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({ nodes }, null, 2), { mode: 0o600 });
    fs.renameSync(temp, nodeStorePath);
    fs.chmodSync(nodeStorePath, 0o600);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function normalizeBaseUrl(value) {
  const input = String(value || "").trim().replace(/\/+$/, "");
  if (!input) return "";
  if (!/^https?:\/\//i.test(input)) return `https://${input}`;
  return input;
}

function safeNodeName(value) {
  return String(value || "").trim().replace(/[^A-Za-z0-9_.-]/g, "");
}

function publicNode(node) {
  const token = String(node.token || "");
  return {
    name: node.name,
    baseUrl: node.baseUrl,
    tokenPrefix: token ? `${token.slice(0, 8)}...` : "",
    hasToken: Boolean(token),
    updatedAt: node.updatedAt || "",
  };
}

function upsertNode(input) {
  const name = safeNodeName(input.name);
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!name) throw new Error("Missing server name");
  if (!baseUrl) throw new Error("Missing node API address");
  const nodes = loadStoredNodes();
  const index = nodes.findIndex((item) => item.name === name);
  const previous = index >= 0 ? nodes[index] : {};
  const token = String(input.token || "").trim() || previous.token || "";
  const next = { name, baseUrl, token, updatedAt: new Date().toISOString() };
  if (index >= 0) nodes[index] = next;
  else nodes.push(next);
  saveStoredNodes(nodes);
  return next;
}

function deleteNode(name) {
  const cleanName = safeNodeName(name);
  const nodes = loadStoredNodes();
  const next = nodes.filter((item) => item.name !== cleanName);
  saveStoredNodes(next);
  return next.length !== nodes.length;
}

function envNodeConfigs() {
  if (process.env.NODE_API_CONFIG) {
    try {
      return JSON.parse(process.env.NODE_API_CONFIG);
    } catch {
      return {};
    }
  }
  if (process.env.NODE_API_BASE) {
    return {
      [process.env.NODE_NAME || "default"]: {
        baseUrl: process.env.NODE_API_BASE,
        token: process.env.NODE_API_TOKEN || "",
      },
    };
  }
  return {};
}

function nodeConfigs() {
  const configs = { ...envNodeConfigs() };
  for (const node of loadStoredNodes()) {
    configs[node.name] = { baseUrl: node.baseUrl, token: node.token || "" };
  }
  return configs;
}

// Keep a cached snapshot on the portal so reading it never waits for the nodes.
const cachedNodes = new Map();
let refreshRunning = false;
let refreshAllRequested = false;
const refreshNodesRequested = new Set();
const manualRefreshes = new Map();
let refreshStopped = false;
const cacheGenerations = new Map();
const controlSockets = new Set();
let snapshotBroadcastPending = false;
const refreshInterval = Math.max(10000, Number(process.env.CONTROL_REFRESH_INTERVAL_MS) || 30 * 60 * 1000);

function nodeIdentity(node) {
  return JSON.stringify([node.name, node.baseUrl, node.token || ""]);
}
function controlSnapshot() {
  return { servers: loadStoredNodes().map(node => {
    const cached = cachedNodes.get(nodeIdentity(node));
    return { name: node.name, baseUrl: node.baseUrl, clients: cached?.clients || [],
      updatedAt: cached?.updatedAt || null, error: cached?.error || null, loading: !cached, refreshing: manualRefreshes.has(node.name),
      backupAutoEnabled: cached?.backupAutoEnabled ?? null };
  }) };
}
function broadcastControlSnapshot() {
  if (snapshotBroadcastPending || !controlSockets.size) return;
  snapshotBroadcastPending = true;
  setImmediate(() => {
    snapshotBroadcastPending = false;
    const message = JSON.stringify({ type: "snapshot", ...controlSnapshot() });
    for (const ws of controlSockets) if (ws.readyState === WebSocket.OPEN) ws.send(message);
  });
}

function scheduleNodeRefresh(name) {
  if (typeof name === "string") refreshNodesRequested.add(name);
  else refreshAllRequested = true;
  if (refreshRunning || refreshStopped) return;
  refreshRunning = true;
  setImmediate(async () => {
    try {
      while ((refreshAllRequested || refreshNodesRequested.size) && !refreshStopped) {
        const all = refreshAllRequested;
        refreshAllRequested = false;
        const names = new Set(refreshNodesRequested);
        refreshNodesRequested.clear();
        const configured = loadStoredNodes();
        const identities = new Set(configured.map(nodeIdentity));
        for (const key of cachedNodes.keys()) if (!identities.has(key)) cachedNodes.delete(key);
        const nodes = all ? configured : configured.filter(node => names.has(node.name));
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(3, nodes.length) }, async () => {
          while (next < nodes.length && !refreshStopped) {
            const node = nodes[next++];
            const manualRefresh = manualRefreshes.get(node.name);
            const generation = cacheGenerations.get(node.name) || 0;
            const key = nodeIdentity(node);
            const previous = cachedNodes.get(key);
            try {
              const data = await apiGetJson(node.baseUrl, node.token, "/api/v1/state");
              if (!Array.isArray(data.clients)) throw new Error("Invalid client list");
              if (generation === (cacheGenerations.get(node.name) || 0)) {
                const setting = data.config?.AUTO_BACKUP_ENABLED;
                cachedNodes.set(key, { clients: data.clients, updatedAt: new Date().toISOString(), error: null,
                  backupAutoEnabled: setting === "1" ? true : setting === "0" ? false : null });
                broadcastControlSnapshot();
              }
            } catch {
              if (generation === (cacheGenerations.get(node.name) || 0)) {
                cachedNodes.set(key, { clients: previous?.clients || [], updatedAt: previous?.updatedAt || null,
                  backupAutoEnabled: previous?.backupAutoEnabled ?? null, error: "Không tải được dữ liệu server" });
                broadcastControlSnapshot();
              }
            } finally {
              if (manualRefresh && manualRefreshes.get(node.name) === manualRefresh) {
                manualRefreshes.delete(node.name);
                broadcastControlSnapshot();
              }
            }
          }
        }));
      }
    } finally {
      refreshRunning = false;
    }
  });
}
function invalidateNodeCache(name) {
  cacheGenerations.set(name, (cacheGenerations.get(name) || 0) + 1);
  scheduleNodeRefresh(name);
  broadcastControlSnapshot();
}
const nodeRefreshTimer = setInterval(() => scheduleNodeRefresh(), refreshInterval);
nodeRefreshTimer.unref();
scheduleNodeRefresh();

let backupRelay;
const activeBackupNodes = new Set();
let portalBackup;
function getPortalBackup() {
  if (!portalBackup) portalBackup = createPortalBackup({
    directory: process.env.PORTAL_BACKUP_DIR || path.join(process.env.BACKUP_QUEUE_DIR || "/var/lib/wg-captive-portal/backups", "portal"),
    readNodes: () => {
      if (!fs.existsSync(nodeStorePath)) return [];
      const value = JSON.parse(fs.readFileSync(nodeStorePath, "utf8"));
      if (!Array.isArray(value.nodes)) throw new Error("Danh sách server bị lỗi.");
      return value.nodes;
    },
    writeNodes: nodes => {
      const names = new Set([...loadStoredNodes(), ...nodes].map(node => node.name));
      saveStoredNodes(nodes);
      for (const name of names) invalidateNodeCache(name);
      broadcastControlSnapshot();
    },
    getTelegram: getTelegramConfig,
    send: sendTelegram,
    onChange: broadcastBackups,
  });
  return portalBackup;
}
function getBackupRelay() {
  if (!backupRelay) backupRelay = createBackupRelay({
    directory: process.env.BACKUP_QUEUE_DIR || "/var/lib/wg-captive-portal/backups",
    getNodes: nodeConfigs,
    getTelegram: getTelegramConfig,
    onChange: broadcastBackups,
  });
  return backupRelay;
}
const backupTimer = setInterval(() => {
  try {
    const telegram = getTelegramConfig();
    if (!telegram.botToken || !telegram.chatId) return;
    getBackupRelay().tick().catch(() => console.error("Backup queue processing failed"));
  }
  catch { console.error("Backup queue unavailable"); }
}, 5000);
backupTimer.unref();
const portalBackupTimer = setInterval(() => {
  if (process.env.PORTAL_BACKUP_SCHEDULE_DISABLED === "1") return;
  try { getPortalBackup().tick().catch(() => console.error("Portal backup failed")); }
  catch { console.error("Portal backup unavailable"); }
}, 60000);
portalBackupTimer.unref();
setImmediate(() => {
  if (!refreshStopped && process.env.PORTAL_BACKUP_SCHEDULE_DISABLED !== "1") {
    try { getPortalBackup().tick().catch(() => console.error("Portal backup failed")); }
    catch { console.error("Portal backup unavailable"); }
  }
});
function backupSnapshot() {
  const telegram = getTelegramConfig();
  const relay = getBackupRelay();
  const jobs = relay.list();
  return { configured: Boolean(telegram.botToken && telegram.chatId), chatId: telegram.chatId,
    ...relay.stats(), totalJobs: jobs.length, jobs: jobs.slice(0, 200), latest: relay.latest(),
    portalBackups: getPortalBackup().list() };
}
function broadcastBackups() {
  if (!controlSockets.size) return;
  setImmediate(() => {
    try {
      const value = JSON.stringify({ type: "backupState", ...backupSnapshot() });
      for (const ws of controlSockets) if (ws.readyState === WebSocket.OPEN) ws.send(value);
    } catch { console.error("Backup status unavailable"); }
  });
}

function cookieValue(req, key) {
  const cookie = String(req.headers.cookie || "");
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === key) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function signSession(value) {
  return crypto.createHmac("sha256", sessionSecret).update(value).digest("hex");
}

const ADMIN_SESSION_SECONDS = 7 * 24 * 60 * 60;
function adminSessionExpiry(req) {
  const value = cookieValue(req, "portal_admin");
  const [user, expires, sig, extra] = value.split(".");
  if (user !== "admin" || extra !== undefined || !/^\d{10}$/.test(expires || "") || !/^[a-f0-9]{64}$/.test(sig || "")) return 0;
  const expiry = Number(expires);
  const now = Math.floor(Date.now() / 1000);
  const expected = signSession(`${user}.${expires}`);
  if (expiry <= now || expiry > now + ADMIN_SESSION_SECONDS || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return 0;
  return expiry;
}
function isAdminAuthed(req) { return adminSessionExpiry(req) > 0; }

function setAdminCookie(res) {
  const session = `admin.${Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS}`;
  const value = `${session}.${signSession(session)}`;
  res.setHeader("Set-Cookie", `portal_admin=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/admin; Max-Age=${ADMIN_SESSION_SECONDS}`);
}

function clearAdminCookie(res) {
  res.setHeader("Set-Cookie", "portal_admin=; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=0");
}

function apiGetJson(baseUrl, token, pathname) {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    const client = target.protocol === "https:" ? https : http;
    const req = client.request(target, {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      timeout: 8000,
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 32 * 1024 * 1024) req.destroy(new Error("Node response too large"));
      });
      response.on("end", () => {
        try {
          const data = JSON.parse(body || "{}");
          if (response.statusCode < 200 || response.statusCode >= 300) {
            const err = new Error(data.error || `Node API returned ${response.statusCode}`);
            err.statusCode = response.statusCode;
            reject(err);
            return;
          }
          resolve(data);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Node API timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function lookupCaptiveToken(node, redirectToken) {
  const configs = nodeConfigs();
  const config = configs[node];
  if (!config?.baseUrl) throw new Error("Node API is not configured");
  if (!config.token) throw new Error("Node API token is not configured");
  const data = await apiGetJson(
    config.baseUrl,
    config.token,
    `/api/v1/captive-token/${encodeURIComponent(redirectToken)}`
  );
  const client = data.client;
  if (!client) throw new Error("Node API did not return client information");
  return {
    node,
    ip: client.ip || "",
    name: client.name || "",
    status: client.status || "unknown",
    expires_at: client.expires_at || "",
    disabled: Boolean(client.disabled),
    expired: Boolean(client.expired),
  };
}

function portalClientScript(client) {
  if (!client) return "";
  const json = JSON.stringify(client).replace(/</g, "\\u003c");
  return `<script>window.__PORTAL_CLIENT__=${json};</script>`;
}

function renderPortal(client = null) {
  return html.replace("<!--PORTAL_CLIENT_DATA-->", portalClientScript(client));
}
function loginPage(error = "", app = false) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico" type="image/x-icon"><title>Portal Admin Login</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#f8fafc;font-family:system-ui,"Segoe UI",Arial,sans-serif}.panel{width:min(420px,calc(100% - 28px));background:#111c2f;border:1px solid rgba(148,163,184,.16);border-radius:16px;padding:24px;box-shadow:0 24px 70px rgba(0,0,0,.34)}h1{margin:0 0 16px}form{display:grid;gap:12px}input,button{border-radius:12px;padding:13px;font:inherit}input{border:1px solid #263449;background:#08111f;color:#fff}button{border:0;background:#2f6df6;color:#fff;font-weight:850}.err{color:#fecaca;margin:0 0 12px}</style></head><body><main class="panel"><h1>Portal Admin</h1>${error ? `<p class="err">${error}</p>` : ""}<form method="post" action="/admin/login"><input type="hidden" name="app" value="${app ? "1" : "0"}"><input type="password" name="password" placeholder="Admin password" autofocus><button type="submit">Login</button></form></main></body></html>`;
}

async function handleAdmin(req, res, url) {
  if (req.method === "POST" && url.pathname === "/admin/login") {
    const body = new URLSearchParams(await readBody(req));
    if (String(body.get("password") || "") === adminPassword) {
      setAdminCookie(res);
      res.writeHead(302, { Location: body.get("app") === "1" ? "/admin/app" : "/admin" });
      return res.end();
    }
    return sendHtml(res, loginPage("Sai mat khau", body.get("app") === "1"));
  }
  if (req.method === "POST" && url.pathname === "/admin/logout") {
    clearAdminCookie(res);
    res.writeHead(302, { Location: "/admin" });
    return res.end();
  }
  if (!isAdminAuthed(req)) {
    if (url.pathname.startsWith("/admin/api/control/") || url.pathname.startsWith("/admin/api/backup/"))
      return sendJson(res, 401, { ok: false, error: "Phiên đăng nhập đã hết hạn" });
    return sendHtml(res, loginPage("", url.pathname === "/admin/app"));
  }
  const portalBackupDownload = url.pathname.match(/^\/admin\/api\/backup\/portal\/(portal-\d{4}-\d{2}-\d{2}\.json\.gz)$/);
  if (req.method === "GET" && portalBackupDownload) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https") return sendJson(res, 403, { ok: false, error: "HTTPS reverse proxy required" });
    try {
      const file = getPortalBackup().open(portalBackupDownload[1]);
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": file.size,
        "Content-Disposition": `attachment; filename="${file.filename}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      const stream = fs.createReadStream(null, { fd: file.fd, autoClose: true });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    } catch (error) { return sendJson(res, error.code === "ENOENT" ? 404 : 500, { ok: false, error: "Không tìm thấy backup portal." }); }
  }
  const backupDownload = url.pathname.match(/^\/admin\/api\/backup\/latest\/([^/]+)$/);
  if (req.method === "GET" && backupDownload) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https") {
      return sendJson(res, 403, { ok: false, error: "HTTPS reverse proxy required" });
    }
    const name = decodeURIComponent(backupDownload[1]);
    if (!name || name !== safeNodeName(name)) return sendJson(res, 400, { ok: false, error: "Tên server không hợp lệ." });
    try {
      const file = getBackupRelay().openLatest(name);
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": file.size,
        "Content-Disposition": `attachment; filename="${file.filename}"`,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      const stream = fs.createReadStream(null, { fd: file.fd, autoClose: true });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    } catch (error) {
      return sendJson(res, error.status || 500, { ok: false, error: error.status ? error.message : "Không đọc được backup." });
    }
  }
  const assets = {
    "/admin": ["index.html", "text/html"],
    "/admin/": ["index.html", "text/html"],
    "/admin/app": ["index.html", "text/html"],
    "/admin/control": ["index.html", "text/html"],
    "/admin/control/": ["index.html", "text/html"],
    "/admin/control/captive.js": ["captive.js", "text/javascript"],
    "/admin/control/app.js": ["app.js", "text/javascript"],
    "/admin/control/style.css": ["style.css", "text/css"],
  };
  if (req.method === "GET" && assets[url.pathname]) {
    const [file, type] = assets[url.pathname];
    res.writeHead(200, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff" });
    const content = fs.readFileSync(path.join(__dirname, "control", file));
    return res.end(url.pathname === "/admin/app" ? content.toString("utf8").replace("<body>", '<body class="captive-app">') : content);
  }
  if (req.method === "GET" && url.pathname === "/admin/api/control/state") {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https") {
      return sendJson(res, 403, { ok: false, error: "HTTPS reverse proxy required" });
    }
    return sendJson(res, 200, { ok: true, ...controlSnapshot() });
  }
  const backupControl = url.pathname.match(/^\/admin\/api\/control\/backup\/(config|portal\/(?:create|restore)|nodes\/([^/]+)\/(settings|run))$/);
  if (req.method === "POST" && backupControl) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https" ||
        req.headers.origin !== `https://${req.headers.host}` ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return sendJson(res, 403, { ok: false, error: "Yêu cầu quản lý không hợp lệ" });
    }
    const input = await readJsonBody(req);
    if (backupControl[1] === "config") {
      try { saveTelegramConfig(input); broadcastBackups(); return sendJson(res, 200, { ok: true }); }
      catch (error) { return sendJson(res, 400, { ok: false, error: error.message }); }
    }
    if (backupControl[1] === "portal/create") {
      try {
        const name = getPortalBackup().create();
        getPortalBackup().tick().catch(() => console.error("Portal backup delivery failed"));
        return sendJson(res, 200, { ok: true, name });
      } catch (error) { return sendJson(res, 400, { ok: false, error: error.message }); }
    }
    if (backupControl[1] === "portal/restore") {
      if (input.confirmation !== "RESTORE") return sendJson(res, 400, { ok: false, error: "Chưa xác nhận khôi phục portal." });
      try {
        const count = getPortalBackup().restore({ name: input.name, archive: input.archive });
        return sendJson(res, 200, { ok: true, count });
      } catch (error) { return sendJson(res, 400, { ok: false, error: error.message }); }
    }
    const name = decodeURIComponent(backupControl[2]);
    const node = loadStoredNodes().find(item => item.name === name);
    if (!node) return sendJson(res, 404, { ok: false, error: "Không tìm thấy server." });
    const isRun = backupControl[3] === "run";
    if (isRun && activeBackupNodes.has(name)) return sendJson(res, 409, { ok: false, error: "Backup của server đang chạy." });
    if (isRun) activeBackupNodes.add(name);
    try {
      if (backupControl[3] === "settings" && input.action === "read") {
        const state = await apiGetJson(node.baseUrl, node.token, "/api/v1/state");
        if (!state.config || typeof state.config !== "object") throw new Error("Server không trả cấu hình backup.");
        const config = state.config;
        return sendJson(res, 200, { ok: true, settings: {
          delivery: config.BACKUP_DELIVERY || "direct",
          portalUrl: config.PORTAL_URL || "",
          portalTokenSet: Boolean(config.BACKUP_PORTAL_TOKEN_SET),
          enabled: config.TELEGRAM_BACKUP_ENABLED !== "0",
          autoEnabled: config.AUTO_BACKUP_ENABLED === "1",
          times: config.AUTO_BACKUP_TIMES || "",
        } });
      }
      let target, payload;
      if (backupControl[3] === "run") {
        target = "backup"; payload = {};
      } else {
        if (input.action !== "save" || typeof input.enabled !== "boolean" || typeof input.autoEnabled !== "boolean" ||
            !["portal", "direct"].includes(input.delivery) || typeof input.times !== "string") {
          return sendJson(res, 400, { ok: false, error: "Cấu hình backup không hợp lệ." });
        }
        const times = input.times.split(",").map(value => value.trim()).filter(Boolean);
        if ((input.autoEnabled && !times.length) || times.some(value => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) ||
            new Set(times).size !== times.length || times.length > 24) {
          return sendJson(res, 400, { ok: false, error: "Nhập giờ HH:MM, cách nhau bằng dấu phẩy." });
        }
        const current = await apiGetJson(node.baseUrl, node.token, "/api/v1/state");
        if (!current.config || typeof current.config !== "object") throw new Error("Server không trả cấu hình backup.");
        if (input.delivery === "portal" && !current.config.PORTAL_URL) {
          return sendJson(res, 400, { ok: false, error: "Hãy cấu hình Portal URL trên node trước." });
        }
        if (input.delivery === "portal" && !/^[A-Za-z0-9_.-]{16,512}$/.test(node.token || "")) {
          return sendJson(res, 400, { ok: false, error: "API token của node không hợp lệ để gửi backup qua portal." });
        }
        target = "settings";
        payload = { BACKUP_DELIVERY: input.delivery, TELEGRAM_BACKUP_ENABLED: input.enabled ? "1" : "0",
          AUTO_BACKUP_ENABLED: input.autoEnabled ? "1" : "0", AUTO_BACKUP_TIMES: times.join(",") };
        if (input.delivery === "portal") payload.BACKUP_PORTAL_TOKEN = node.token;
      }
      const base = new URL(node.baseUrl);
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("Địa chỉ server không hợp lệ.");
      const response = await fetch(base.href.replace(/\/+$/, "") + "/api/v1/" + target, {
        method: "POST", headers: { Authorization: "Bearer " + node.token, "Content-Type": "application/json" },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(180000), redirect: "error",
      });
      const result = await response.json();
      if (!response.ok || result.ok === false) throw new Error(result.error || "Node từ chối yêu cầu.");
      if (target === "backup") {
        const delivery = result.backup?.telegram || {};
        broadcastBackups();
        return sendJson(res, 200, { ok: true, delivery: { ok: Boolean(delivery.ok), skipped: Boolean(delivery.skipped),
          via: delivery.via || "", state: delivery.state || "" } });
      }
      const cached = cachedNodes.get(nodeIdentity(node));
      if (cached) cachedNodes.set(nodeIdentity(node), { ...cached, backupAutoEnabled: input.autoEnabled });
      invalidateNodeCache(name);
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendJson(res, 502, { ok: false, error: "Không thể hoàn tất thao tác backup trên server." });
    } finally {
      if (isRun) activeBackupNodes.delete(name);
    }
  }
  if (url.pathname === "/admin/api/control/servers" || url.pathname === "/admin/api/control/servers/order" ||
      /^\/admin\/api\/control\/servers\/[^/]+(?:\/refresh)?$/.test(url.pathname)) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https" ||
        req.headers.origin !== `https://${req.headers.host}` ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return sendJson(res, 403, { ok: false, error: "Yêu cầu quản lý không hợp lệ" });
    }
    if (req.method === "POST" && url.pathname === "/admin/api/control/servers/order") {
      const { names, expected } = await readJsonBody(req);
      const nodes = loadStoredNodes();
      const current = nodes.map(node => node.name);
      if (!Array.isArray(names) || !Array.isArray(expected) ||
          JSON.stringify(expected) !== JSON.stringify(current) ||
          names.length !== current.length || new Set(names).size !== current.length ||
          names.some(name => !current.includes(name))) {
        return sendJson(res, 409, { ok: false, error: "Danh sách server đã thay đổi. Hãy thử lại." });
      }
      const byName = new Map(nodes.map(node => [node.name, node]));
      saveStoredNodes(names.map(name => byName.get(name)));
      broadcastControlSnapshot();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/admin/api/control/servers") {
      const input = await readJsonBody(req);
      const name = String(input.name || "").trim();
      if (!name || name !== safeNodeName(name)) return sendJson(res, 400, { ok: false, error: "Tên server chỉ gồm chữ, số, dấu chấm, gạch dưới hoặc gạch ngang." });
      const nodes = loadStoredNodes();
      const previous = nodes.find(node => node.name === name);
      if (Boolean(input.edit) !== Boolean(previous)) return sendJson(res, 409, { ok: false, error: previous ? "Tên server đã tồn tại." : "Server không tồn tại." });
      let base;
      try {
        base = new URL(normalizeBaseUrl(input.baseUrl));
        if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
      } catch { return sendJson(res, 400, { ok: false, error: "Địa chỉ server không hợp lệ." }); }
      const normalized = base.href.replace(/\/+$/, "");
      if (nodes.some(node => node.name !== name && normalizeBaseUrl(node.baseUrl).toLowerCase() === normalized.toLowerCase()))
        return sendJson(res, 409, { ok: false, error: "Địa chỉ server đã tồn tại." });
      if (!previous && !String(input.token || "").trim()) return sendJson(res, 400, { ok: false, error: "Nhập API token." });
      const node = upsertNode({ name, baseUrl: normalized, token: input.token });
      invalidateNodeCache(node.name);
      return sendJson(res, 200, { ok: true });
    }
    const refreshMatch = url.pathname.match(/^\/admin\/api\/control\/servers\/([^/]+)\/refresh$/);
    if (req.method === "POST" && refreshMatch) {
      const name = decodeURIComponent(refreshMatch[1]);
      if (!name || name !== safeNodeName(name)) return sendJson(res, 400, { ok: false, error: "Tên server không hợp lệ." });
      if (!loadStoredNodes().some(node => node.name === name)) return sendJson(res, 404, { ok: false, error: "Server không tồn tại." });
      if (!manualRefreshes.has(name)) {
        manualRefreshes.set(name, Symbol(name));
        scheduleNodeRefresh(name);
        broadcastControlSnapshot();
      }
      return sendJson(res, 202, { ok: true });
    }
    const match = url.pathname.match(/^\/admin\/api\/control\/servers\/([^/]+)$/);
    if (req.method === "DELETE" && match) {
      const name = decodeURIComponent(match[1]);
      if (!name || name !== safeNodeName(name)) return sendJson(res, 400, { ok: false, error: "Tên server không hợp lệ." });
      if (!deleteNode(name)) return sendJson(res, 404, { ok: false, error: "Server không tồn tại." });
      manualRefreshes.delete(name);
      invalidateNodeCache(name);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 405, { ok: false, error: "Phương thức không hợp lệ." });
  }
  const bulkMatch = url.pathname.match(/^\/admin\/api\/control\/bulk\/(clients\/sync|expiry\/check)$/);
  if (req.method === "POST" && bulkMatch) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https" ||
        req.headers.origin !== `https://${req.headers.host}` ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return sendJson(res, 403, { ok: false, error: "Yêu cầu quản lý không hợp lệ" });
    }
    const nodes = loadStoredNodes();
    const failures = [], missing = [], newlyExpired = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, nodes.length) }, async () => {
      while (next < nodes.length) {
        const node = nodes[next++];
        try {
          const base = new URL(node.baseUrl);
          if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("Invalid URL");
          const response = await fetch(base.href.replace(/\/+$/, "") + "/api/v1/" + bulkMatch[1], {
            method: "POST", headers: { Authorization: "Bearer " + node.token, "Content-Type": "application/json" },
            body: "{}", redirect: "error", signal: AbortSignal.timeout(60000),
          });
          const data = await response.json();
          if (!response.ok || data.ok === false) throw new Error("Node rejected request");
          invalidateNodeCache(node.name);
          if (Array.isArray(data.clients)) cachedNodes.set(nodeIdentity(node), { ...cachedNodes.get(nodeIdentity(node)),
            clients: data.clients, updatedAt: new Date().toISOString(), error: null });
          if (Array.isArray(data.result?.missing)) missing.push(...data.result.missing);
          if (Array.isArray(data.result?.newly_expired)) newlyExpired.push(...data.result.newly_expired);
        } catch {
          invalidateNodeCache(node.name);
          failures.push(node.name);
        }
      }
    }));
    return sendJson(res, 200, { ok: true, failures, result: { missing, newly_expired: newlyExpired } });
  }
  const controlMatch = url.pathname.match(/^\/admin\/api\/control\/nodes\/([^/]+)\/(state|clients\/sync|expiry\/check|clients\/[^/]+(?:\/(?:status|expiry))?)$/);
  if (controlMatch) {
    const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (!localProxy || req.headers["x-forwarded-proto"] !== "https") {
      return sendJson(res, 403, { ok: false, error: "HTTPS reverse proxy required" });
    }
    const origin = req.headers.origin;
    if (origin && origin !== `https://${req.headers.host}`) {
      return sendJson(res, 403, { ok: false, error: "Origin không hợp lệ" });
    }
    if (req.method !== "GET" && (!origin || !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || ""))) {
      return sendJson(res, 403, { ok: false, error: "Yêu cầu quản lý không hợp lệ" });
    }
    const nodeName = decodeURIComponent(controlMatch[1]);
    const node = loadStoredNodes().find((item) => item.name === nodeName);
    if (!node) return sendJson(res, 404, { ok: false, error: "Không tìm thấy server" });
    const endpoint = controlMatch[2];
    const methods = endpoint === "state" ? ["GET"] :
      endpoint === "clients/sync" || endpoint === "expiry/check" || /\/(status|expiry)$/.test(endpoint) ? ["POST"] : ["DELETE"];
    if (!methods.includes(req.method)) return sendJson(res, 405, { ok: false, error: "Phương thức không hợp lệ" });
    const payload = req.method === "GET" ? undefined : await readBody(req);
    let base;
    try {
      base = new URL(node.baseUrl);
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
    } catch {
      return sendJson(res, 400, { ok: false, error: "Địa chỉ server không hợp lệ" });
    }
    try {
      const response = await fetch(base.href.replace(/\/+$/, "") + "/api/v1/" + endpoint, {
        method: req.method,
        headers: { Authorization: "Bearer " + node.token, "Content-Type": "application/json" },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw new Error("Phản hồi quá lớn");
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let data;
      try { data = JSON.parse(text); }
      catch { throw new Error("Server không trả JSON từ API v1"); }
      if (data.config && typeof data.config === "object") {
        for (const name of Object.keys(data.config)) {
          if (/TOKEN|PASSWORD|SECRET|PRIVATE_KEY/i.test(name)) data.config[name] = "••••••";
        }
      }
      if (req.method !== "GET") {
        invalidateNodeCache(nodeName);
        if (response.ok && Array.isArray(data.clients)) {
          cachedNodes.set(nodeIdentity(node), { ...cachedNodes.get(nodeIdentity(node)),
            clients: data.clients, updatedAt: new Date().toISOString(), error: null });
        }
      }
      return sendJson(res, response.status, data);
    } catch (error) {
      if (req.method !== "GET") invalidateNodeCache(nodeName);
      return sendJson(res, 502, { ok: false, error: error.name === "TimeoutError" ? "Server không phản hồi trong 60 giây" : "Không kết nối được API server" });
    }
  }
  if (req.method === "GET" && url.pathname === "/admin/api/backups") {
    return sendJson(res, 200, { ok: true, ...getBackupRelay().stats() });
  }
  if (req.method === "GET" && url.pathname === "/admin/api/nodes") {
    return sendJson(res, 200, { ok: true, nodes: loadStoredNodes().map(publicNode) });
  }
  if (req.method === "POST" && url.pathname === "/admin/api/nodes") {
    try {
      const node = upsertNode(await readJsonBody(req));
      invalidateNodeCache(node.name);
      return sendJson(res, 200, { ok: true, nodes: loadStoredNodes().map(publicNode) });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  const deleteMatch = url.pathname.match(/^\/admin\/api\/nodes\/([^/]+)$/);
  if (req.method === "DELETE" && deleteMatch) {
    const nodeName = decodeURIComponent(deleteMatch[1]);
    deleteNode(nodeName);
    invalidateNodeCache(nodeName);
    return sendJson(res, 200, { ok: true, nodes: loadStoredNodes().map(publicNode) });
  }
  return sendJson(res, 404, { ok: false, error: "Không tìm thấy trang quản trị." });
}

async function handlePortal(req, res, url) {
  const rawNode = String(url.searchParams.get("node") || "").trim();
  const node = safeNodeName(rawNode);
  const redirectToken = String(url.searchParams.get("token") || "").trim();
  if (node && node === rawNode && /^[A-Za-z0-9_-]{20,128}$/.test(redirectToken)) {
    try {
      return sendHtml(res, renderPortal(await lookupCaptiveToken(node, redirectToken)));
    } catch (error) {
      console.warn(`Portal lookup failed for node ${node}: ${error.message}`);
    }
  }
  return sendHtml(res, renderPortal());
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      const icon = fs.readFileSync(path.join(__dirname, "control", "favicon.ico"));
      res.writeHead(200, { "Content-Type": "image/x-icon", "Content-Length": icon.length, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
      return res.end(icon);
    }
    if (req.method === "GET" && url.pathname === "/notice-favicon.svg") {
      const icon = fs.readFileSync(path.join(__dirname, "control", "notice-favicon.svg"));
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": icon.length, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
      return res.end(icon);
    }
    if (req.method === "GET" && url.pathname === "/notice-favicon.ico") {
      const icon = fs.readFileSync(path.join(__dirname, "control", "notice-favicon.ico"));
      res.writeHead(200, { "Content-Type": "image/x-icon", "Content-Length": icon.length, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
      return res.end(icon);
    }
    if (url.pathname === "/api/v1/backups") {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "Use POST" });
      // Trust TLS termination only from our loopback reverse proxy.
      const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
      if (!localProxy || req.headers["x-forwarded-proto"] !== "https") {
        req.resume();
        res.setHeader("Connection", "close");
        return sendJson(res, 403, { ok: false, error: "HTTPS reverse proxy required" });
      }
      try {
        const backup = await getBackupRelay().receive(req);
        return sendJson(res, 202, { ok: true, backup });
      } catch (error) {
        req.resume();
        res.setHeader("Connection", "close");
        return sendJson(res, error.status || 500, { ok: false, error: error.status ? error.message : "Backup upload failed" });
      }
    }
    if (url.pathname === "/noti" || url.pathname === "/noti/") return sendHtml(res, notiHtml);
    if (isAdminPath(url)) return await handleAdmin(req, res, url);
    return await handlePortal(req, res, url);
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { ok: false, error: error.message });
  }
});

const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
server.on("upgrade", (req, socket, head) => {
  const localProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
  let expiry = 0;
  try { expiry = adminSessionExpiry(req); } catch {}
  const target = new URL(req.url || "/", "http://localhost");
  if (target.pathname !== "/admin/control/stream" || !localProxy ||
      req.headers["x-forwarded-proto"] !== "https" ||
      req.headers.origin !== `https://${req.headers.host}` || !expiry) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  websocketServer.handleUpgrade(req, socket, head, ws => {
    controlSockets.add(ws);
    ws.isAlive = true;
    ws.on("error", () => {});
    ws.on("pong", () => { ws.isAlive = true; });
    const expiryTimer = setTimeout(() => ws.close(4001, "Session expired"), Math.max(0, expiry * 1000 - Date.now()));
    expiryTimer.unref();
    ws.on("close", () => { clearTimeout(expiryTimer); controlSockets.delete(ws); });
    ws.send(JSON.stringify({ type: "snapshot", ...controlSnapshot() }));
    ws.on("message", async (bytes, isBinary) => {
      let message;
      try {
        if (isBinary) throw new Error("Yêu cầu không hợp lệ");
        message = JSON.parse(bytes.toString("utf8"));
        if (message?.type === "getSnapshot") {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "snapshot", ...controlSnapshot() }));
          return;
        }
        if (message?.type === "getBackupStats") {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "backupState", ...backupSnapshot() }));
          return;
        }
        if (!message || typeof message.id !== "string" || message.id.length > 100 ||
            typeof message.path !== "string" || !["POST", "DELETE"].includes(message.method) ||
            !/^\/admin\/api\/control\/(?:servers(?:\/[^/]+(?:\/refresh)?)?|backup\/(?:config|portal\/(?:create|restore)|nodes\/[^/]+\/(?:settings|run))|bulk\/(?:clients\/sync|expiry\/check)|nodes\/[^/]+\/(?:clients\/sync|expiry\/check|clients\/[^/]+(?:\/(?:status|expiry))?))$/.test(message.path)) {
          throw new Error("Yêu cầu không hợp lệ");
        }
        const payload = JSON.stringify(message.body ?? {});
        const fakeReq = Readable.from([payload]);
        fakeReq.method = message.method;
        fakeReq.url = message.path;
        fakeReq.headers = { ...req.headers, "content-type": "application/json" };
        fakeReq.socket = req.socket;
        let code = 500;
        const fakeRes = {
          writeHead(status) { code = status; },
          end(body) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
              type: "result", id: message.id, status: code, data: JSON.parse(body || "{}"),
            }));
          },
        };
        await handleAdmin(fakeReq, fakeRes, new URL(message.path, "http://localhost"));
      } catch {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
          type: "result", id: typeof message?.id === "string" ? message.id : "", status: 400,
          data: { ok: false, error: "Yêu cầu không hợp lệ" },
        }));
      }
    });
  });
});
const socketHeartbeat = setInterval(() => {
  for (const ws of controlSockets) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);
socketHeartbeat.unref();

server.listen(port, host, () => {
  console.log(`wg-captive-portal listening on http://${host}:${port}`);
});

module.exports = server;
server.on("close", () => {
  refreshStopped = true;
  clearInterval(backupTimer);
  clearInterval(portalBackupTimer);
  clearInterval(nodeRefreshTimer);
  clearInterval(socketHeartbeat);
  for (const ws of controlSockets) ws.terminate();
  websocketServer.close();
});
