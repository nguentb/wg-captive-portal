"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createBackupRelay } = require("../backup-relay");

const body = zlib.gzipSync(Buffer.from("test backup"));
const digest = crypto.createHash("sha256").update(body).digest("hex");
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "portal-backups-"));
  const calls = [];
  let time = 1000000, fail = false, configured = true;
  const options = { directory, getNodes: () => ({ ru: { token: "secret-ru" }, other: { token: "secret-other" } }),
    getTelegram: () => configured ? { botToken: "bot-secret", chatId: "123" } : {},
    now: () => time,
    send: async (file, job) => {
      calls.push(job.node);
      assert.deepEqual(fs.readFileSync(file), body);
      if (fail) throw new Error("fake Telegram failure");
    },
  };
  let relay = createBackupRelay(options);
  const server = http.createServer(async (req, res) => {
    try {
      const backup = await relay.receive(req);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, backup }));
    } catch (error) {
      if (req.destroyed && !req.complete) return;
      // Drain complete small test requests before closing, avoiding a TCP reset
      // racing the rejection response on Windows loopback.
      if (!req.readableEnded && Number(req.headers["content-length"]) === body.length) {
        for await (const chunk of req) void chunk;
      } else req.resume();
      res.writeHead(error.status || 500, { Connection: "close" });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  function upload(headers = {}, bytes = body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.address().port, method: "POST", agent: false,
        headers: { Authorization: "Bearer secret-ru", "X-Backup-Node": "ru", "X-Backup-Sha256": digest,
          "X-Backup-Filename": "node-backup.tar.gz", "Content-Length": bytes.length, ...headers },
      }, (res) => {
        let text = "";
        res.on("data", (c) => text += c);
        res.on("end", () => resolve({ code: res.statusCode, ...JSON.parse(text) }));
      });
      req.on("error", reject);
      req.end(bytes);
    });
  }
  return { upload, directory, calls, port: server.address().port, get relay() { return relay; },
    restart() { relay = createBackupRelay(options); }, advance(ms) { time += ms; },
    fail(value) { fail = value; }, configured(value) { configured = value; } };
}

test("authenticates registered nodes, bounds input, verifies SHA and never extracts archives", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.upload({ Authorization: "Bearer bad" })).code, 401);
  assert.equal((await f.upload({ "X-Backup-Node": "unknown" })).code, 401);
  assert.equal((await f.upload({ "X-Backup-Filename": "../secret.tar.gz" })).code, 400);
  assert.equal((await f.upload({ "X-Backup-Sha256": "0".repeat(64) })).code, 400);
  assert.equal((await f.upload({}, Buffer.from("invalid"))).code, 400);
  assert.equal((await f.upload({ "Content-Length": 41 * 1024 * 1024 })).code, 413);
  assert.equal(f.relay.stats().pending, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  f.configured(false);
  assert.equal((await f.upload()).code, 202);
  assert.equal(f.relay.stats().pending, 1);
  assert.equal(f.relay.latest()[0].node, "ru");
});

test("acknowledges durable queue, persists retries/restarts and deduplicates by node and content", async (t) => {
  const f = await fixture(t);
  const first = await f.upload();
  assert.equal(first.code, 202);
  assert.equal(first.backup.state, "queued");
  assert.equal(f.calls.length, 0);
  assert.equal(f.relay.stats().bytes, body.length);
  assert.equal(f.relay.list()[0].node, "ru");
  assert.equal(f.relay.list()[0].sentAt, null);
  const repeat = await f.upload();
  assert.equal(repeat.backup.duplicate, true);
  assert.equal(repeat.backup.id, first.backup.id);
  f.restart();
  f.fail(true);
  await f.relay.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.relay.stats().pending, 1);
  assert.equal(f.relay.list()[0].attempts, 1);
  assert.ok(f.relay.list()[0].nextAttempt);
  f.fail(false);
  await f.relay.tick();
  assert.equal(f.calls.length, 1);
  f.advance(30001);
  f.restart();
  await f.relay.tick();
  assert.equal(f.relay.stats().sent, 1);
  assert.ok(f.relay.list()[0].sentAt);
  assert.equal(f.relay.stats().bytes, 0);
  assert.equal(fs.existsSync(path.join(f.directory, first.backup.id, "backup.tar.gz")), true);
  assert.equal((await f.upload()).backup.state, "sent");
  await f.relay.tick();
  assert.equal(f.calls.length, 2);
  const other = await f.upload({ Authorization: "Bearer secret-other", "X-Backup-Node": "other" });
  assert.notEqual(other.backup.id, first.backup.id);
  f.advance(31 * 86400000);
  await f.relay.tick();
  // Tick may send another node first; expiry is applied on the next pass too.
  await f.relay.tick();
  assert.equal(fs.existsSync(path.join(f.directory, first.backup.id, "backup.tar.gz")), true);
});

