"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");

const MAX_FILE = 40 * 1024 * 1024;
const MAX_QUEUE = 512 * 1024 * 1024;
const MAX_JOBS = 500;
const RETENTION = 30 * 86400000;
function failure(status, message) { return Object.assign(new Error(message), { status }); }
function matches(a, b) {
  const hash = (value) => crypto.createHash("sha256").update(String(value)).digest();
  return Boolean(a && b) && crypto.timingSafeEqual(hash(a), hash(b));
}

function sendTelegram(file, job, config) {
  return new Promise((resolve, reject) => {
    const boundary = crypto.randomBytes(24).toString("hex");
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${config.chatId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nBackup: ${job.node}\n${job.createdAt}\r\n--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${job.filename}"\r\nContent-Type: application/gzip\r\n\r\n`),
      fs.readFileSync(file), Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const req = https.request({
      hostname: "api.telegram.org", path: `/bot${config.botToken}/sendDocument`, method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
    }, (res) => {
      let result = "";
      res.on("data", (chunk) => {
        result += chunk;
        if (result.length > 65536) req.destroy(new Error("Telegram response too large"));
      });
      res.on("error", () => reject(new Error("Telegram response interrupted")));
      res.on("end", () => {
        try {
          if (res.statusCode !== 200 || JSON.parse(result).ok !== true) throw new Error();
          resolve();
        } catch { reject(new Error("Telegram delivery rejected")); }
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error("Telegram delivery timeout")), 120000);
    req.on("error", () => reject(new Error("Telegram delivery failed")));
    req.on("close", () => clearTimeout(deadline));
    req.end(body);
  });
}

function createBackupRelay({ directory, getNodes, getTelegram, send = sendTelegram, now = Date.now, onChange = () => {} }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const receiving = new Set();
  let working = false;
  const jobNames = () => fs.readdirSync(directory).filter((name) => /^[a-f0-9]{16}-[a-f0-9]{64}$/.test(name));
  const readJob = (name) => JSON.parse(fs.readFileSync(path.join(directory, name, "job.json"), "utf8"));
  function availableJobs() {
    return jobNames().map(id => ({ id, job: readJob(id) }));
  }
  function newestFile(node) {
    return availableJobs().filter(entry => entry.job.node === node &&
      fs.existsSync(path.join(directory, entry.id, "backup.tar.gz")))
      .sort((a, b) => (Date.parse(b.job.backupTime || b.job.createdAt) || 0) -
        (Date.parse(a.job.backupTime || a.job.createdAt) || 0) ||
        (b.job.sequence || 0) - (a.job.sequence || 0))[0] || null;
  }
  function backupTimestamp(filename, fallback) {
    const match = filename.match(/-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.tar\.gz$/);
    if (!match) return fallback;
    const value = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? value : fallback;
  }
  function cleanSentFiles(node) {
    const latest = newestFile(node);
    if (!latest) return;
    for (const entry of availableJobs()) {
      if (entry.job.node !== node || !entry.job.sentAt || entry.id === latest.id) continue;
      try { fs.rmSync(path.join(directory, entry.id, "backup.tar.gz"), { force: true }); }
      catch (error) { console.error("Could not remove superseded backup", error.code || "error"); }
    }
  }
  function writeJob(folder, job) {
    const tmp = path.join(folder, "job.new");
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(job));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(folder, "job.json"));
  }
  function syncDirectory(folder) {
    if (process.platform === "win32") return;
    const fd = fs.openSync(folder, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  // Staging directories are never acknowledged and can be discarded after a crash.
  for (const name of fs.readdirSync(directory)) {
    if (/^upload-[a-f0-9]{32}$/.test(name)) fs.rmSync(path.join(directory, name), { recursive: true, force: true });
  }
  for (const node of new Set(availableJobs().map(entry => entry.job.node))) cleanSentFiles(node);
  function stats() {
    const entries = availableJobs();
    const jobs = entries.map(entry => entry.job);
    const storedBytes = entries.reduce((sum, entry) =>
      sum + (fs.existsSync(path.join(directory, entry.id, "backup.tar.gz")) ? entry.job.size || 0 : 0), 0);
    return { pending: jobs.filter((j) => !j.sentAt).length, sent: jobs.filter((j) => j.sentAt && now() - j.sentAt <= RETENTION).length,
      bytes: jobs.filter((j) => !j.sentAt).reduce((sum, j) => sum + j.size, 0), storedBytes };
  }
  function list() {
    return jobNames().map(name => {
      const job = readJob(name);
      return { id: name, node: job.node, filename: job.filename, size: job.size,
        createdAt: job.createdAt, sentAt: job.sentAt || null, attempts: job.attempts || 0,
        nextAttempt: job.nextAttempt || null };
    }).filter(job => !job.sentAt || now() - job.sentAt <= RETENTION)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  function latest() {
    const nodes = new Set(availableJobs().map(entry => entry.job.node));
    return [...nodes].map(node => {
      const entry = newestFile(node);
      if (!entry) return null;
      return { node, id: entry.id, filename: entry.job.filename, size: entry.job.size,
        createdAt: entry.job.backupTime || entry.job.createdAt };
    }).filter(Boolean);
  }
  function openLatest(node) {
    const entry = newestFile(node);
    if (!entry) throw failure(404, "Chưa có backup trên portal");
    const fd = fs.openSync(path.join(directory, entry.id, "backup.tar.gz"), "r");
    try { return { fd, filename: entry.job.filename, size: fs.fstatSync(fd).size }; }
    catch (error) { fs.closeSync(fd); throw error; }
  }
  function changed() { try { onChange(); } catch {} }
  async function receive(req) {
    const node = String(req.headers["x-backup-node"] || "");
    const token = String(req.headers.authorization || "").replace(/^Bearer /, "");
    const registered = getNodes()[node];
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(node) || !matches(token, registered?.token)) throw failure(401, "Invalid node credentials");
    const digest = String(req.headers["x-backup-sha256"] || "");
    const filename = String(req.headers["x-backup-filename"] || "");
    if (!/^[a-f0-9]{64}$/.test(digest) || !/^[A-Za-z0-9_.-]{1,180}\.tar\.gz$/.test(filename)) throw failure(400, "Invalid backup headers");
    const length = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length < 2 || length > MAX_FILE) throw failure(413, "Backup limit is 40 MiB; Content-Length required");
    const identity = crypto.createHash("sha256").update(filename).update("\0").update(digest).digest("hex");
    const id = crypto.createHash("sha256").update(node).digest("hex").slice(0, 16) + "-" + identity;
    const target = path.join(directory, id);
    const legacyId = crypto.createHash("sha256").update(node).digest("hex").slice(0, 16) + "-" + digest;
    async function consumeDuplicate() {
      const deadline = setTimeout(() => req.destroy(), 120000);
      let size = 0;
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > length || size > MAX_FILE) throw failure(413, "Backup is too large");
        }
        if (size !== length) throw failure(400, "Backup size mismatch");
      } finally { clearTimeout(deadline); }
    }
    if (!fs.existsSync(target) && fs.existsSync(path.join(directory, legacyId))) {
      const old = readJob(legacyId);
      if (old.node === node && old.filename === filename) {
        await consumeDuplicate();
        return { id: legacyId, state: old.sentAt ? "sent" : "queued", duplicate: true };
      }
    }
    if (fs.existsSync(target)) {
      await consumeDuplicate();
      return { id, state: readJob(id).sentAt ? "sent" : "queued", duplicate: true };
    }
    if (receiving.has(node)) throw failure(429, "Another upload for this node is in progress");
    const usage = stats();
    if (usage.pending + receiving.size >= MAX_JOBS || usage.storedBytes + (receiving.size + 1) * MAX_FILE > MAX_QUEUE) throw failure(507, "Backup storage is full");
    receiving.add(node);
    const stage = path.join(directory, "upload-" + crypto.randomBytes(16).toString("hex"));
    let fd;
    const deadline = setTimeout(() => req.destroy(), 120000);
    try {
      fs.mkdirSync(stage, { mode: 0o700 });
      fd = fs.openSync(path.join(stage, "backup.tar.gz"), "wx", 0o600);
      const hash = crypto.createHash("sha256");
      let size = 0;
      let prefix = Buffer.alloc(0);
      for await (const chunk of req) {
        size += chunk.length;
        if (size > length || size > MAX_FILE) throw failure(413, "Backup is too large");
        if (prefix.length < 2) prefix = Buffer.concat([prefix, chunk]).subarray(0, 2);
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.length) offset += fs.writeSync(fd, chunk, offset, chunk.length - offset);
      }
      if (size !== length || prefix[0] !== 0x1f || prefix[1] !== 0x8b || hash.digest("hex") !== digest) throw failure(400, "Backup checksum, size or gzip header mismatch");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      const createdAt = new Date(now()).toISOString();
      const sequence = availableJobs().reduce((max, entry) => entry.job.node === node ? Math.max(max, entry.job.sequence || 0) : max, 0) + 1;
      writeJob(stage, { node, filename, size, createdAt, backupTime: backupTimestamp(filename, createdAt),
        sequence, attempts: 0, nextAttempt: 0 });
      syncDirectory(stage);
      fs.renameSync(stage, target);
      syncDirectory(directory);
      cleanSentFiles(node);
      changed();
      return { id, state: "queued" };
    } finally {
      clearTimeout(deadline);
      receiving.delete(node);
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  async function tick() {
    if (working) return;
    working = true;
    try {
      const config = getTelegram();
      const latestIds = new Map();
      for (const name of jobNames()) {
        const folder = path.join(directory, name);
        const job = readJob(name);
        if (job.sentAt) {
          if (!latestIds.has(job.node)) latestIds.set(job.node, newestFile(job.node)?.id || null);
          if (now() - job.sentAt > RETENTION && latestIds.get(job.node) !== name) {
            fs.rmSync(folder, { recursive: true, force: true });
            changed();
          }
          continue;
        }
        if (!config.botToken || !config.chatId || job.nextAttempt > now()) continue;
        try {
          await send(path.join(folder, "backup.tar.gz"), job, config);
          job.sentAt = now();
          writeJob(folder, job);
          cleanSentFiles(job.node);
          changed();
        } catch {
          job.attempts++;
          job.nextAttempt = now() + Math.min(900000, 30000 * 2 ** Math.min(job.attempts - 1, 5));
          writeJob(folder, job);
          changed();
        }
        // One transfer per tick keeps the portal responsive and bounds memory.
        break;
      }
    } finally { working = false; }
  }
  return { receive, tick, stats, list, latest, openLatest };
}
module.exports = { createBackupRelay, sendTelegram };
