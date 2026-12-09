"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const MAX_ARCHIVE = 600 * 1024;
const MAX_JSON = 8 * 1024 * 1024;

function validateNodes(value) {
  if (!value || value.format !== "wg-captive-portal-nodes" || value.version !== 1 || !Array.isArray(value.nodes))
    throw new Error("File backup portal không hợp lệ.");
  const names = new Set();
  for (const node of value.nodes) {
    if (!node || typeof node.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(node.name) ||
        names.has(node.name) || typeof node.baseUrl !== "string" || typeof node.token !== "string" || node.token.length > 65536)
      throw new Error("Danh sách server trong backup không hợp lệ.");
    let url;
    try { url = new URL(node.baseUrl); } catch { throw new Error("URL server trong backup không hợp lệ."); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("URL server trong backup không hợp lệ.");
    names.add(node.name);
  }
  return value.nodes;
}

function createPortalBackup({ directory, readNodes, writeNodes, getTelegram, send, onChange = () => {}, now = () => new Date() }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  let working = false;
  const notify = () => { try { onChange(); } catch {} };
  const dayKey = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  function files() {
    return fs.readdirSync(directory).filter(name => /^portal-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(name)).sort().reverse();
  }
  function status(name) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(directory, name + ".status"), "utf8"));
      const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(directory, name))).digest("hex");
      return record.hash === digest ? record : {};
    }
    catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  }
  function atomicWrite(target, content) {
    const temp = path.join(directory, ".tmp-" + crypto.randomBytes(16).toString("hex"));
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, target);
      if (process.platform !== "win32") {
        const fd = fs.openSync(directory, "r");
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
    } finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  }
  function list() {
    return files().map(name => {
      const record = status(name);
      return { name, day: name.slice(7, 17), size: fs.statSync(path.join(directory, name)).size,
        sentAt: record.sentAt || null, attempts: record.attempts || 0, nextAttempt: record.nextAttempt || null };
    });
  }
  function create() {
    const date = now();
    const nodes = readNodes();
    const json = Buffer.from(JSON.stringify({ format: "wg-captive-portal-nodes", version: 1, createdAt: date.toISOString(), nodes }));
    validateNodes(JSON.parse(json.toString()));
    if (json.length > MAX_JSON) throw new Error("Danh sách server quá lớn để sao lưu.");
    const archive = zlib.gzipSync(json);
    if (archive.length > MAX_ARCHIVE) throw new Error("File backup portal quá lớn.");
    const name = "portal-" + dayKey(date) + ".json.gz";
    atomicWrite(path.join(directory, name), archive);
    atomicWrite(path.join(directory, name + ".status"), Buffer.from(JSON.stringify({
      hash: crypto.createHash("sha256").update(archive).digest("hex"),
    })));
    for (const old of files().slice(7)) {
      fs.unlinkSync(path.join(directory, old));
      try { fs.unlinkSync(path.join(directory, old + ".status")); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    notify();
    return name;
  }
  function decodeArchive(archive) {
    if (!Buffer.isBuffer(archive) || !archive.length || archive.length > MAX_ARCHIVE) throw new Error("File backup portal quá lớn hoặc rỗng.");
    let value;
    try { value = JSON.parse(zlib.gunzipSync(archive, { maxOutputLength: MAX_JSON }).toString("utf8")); }
    catch { throw new Error("Không đọc được file backup portal."); }
    return validateNodes(value);
  }
  function restore({ name, archive }) {
    let bytes;
    if (typeof name === "string" && /^portal-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(name)) {
      bytes = fs.readFileSync(path.join(directory, name));
    } else if (typeof archive === "string" && archive.length <= Math.ceil(MAX_ARCHIVE / 3) * 4 &&
               /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(archive)) {
      bytes = Buffer.from(archive, "base64");
    } else throw new Error("Chọn file backup portal hợp lệ.");
    const nodes = decodeArchive(bytes);
    writeNodes(nodes);
    notify();
    return nodes.length;
  }
  function open(name) {
    if (typeof name !== "string" || !/^portal-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(name))
      throw new Error("Tên file backup không hợp lệ.");
    const fd = fs.openSync(path.join(directory, name), "r");
    try { return { fd, size: fs.fstatSync(fd).size, filename: name }; }
    catch (error) { fs.closeSync(fd); throw error; }
  }
  async function tick() {
    if (working) return;
    working = true;
    try {
      const date = now();
      const today = "portal-" + dayKey(date) + ".json.gz";
      if (date.getHours() >= 2 && !files().includes(today)) create();
      const config = getTelegram();
      if (!config.botToken || !config.chatId) return;
      for (const name of files().reverse()) {
        const current = status(name);
        if (current.sentAt || (current.nextAttempt || 0) > date.getTime()) continue;
        const file = path.join(directory, name);
        const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        try {
          await send(file, { node: "Portal", filename: name, createdAt: date.toISOString() }, config);
          if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== digest) continue;
          atomicWrite(file + ".status", Buffer.from(JSON.stringify({ hash: digest, sentAt: now().toISOString(), attempts: current.attempts || 0 })));
        } catch {
          if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== digest) continue;
          const attempts = (current.attempts || 0) + 1;
          atomicWrite(file + ".status", Buffer.from(JSON.stringify({ hash: digest, attempts, nextAttempt: now().getTime() + Math.min(900000, 30000 * 2 ** Math.min(attempts - 1, 5)) })));
        }
        notify();
        break;
      }
    } finally { working = false; }
  }
  return { create, list, restore, tick, open };
}
module.exports = { createPortalBackup, validateNodes };
