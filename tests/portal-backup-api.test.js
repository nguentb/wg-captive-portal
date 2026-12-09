"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { once } = require("node:events");
const WebSocket = require("ws");

test("portal backups can be downloaded and restored through authenticated endpoints", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "portal-backup-api-"));
  const nodeStore = path.join(directory, "nodes.json");
  fs.writeFileSync(nodeStore, JSON.stringify({ nodes: [{ name: "wg1", baseUrl: "https://example.test", token: "private-node-token" }] }));
  Object.assign(process.env, { HOST: "127.0.0.1", PORT: "0", NODE_STORE: nodeStore,
    BACKUP_QUEUE_DIR: path.join(directory, "queue"), TELEGRAM_CONFIG_PATH: path.join(directory, "telegram.json"),
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", SESSION_SECRET: "portal-test", PORTAL_BACKUP_SCHEDULE_DISABLED: "1" });
  const portal = require("../server");
  await once(portal, "listening");
  const session = "admin." + (Math.floor(Date.now() / 1000) + 3600);
  const cookie = "portal_admin=" + session + "." + crypto.createHmac("sha256", "portal-test").update(session).digest("hex");
  const origin = `https://127.0.0.1:${portal.address().port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${portal.address().port}/admin/control/stream`,
    { headers: { cookie, origin, "x-forwarded-proto": "https" } });
  const messages = [];
  socket.on("message", data => messages.push(JSON.parse(data.toString())));
  await once(socket, "open");
  async function command(id, action, body) {
    socket.send(JSON.stringify({ id, method: "POST", path: "/admin/api/control/backup/portal/" + action, body }));
    for (let n = 0; n < 100 && !messages.some(message => message.id === id); n++)
      await new Promise(resolve => setTimeout(resolve, 10));
    return messages.find(message => message.id === id);
  }
  try {
    const created = await command("create", "create", {});
    assert.equal(created.status, 200);
    assert.doesNotMatch(JSON.stringify(created), /private-node-token/);
    const url = `http://127.0.0.1:${portal.address().port}/admin/api/backup/portal/${created.data.name}`;
    assert.equal((await fetch(url)).status, 401);
    const downloaded = await fetch(url, { headers: { cookie, "x-forwarded-proto": "https" } });
    assert.equal(downloaded.status, 200);
    const archive = Buffer.from(await downloaded.arrayBuffer());
    fs.writeFileSync(nodeStore, JSON.stringify({ nodes: [] }));
    const denied = await command("denied", "restore", { name: created.data.name });
    assert.equal(denied.status, 400);
    assert.deepEqual(JSON.parse(fs.readFileSync(nodeStore)).nodes, []);
    const restored = await command("restore", "restore", { archive: archive.toString("base64"), confirmation: "RESTORE" });
    assert.equal(restored.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(nodeStore)).nodes[0].token, "private-node-token");
  } finally {
    socket.terminate();
    await new Promise(resolve => portal.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
