"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("the app reconnects without replaying commands and renders pushed state", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../control/app.js"), "utf8");
  const elements = new Map();
  const timers = [];
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
  }
  const context = vm.createContext({
    WebSocket: FakeSocket,
    location: { host: "portal.test" },
    state: { clients: [] },
    renderClients() {},
    escapeHtml(value) { return String(value); },
    toast() {},
    document: { body: { classList: { contains() { return false; } } }, querySelectorAll() { return []; } },
    setTimeout(callback) { timers.push(callback); },
    $(id) { if (!elements.has(id)) elements.set(id, { textContent: "", addEventListener() {} }); return elements.get(id); },
  });
  vm.runInContext(source, context);
  const first = sockets[0];
  assert.equal(first.url, "wss://portal.test/admin/control/stream");
  first.readyState = FakeSocket.OPEN;
  first.onopen();
  assert.equal(first.sent.shift().type, "getBackupStats");
  first.onmessage({ data: JSON.stringify({ type: "snapshot", servers: [
    { name: "wg", backupAutoEnabled: true, clients: [{ ip: "10.8.0.2", name: "user" }] },
  ] }) });
  assert.equal(context.state.clients[0].name, "user");
  assert.match(elements.get("backupNodeList").innerHTML, /backup-auto-indicator/);
  const command = vm.runInContext('api(API_ENDPOINTS.clientStatus("wg:10.8.0.2"), {method:"POST",body:JSON.stringify({status:"disabled"})})', context);
  assert.equal(first.sent[0].body.status, "disabled");
  first.readyState = 3;
  first.onclose();
  await assert.rejects(command, /Mất kết nối/);
  timers.shift()();
  const second = sockets[1];
  second.readyState = FakeSocket.OPEN;
  second.onopen();
  assert.deepEqual(second.sent.map(message => message.type), ["getBackupStats"]);
  second.onmessage({ data: JSON.stringify({ type: "snapshot", servers: [
    { name: "wg", backupAutoEnabled: false, clients: [{ ip: "10.8.0.2", name: "user", status: "disabled" }] },
  ] }) });
  assert.equal(context.state.clients[0].status, "disabled");
  assert.doesNotMatch(elements.get("backupNodeList").innerHTML, /backup-auto-indicator/);
  second.onmessage({ data: JSON.stringify({ type: "snapshot", servers: [
    { name: "wg", backupAutoEnabled: true, error: "offline", clients: [] },
  ] }) });
  assert.doesNotMatch(elements.get("backupNodeList").innerHTML, /backup-auto-indicator/);
});
