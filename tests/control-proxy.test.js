"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { once } = require("node:events");
const WebSocket = require("ws");

test("portal control proxies authenticated node operations and rejects untrusted requests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-control-"));
  let nodeRequests = 0;
  let otherNodeRequests = 0;
  let userStatus = "active";
  let changes = 0;
  const node = http.createServer((req, res) => {
    nodeRequests++;
    assert.equal(req.headers.authorization, "Bearer node-secret");
    if (req.method === "POST" && req.url.endsWith("/status")) userStatus = ++changes === 1 ? "active" : "disabled";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "POST") return res.end(JSON.stringify({ ok: true }));
    res.end(JSON.stringify({ clients: [{ ip: "10.8.0.2", status: userStatus }], config: { API_TOKEN: "node-secret" } }));
  });
  node.listen(0, "127.0.0.1");
  await once(node, "listening");
  const otherNode = http.createServer((req, res) => {
    otherNodeRequests++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ clients: [{ ip: "10.8.0.3" }] }));
  });
  otherNode.listen(0, "127.0.0.1");
  await once(otherNode, "listening");
  const store = path.join(dir, "nodes.json");
  fs.writeFileSync(store, JSON.stringify({ nodes: [
    { name: "node1", baseUrl: `http://127.0.0.1:${node.address().port}`, token: "node-secret" },
    { name: "node2", baseUrl: `http://127.0.0.1:${otherNode.address().port}`, token: "other-secret" },
  ] }));
  Object.assign(process.env, { HOST: "127.0.0.1", PORT: "0", NODE_STORE: store, SESSION_SECRET: "test-secret", ADMIN_PASSWORD: "test-password" });
  const portal = require("../server");
  await once(portal, "listening");
  const session = "admin." + (Math.floor(Date.now() / 1000) + 3600);
  const cookie = "portal_admin=" + session + "." + crypto.createHmac("sha256", "test-secret").update(session).digest("hex");
  const target = `http://127.0.0.1:${portal.address().port}/admin/api/control/nodes/node1/state`;
  const headers = { cookie, "x-forwarded-proto": "https" };
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/state`);
    assert.equal(unauthorized.status, 401);
    const page = await fetch(`http://127.0.0.1:${portal.address().port}/admin/control`, { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /clientSearch/);
    const admin = await fetch(`http://127.0.0.1:${portal.address().port}/admin`, { headers });
    const adminHtml = await admin.text();
    assert.match(adminHtml, /data-view="servers"/);
    assert.match(adminHtml, /href="\/favicon\.ico"/);
    const appLogin = await fetch(`http://127.0.0.1:${portal.address().port}/admin/app`);
    assert.match(await appLogin.text(), /name="app" value="1"/);
    const login = await fetch(`http://127.0.0.1:${portal.address().port}/admin/login`, {
      method: "POST", redirect: "manual", body: new URLSearchParams({ app: "1", password: "test-password" }),
    });
    assert.equal(login.headers.get("location"), "/admin/app");
    assert.match(login.headers.get("set-cookie"), /Max-Age=604800/);
    const expiredSession = "admin." + (Math.floor(Date.now() / 1000) - 1);
    const expiredCookie = "portal_admin=" + expiredSession + "." + crypto.createHmac("sha256", "test-secret").update(expiredSession).digest("hex");
    const expired = await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/state`, { headers: { cookie: expiredCookie } });
    assert.equal(expired.status, 401);
    const legacy = "portal_admin=admin." + crypto.createHmac("sha256", "test-secret").update("admin").digest("hex");
    assert.equal((await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/state`, { headers: { cookie: legacy } })).status, 401);
    const appPage = await fetch(`http://127.0.0.1:${portal.address().port}/admin/app`, { headers });
    assert.match(await appPage.text(), /<body class="captive-app">/);
    const css = await fetch(`http://127.0.0.1:${portal.address().port}/admin/control/style.css`, { headers });
    assert.match(await css.text(), /body\.captive-app \.sidebar/);
    const unknownAdmin = await fetch(`http://127.0.0.1:${portal.address().port}/admin/unknown-page`, { headers });
    assert.equal(unknownAdmin.status, 404);
    const script = await fetch(`http://127.0.0.1:${portal.address().port}/admin/control/app.js`, { headers });
    assert.equal(script.status, 200);
    assert.match(await script.text(), /\/admin\/control\/stream/);
    const blocked = await fetch(target, { headers: { cookie } });
    assert.equal(blocked.status, 403);
    const badOrigin = await fetch(target, { headers: { ...headers, origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);
    const result = await fetch(target, { headers });
    assert.equal(result.status, 200);
    const json = await result.json();
    assert.equal(json.clients[0].ip, "10.8.0.2");
    assert.equal(json.config.API_TOKEN, "••••••");
    assert.doesNotMatch(JSON.stringify(json), /node-secret/);
    let aggregate;
    let snapshot;
    for (let attempt = 0; attempt < 50; attempt++) {
      aggregate = await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/state`, { headers });
      snapshot = await aggregate.json();
      if (snapshot.servers.every(server => !server.loading)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(aggregate.status, 200);
    assert.equal(snapshot.servers[0].name, "node1");
    assert.equal(snapshot.servers[0].clients[0].ip, "10.8.0.2");
    assert.doesNotMatch(JSON.stringify(snapshot), /node-secret/);
    const callsBeforeRead = nodeRequests;
    const cached = await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/state`, { headers });
    assert.equal(cached.status, 200);
    assert.equal(nodeRequests, callsBeforeRead, "reading cached state must not contact nodes");
    const otherBeforeMutation = otherNodeRequests;
    const mutate = await fetch(`http://127.0.0.1:${portal.address().port}/admin/api/control/nodes/node1/clients/10.8.0.2/status`, {
      method: "POST",
      headers: { ...headers, origin: `https://127.0.0.1:${portal.address().port}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "active" }),
    });
    assert.equal(mutate.status, 200, await mutate.text());
    for (let attempt = 0; attempt < 50 && nodeRequests < callsBeforeRead + 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(nodeRequests, callsBeforeRead + 2, "mutation and refresh should reach the target node");
    assert.equal(otherNodeRequests, otherBeforeMutation, "mutation must not refresh unrelated nodes");
    const wsUrl = `ws://127.0.0.1:${portal.address().port}/admin/control/stream`;
    const badSocket = new WebSocket(wsUrl, { headers: { ...headers, origin: "https://evil.example" } });
    const [failure] = await once(badSocket, "unexpected-response");
    failure.destroy();
    const stream = new WebSocket(wsUrl, { headers: { ...headers, origin: `https://127.0.0.1:${portal.address().port}` } });
    const secondStream = new WebSocket(wsUrl, { headers: { ...headers, origin: `https://127.0.0.1:${portal.address().port}` } });
    const messages = [];
    const otherMessages = [];
    stream.on("message", data => messages.push(JSON.parse(data.toString())));
    secondStream.on("message", data => otherMessages.push(JSON.parse(data.toString())));
    await once(stream, "open");
    if (secondStream.readyState !== WebSocket.OPEN) await once(secondStream, "open");
    stream.send(JSON.stringify({ id: "test-1", method: "POST", path: "/admin/api/control/nodes/node1/clients/10.8.0.2/status", body: { status: "disabled" } }));
    for (let attempt = 0; attempt < 100; attempt++) {
      if (messages.some(message => message.type === "result" && message.id === "test-1") &&
          otherMessages.some(message => message.type === "snapshot" && message.servers[0].clients[0]?.status === "disabled")) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(messages.find(message => message.id === "test-1")?.status, 200);
    assert.ok(otherMessages.some(message => message.type === "snapshot" && message.servers[0].clients[0]?.status === "disabled"));
    assert.doesNotMatch(JSON.stringify(messages), /node-secret/);
    stream.send(JSON.stringify({ id: "sort-1", method: "POST", path: "/admin/api/control/servers/order",
      body: { expected: ["node1", "node2"], names: ["node2", "node1"] } }));
    for (let attempt = 0; attempt < 100; attempt++) {
      if (messages.some(message => message.id === "sort-1") &&
          otherMessages.some(message => message.type === "snapshot" && message.servers[0].name === "node2")) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(messages.find(message => message.id === "sort-1")?.status, 200);
    assert.ok(otherMessages.some(message => message.type === "snapshot" && message.servers[0].name === "node2"));
    assert.deepEqual(JSON.parse(fs.readFileSync(store, "utf8")).nodes.map(item => item.name), ["node2", "node1"]);
    stream.send(JSON.stringify({ id: "sort-stale", method: "POST", path: "/admin/api/control/servers/order",
      body: { expected: ["node1", "node2"], names: ["node2", "node1"] } }));
    for (let attempt = 0; attempt < 100 && !messages.some(message => message.id === "sort-stale"); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(messages.find(message => message.id === "sort-stale")?.status, 409);
    async function command(id, method, url, body) {
      stream.send(JSON.stringify({ id, method, path: url, body }));
      for (let attempt = 0; attempt < 100 && !messages.some(message => message.id === id); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return messages.find(message => message.id === id);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const targetBeforeRefresh = nodeRequests, otherBeforeRefresh = otherNodeRequests;
    const refresh = await command("refresh-node", "POST", "/admin/api/control/servers/node1/refresh", {});
    assert.equal(refresh?.status, 202);
    for (let attempt = 0; attempt < 100 && nodeRequests === targetBeforeRefresh; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(nodeRequests, targetBeforeRefresh + 1, "refresh must contact the requested node once");
    assert.equal(otherNodeRequests, otherBeforeRefresh, "refresh must not contact other nodes");
    assert.equal((await command("refresh-missing", "POST", "/admin/api/control/servers/absent/refresh", {}))?.status, 404);
    const add = await command("add", "POST", "/admin/api/control/servers",
      { name: "node3", baseUrl: "http://localhost:9", token: "new-secret", edit: false });
    assert.equal(add?.status, 200);
    const edit = await command("edit", "POST", "/admin/api/control/servers",
      { name: "node3", baseUrl: "http://localhost:10", token: "", edit: true });
    assert.equal(edit?.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(store, "utf8")).nodes.find(item => item.name === "node3").token, "new-secret");
    const remove = await command("remove", "DELETE", "/admin/api/control/servers/node3", {});
    assert.equal(remove?.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(store, "utf8")).nodes.map(item => item.name), ["node2", "node1"]);
    stream.close();
    secondStream.close();
  } finally {
    await new Promise((resolve) => portal.close(resolve));
    await new Promise((resolve) => node.close(resolve));
    await new Promise((resolve) => otherNode.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
