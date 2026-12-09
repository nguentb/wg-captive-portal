"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { createPortalBackup } = require("../portal-backup");

test("daily portal backups retain seven days, retry delivery, and restore validated nodes", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "portal-snapshots-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let current = new Date(2026, 0, 1, 1, 59);
  let nodes = [{ name: "wg1", baseUrl: "https://wg.example:51822", token: "private-token" }];
  let fail = true, sends = 0;
  const make = () => createPortalBackup({ directory, now: () => current, readNodes: () => nodes,
    writeNodes: value => { nodes = value; }, getTelegram: () => ({ botToken: "bot", chatId: "1" }),
    send: async () => { sends++; if (fail) throw Error("offline"); } });
  let backups = make();
  await backups.tick();
  assert.equal(backups.list().length, 0);
  current = new Date(2026, 0, 1, 2, 0);
  await backups.tick();
  assert.equal(backups.list()[0].attempts, 1);
  fail = false;
  current = new Date(2026, 0, 1, 2, 1);
  backups = make();
  await backups.tick();
  assert.equal(sends, 2);
  assert.ok(backups.list()[0].sentAt);
  for (let day = 2; day <= 8; day++) {
    current = new Date(2026, 0, day, 2, 0);
    nodes = [{ name: "wg" + day, baseUrl: "https://wg.example:51822", token: "token-" + day }];
    await backups.tick();
  }
  assert.equal(backups.list().length, 7);
  assert.equal(backups.list().some(item => item.day === "2026-01-01"), false);
  const target = backups.list().find(item => item.day === "2026-01-02").name;
  const file = backups.open(target);
  let bytes;
  try { bytes = fs.readFileSync(file.fd); } finally { fs.closeSync(file.fd); }
  assert.equal(backups.restore({ name: target }), 1);
  assert.equal(nodes[0].name, "wg2");
  assert.equal(nodes[0].token, "token-2");
  nodes = [];
  assert.equal(backups.restore({ archive: bytes.toString("base64") }), 1);
  assert.equal(nodes[0].name, "wg2");
  const invalid = zlib.gzipSync(Buffer.from('{"format":"wg-captive-portal-nodes","version":1,"nodes":[{"name":"bad/../name"}]}'));
  assert.throws(() => backups.restore({ archive: invalid.toString("base64") }), /không hợp lệ/);
  assert.equal(nodes[0].name, "wg2");
});
