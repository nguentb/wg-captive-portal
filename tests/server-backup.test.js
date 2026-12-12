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

test("existing portal serves captive pages, protects backup ingress/admin and accepts authenticated HTTPS uploads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-server-backup-"));
  Object.assign(process.env, { HOST: "127.0.0.1", PORT: "0", NODE_STORE: path.join(dir, "nodes.json"),
    BACKUP_QUEUE_DIR: path.join(dir, "queue"), NODE_API_CONFIG: JSON.stringify({ ru: { token: "node-secret" } }),
    TELEGRAM_BOT_TOKEN: "test-bot", TELEGRAM_CHAT_ID: "123", SESSION_SECRET: "session-secret",
  });
  const server = require("../server");
  await once(server, "listening");
  function request(url, headers = {}, bytes) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.address().port, path: url, agent: false,
        method: bytes ? "POST" : "GET", headers: { Connection: "close", ...headers } }, (res) => {
        let body = "";
        res.on("data", (c) => body += c);
        res.on("end", () => resolve({ code: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end(bytes);
    });
  }
  try {
    const portalPage = await request("/");
    assert.equal(portalPage.code, 200);
    assert.match(portalPage.body, /href="\/notice-favicon\.ico\?v=2"/);
    assert.match(portalPage.body, /href="\/notice-favicon\.svg\?v=2"/);
    const notificationPage = await request("/noti");
    assert.equal(notificationPage.code, 200);
    assert.match(notificationPage.body, /href="\/notice-favicon\.ico\?v=2"/);
    assert.match(notificationPage.body, /href="\/notice-favicon\.svg\?v=2"/);
    const icon = await fetch(`http://127.0.0.1:${server.address().port}/favicon.ico`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/x-icon");
    const iconBytes = Buffer.from(await icon.arrayBuffer());
    assert.deepEqual([...iconBytes.subarray(0, 4)], [0, 0, 1, 0]);
    const noticeIcon = await fetch(`http://127.0.0.1:${server.address().port}/notice-favicon.svg`);
    assert.equal(noticeIcon.status, 200);
    assert.equal(noticeIcon.headers.get("content-type"), "image/svg+xml");
    assert.match(await noticeIcon.text(), /^<svg/);
    const noticeIco = await fetch(`http://127.0.0.1:${server.address().port}/notice-favicon.ico?v=2`);
    assert.equal(noticeIco.status, 200);
    assert.equal(noticeIco.headers.get("content-type"), "image/x-icon");
    assert.deepEqual([...Buffer.from(await noticeIco.arrayBuffer()).subarray(0, 4)], [0, 0, 1, 0]);
    assert.match((await request("/admin/api/backups")).body, /Portal Admin Login/);
    const bytes = zlib.gzipSync(Buffer.from("backup"));
    const headers = { Authorization: "Bearer node-secret", "X-Backup-Node": "ru",
      "X-Backup-Sha256": crypto.createHash("sha256").update(bytes).digest("hex"),
      "X-Backup-Filename": "test.tar.gz", "Content-Length": bytes.length };
    assert.equal((await request("/api/v1/backups", headers, bytes)).code, 403);
    assert.equal((await request("/api/v1/backups", { ...headers, "X-Forwarded-Proto": "https" }, bytes)).code, 202);
    const session = "admin." + (Math.floor(Date.now() / 1000) + 3600);
    const signature = crypto.createHmac("sha256", "session-secret").update(session).digest("hex");
    const result = await request("/admin/api/backups", { Cookie: "portal_admin=" + session + "." + signature });
    assert.equal(JSON.parse(result.body).pending, 1);
    assert.doesNotMatch(result.body, /node-secret|test-bot/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
