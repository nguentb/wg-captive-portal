"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { once } = require("node:events");
const WebSocket = require("ws");

test("backup settings, manual run and Telegram configuration use the authenticated stream", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-backup-ui-"));
  const nodeToken = "node-token-123456789";
  let savedPatch;
  let autoEnabled = "1";
  const node = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + nodeToken);
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/v1/state") return res.end(JSON.stringify({ clients: [], config: {
        BACKUP_DELIVERY: "portal", BACKUP_PORTAL_TOKEN_SET: true, PORTAL_URL: "https://portal.test",
        AUTO_BACKUP_ENABLED: autoEnabled, AUTO_BACKUP_TIMES: "02:00", TELEGRAM_BACKUP_ENABLED: "1",
        TELEGRAM_BOT_TOKEN: "node-secret-must-not-appear",
      } }));
      if (req.url === "/api/v1/settings") {
        savedPatch = JSON.parse(body);
        autoEnabled = savedPatch.AUTO_BACKUP_ENABLED;
        return res.end(JSON.stringify({ ok: true, config: { TELEGRAM_BOT_TOKEN: "node-secret-must-not-appear" } }));
      }
      if (req.url === "/api/v1/backup") return res.end(JSON.stringify({ ok: true, backup: {
        path: "/secret/backup.tar.gz", telegram: { ok: true, via: "portal", state: "queued" },
      } }));
      res.writeHead(404); res.end("{}");
    });
  });
  node.listen(0, "127.0.0.1");
  await once(node, "listening");
  const store = path.join(dir, "nodes.json");
  const config = path.join(dir, "telegram.json");
  fs.writeFileSync(store, JSON.stringify({ nodes: [{ name: "node1", baseUrl: `http://127.0.0.1:${node.address().port}`, token: nodeToken }] }));
  Object.assign(process.env, { HOST: "127.0.0.1", PORT: "0", NODE_STORE: store, TELEGRAM_CONFIG_PATH: config,
    BACKUP_QUEUE_DIR: path.join(dir, "queue"), SESSION_SECRET: "backup-test-secret" });
  const portal = require("../server");
  await once(portal, "listening");
  const session = "admin." + (Math.floor(Date.now() / 1000) + 3600);
  const cookie = "portal_admin=" + session + "." + crypto.createHmac("sha256", "backup-test-secret").update(session).digest("hex");
  const socket = new WebSocket(`ws://127.0.0.1:${portal.address().port}/admin/control/stream`, {
    headers: { cookie, "x-forwarded-proto": "https", origin: `https://127.0.0.1:${portal.address().port}` },
  });
  const messages = [];
  socket.on("message", data => messages.push(JSON.parse(data.toString())));
  await once(socket, "open");
  async function command(id, route, body) {
    socket.send(JSON.stringify({ id, method: "POST", path: "/admin/api/control/backup/" + route, body }));
    for (let attempt = 0; attempt < 100 && !messages.some(message => message.id === id); attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    return messages.find(message => message.id === id);
  }
  try {
    const botToken = "123456:abcdefghijklmnopqrstuv";
    assert.equal((await command("config", "config", { botToken, chatId: "-100123" })).status, 200);
    assert.equal((await command("keep", "config", { botToken: "", chatId: "@testchannel" })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).botToken, botToken);
    socket.send(JSON.stringify({ type: "getBackupStats" }));
    for (let attempt = 0; attempt < 100 && !messages.some(message => message.type === "backupState" && message.chatId === "@testchannel"); attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const backupState = messages.find(message => message.type === "backupState" && message.chatId === "@testchannel");
    assert.equal(backupState?.configured, true);
    const archive = zlib.gzipSync(Buffer.from("private backup"));
    const upload = await fetch(`http://127.0.0.1:${portal.address().port}/api/v1/backups`, {
      method: "POST", headers: { "x-forwarded-proto": "https", Authorization: "Bearer " + nodeToken,
        "X-Backup-Node": "node1", "X-Backup-Filename": "backup.tar.gz",
        "X-Backup-Sha256": crypto.createHash("sha256").update(archive).digest("hex"),
        "Content-Length": String(archive.length) }, body: archive,
    });
    assert.equal(upload.status, 202);
    const downloadUrl = `http://127.0.0.1:${portal.address().port}/admin/api/backup/latest/node1`;
    assert.equal((await fetch(downloadUrl)).status, 401);
    const insecure = await fetch(downloadUrl, { headers: { cookie } });
    assert.equal(insecure.status, 403);
    const download = await fetch(downloadUrl, { headers: { cookie, "x-forwarded-proto": "https" } });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition"), /backup\.tar\.gz/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
    const read = await command("read", "nodes/node1/settings", { action: "read" });
    assert.equal(read.data.settings.times, "02:00");
    assert.doesNotMatch(JSON.stringify(read), /node-secret-must-not-appear|node-token/);
    const saved = await command("save", "nodes/node1/settings", { action: "save", delivery: "portal",
      enabled: true, autoEnabled: true, times: "03:15, 16:30" });
    assert.equal(saved.status, 200);
    assert.equal(savedPatch.BACKUP_PORTAL_TOKEN, nodeToken);
    assert.equal(savedPatch.AUTO_BACKUP_TIMES, "03:15,16:30");
    const invalid = await command("invalid", "nodes/node1/settings", { action: "save", delivery: "portal",
      enabled: true, autoEnabled: true, times: "25:00" });
    assert.equal(invalid.status, 400);
    const disabled = await command("disable-auto", "nodes/node1/settings", { action: "save", delivery: "portal",
      enabled: true, autoEnabled: false, times: "02:00" });
    assert.equal(disabled.status, 200);
    for (let attempt = 0; attempt < 100 && !messages.some(message => message.type === "snapshot" &&
      message.servers[0]?.backupAutoEnabled === false); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(messages.some(message => message.type === "snapshot" && message.servers[0]?.backupAutoEnabled === false));
    messages.length = 0;
    const enabled = await command("enable-auto", "nodes/node1/settings", { action: "save", delivery: "portal",
      enabled: true, autoEnabled: true, times: "02:00" });
    assert.equal(enabled.status, 200);
    for (let attempt = 0; attempt < 100 && !messages.some(message => message.type === "snapshot" &&
      message.servers[0]?.backupAutoEnabled === true); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(messages.some(message => message.type === "snapshot" && message.servers[0]?.backupAutoEnabled === true));
    const run = await command("run", "nodes/node1/run", {});
    assert.equal(run.data.delivery.state, "queued");
    assert.doesNotMatch(JSON.stringify(messages), /node-secret-must-not-appear|node-token-123456789|123456:abcdefghijklmnopqrstuv|\/secret\/backup/);
  } finally {
    socket.terminate();
    await new Promise(resolve => portal.close(resolve));
    await new Promise(resolve => node.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