test("disk quota refuses new jobs without discarding queued backups", async (t) => {
  const f = await fixture(t);
  const folder = path.join(f.directory, "a".repeat(16) + "-" + "b".repeat(64));
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "job.json"), JSON.stringify({ size: 500 * 1024 * 1024, node: "ru" }));
  fs.writeFileSync(path.join(folder, "backup.tar.gz"), "x");
  assert.equal((await f.upload()).code, 507);
  assert.equal(f.relay.stats().pending, 1);
});

test("retains the newest verified backup for each node across restarts", async (t) => {
  const f = await fixture(t);
  const first = await f.upload({ "X-Backup-Filename": "wg-2026-01-01T10-00-00-000Z.tar.gz" });
  await f.relay.tick();
  const newerBody = zlib.gzipSync(Buffer.from("newer backup"));
  const newerDigest = crypto.createHash("sha256").update(newerBody).digest("hex");
  const newerName = "wg-2026-01-02T10-00-00-000Z.tar.gz";
  const bad = await f.upload({ "X-Backup-Sha256": "0".repeat(64), "X-Backup-Filename": newerName }, newerBody);
  assert.equal(bad.code, 400);
  assert.equal(f.relay.latest()[0].id, first.backup.id);
  const newer = await f.upload({ "X-Backup-Sha256": newerDigest, "X-Backup-Filename": newerName }, newerBody);
  assert.equal(newer.code, 202);
  assert.equal(f.relay.latest()[0].id, newer.backup.id);
  assert.equal(fs.existsSync(path.join(f.directory, first.backup.id, "backup.tar.gz")), false);
  f.restart();
  const latest = f.relay.openLatest("ru");
  try { assert.deepEqual(fs.readFileSync(latest.fd), newerBody); }
  finally { fs.closeSync(latest.fd); }
  const olderRetry = await f.upload({ "X-Backup-Filename": "wg-2026-01-01T10-00-00-000Z.tar.gz" });
  assert.equal(olderRetry.backup.duplicate, true);
  assert.equal(f.relay.latest()[0].id, newer.backup.id);
  const other = await f.upload({ Authorization: "Bearer secret-other", "X-Backup-Node": "other" });
  assert.equal(f.relay.latest().find(item => item.node === "other").id, other.backup.id);
});

test("keeps queued files until delivered and does not replace newer backups with older uploads", async (t) => {
  const f = await fixture(t);
  const recentName = "wg-2026-01-03T10-00-00-000Z.tar.gz";
  const olderName = "wg-2026-01-02T10-00-00-000Z.tar.gz";
  const recent = await f.upload({ "X-Backup-Filename": recentName });
  const older = await f.upload({ "X-Backup-Filename": olderName });
  assert.notEqual(recent.backup.id, older.backup.id);
  assert.equal(f.relay.latest()[0].id, recent.backup.id);
  assert.equal(f.relay.stats().pending, 2);
  assert.equal(fs.existsSync(path.join(f.directory, older.backup.id, "backup.tar.gz")), true);
  await f.relay.tick();
  await f.relay.tick();
  assert.equal(f.relay.stats().pending, 0);
  assert.equal(f.relay.latest()[0].id, recent.backup.id);
  assert.equal(fs.existsSync(path.join(f.directory, older.backup.id, "backup.tar.gz")), false);
  assert.equal(fs.existsSync(path.join(f.directory, recent.backup.id, "backup.tar.gz")), true);
});

test("aborted upload cleans staging data and releases the per-node upload lock", async (t) => {
  const f = await fixture(t);
  const partial = http.request({ host: "127.0.0.1", port: f.port, method: "POST", agent: false,
    headers: { Authorization: "Bearer secret-ru", "X-Backup-Node": "ru",
      "X-Backup-Sha256": digest, "X-Backup-Filename": "partial.tar.gz", "Content-Length": body.length } });
  partial.on("error", () => {});
  async function until(check) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Upload state did not settle");
  }
  try {
    partial.write(body.subarray(0, 2));
    await until(() => fs.readdirSync(f.directory).some((name) => name.startsWith("upload-")));
    assert.equal((await f.upload()).code, 429);
    partial.destroy();
    await until(() => fs.readdirSync(f.directory).length === 0);
    assert.equal(f.relay.stats().pending, 0);
    assert.equal((await f.upload()).code, 202);
  } finally { partial.destroy(); }
});
