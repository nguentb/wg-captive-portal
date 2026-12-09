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
    assert.equal((await request("/")).code, 200);
    assert.equal((await request("/noti")).code, 200);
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
