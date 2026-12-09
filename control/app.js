"use strict";
let servers = [];
const nodeData = new Map();
let socket;
let reconnectDelay = 1000;
let commandSequence = 0;
const pendingCommands = new Map();
let serverDrag = null;
let backupConfigured = false;
let latestBackups = new Map();

function keyForNode(name) {
  return encodeURIComponent(name);
}
function combinedClients() {
  return servers.flatMap(server => (nodeData.get(server.name)?.clients || []).map(client => ({
    ...client, address: client.ip, ip: keyForNode(server.name) + ":" + client.ip,
    serverId: server.name, serverName: server.name,
  })));
}
function clientPath(key, suffix = "") {
  const split = key.indexOf(":");
  if (split < 1) throw new Error("Không xác định được server của user");
  return "/admin/api/control/nodes/" + key.slice(0, split) + "/clients/" + encodeURIComponent(key.slice(split + 1)) + suffix;
}
const API_ENDPOINTS = {
  clientSync: "/admin/api/control/bulk/clients/sync",
  expiryCheck: "/admin/api/control/bulk/expiry/check",
  clientStatus: key => clientPath(key, "/status"),
  clientExpiry: key => clientPath(key, "/expiry"),
  clientDelete: key => clientPath(key),
};
function applySnapshot(snapshot) {
  servers = snapshot.servers;
  nodeData.clear();
  for (const server of servers) nodeData.set(server.name, server);
  state.clients = combinedClients();
  renderClients();
  if (!serverDrag) renderServers();
  renderBackupNodes();
  const errors = servers.filter(server => server.error);
  $("connectionError").textContent = errors.length ? "Không cập nhật được: " + errors.map(server => server.name).join(", ") : "";
  const loading = servers.filter(server => server.loading).length;
  $("snapshotStatus").textContent = loading ? "Đang tải dữ liệu của " + loading + " server." : "";
}
function connectStream() {
  socket = new WebSocket("wss://" + location.host + "/admin/control/stream");
  socket.onopen = () => {
    reconnectDelay = 1000;
    $("connectionError").textContent = "";
    if (!document.body.classList.contains("captive-app")) socket.send(JSON.stringify({ type: "getBackupStats" }));
  };
  socket.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "snapshot" && Array.isArray(message.servers)) {
      applySnapshot(message);
    } else if (message.type === "backupState") {
      renderBackupState(message);
    } else if (message.type === "result") {
      const pending = pendingCommands.get(message.id);
      if (!pending) return;
      pendingCommands.delete(message.id);
      if (message.status >= 200 && message.status < 300 && message.data?.ok !== false) pending.resolve(message.data);
      else pending.reject(new Error(message.data?.error || "Yêu cầu thất bại"));
    }
  };
  socket.onclose = event => {
    if (event?.code === 4001) { location.reload(); return; }
    $("connectionError").textContent = "Mất kết nối portal. Đang kết nối lại…";
    for (const pending of pendingCommands.values()) pending.reject(new Error("Mất kết nối khi gửi lệnh. Kiểm tra trạng thái trước khi thử lại."));
    pendingCommands.clear();
    setTimeout(connectStream, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  };
}
function request(url, options = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Chưa kết nối portal"));
  const id = String(++commandSequence);
  return new Promise((resolve, reject) => {
    pendingCommands.set(id, { resolve, reject });
    try {
      socket.send(JSON.stringify({ id, path: url, method: options.method || "POST", body: options.body ? JSON.parse(options.body) : {} }));
    } catch (error) {
      pendingCommands.delete(id);
      reject(error);
    }
  });
}
function renderServers() {
  const list = $("serverList");
  list.innerHTML = servers.length ? servers.map(server => {
    const status = server.refreshing ? "Đang tải lại…" : server.loading ? "Đang tải" : server.error ? server.error : (server.clients.length + " user · Đã kết nối");
    return '<article class="server-card" data-server-id="' + escapeHtml(server.name) + '">' +
      '<button type="button" class="server-drag-handle" data-reorder-server="' + escapeHtml(server.name) + '" aria-label="Kéo để sắp xếp ' + escapeHtml(server.name) + '">⠿</button>' +
      '<h3>' + escapeHtml(server.name) + '</h3><p>' + escapeHtml(server.baseUrl) + '</p><p class="' + (server.error ? "offline" : "online") + '">' + escapeHtml(status) + '</p>' +
      '<div class="ops"><button class="ghost compact server-refresh" type="button" data-refresh-server="' + escapeHtml(server.name) + '" aria-label="Tải lại server ' + escapeHtml(server.name) + '" title="Tải lại server này"' + (server.refreshing ? ' disabled' : '') + '>↻</button>' +
      '<button class="ghost compact" type="button" data-edit-server="' + escapeHtml(server.name) + '">Sửa</button>' +
      '<button class="ghost danger compact" type="button" data-remove-server="' + escapeHtml(server.name) + '">Gỡ server</button></div></article>';
  }).join("") : '<div class="empty">Chưa có server.</div>';
  $("serverNote").textContent = servers.filter(server => !server.error && !server.loading).length + "/" + servers.length + " server kết nối";
}
document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll("[data-view]").forEach(item => item.classList.toggle("active", item === button));
  $("clientsTab").classList.toggle("hidden", button.dataset.view !== "captive");
  $("serversTab").classList.toggle("hidden", button.dataset.view !== "servers");
  $("backupTab").classList.toggle("hidden", button.dataset.view !== "backup");
  if (button.dataset.view === "backup" && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "getBackupStats" }));
  closeDatePicker();
}));
function showServerForm(name) {
  const form = $("serverForm");
  form.reset();
  $("serverFormError").textContent = "";
  const server = servers.find(item => item.name === name);
  form.elements.name.value = server?.name || "";
  form.elements.name.readOnly = Boolean(server);
  form.elements.baseUrl.value = server?.baseUrl || "";
  form.elements.token.required = !server;
  form.dataset.edit = server ? "1" : "";
  $("serverDialogTitle").textContent = server ? "Sửa server" : "Thêm server";
  $("serverDialog").showModal();
}
$("addServer").onclick = () => showServerForm();
$("cancelServer").onclick = () => $("serverDialog").close();
$("serverForm").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request("/admin/api/control/servers", { method: "POST", body: JSON.stringify({
      name: form.elements.name.value, baseUrl: form.elements.baseUrl.value,
      token: form.elements.token.value, edit: form.dataset.edit === "1",
    }) });
    $("serverDialog").close();
    toast("Đã lưu server");
  } catch (error) { $("serverFormError").textContent = error.message; }
  finally { button.disabled = false; }
};
$("serverList").onclick = async event => {
  const refresh = event.target.closest("[data-refresh-server]");
  if (refresh) {
    refresh.disabled = true;
    try {
      await request("/admin/api/control/servers/" + encodeURIComponent(refresh.dataset.refreshServer) + "/refresh", { method: "POST", body: "{}" });
      toast("Đang tải lại server");
    } catch (error) { refresh.disabled = false; toast(error.message); }
    return;
  }
  const edit = event.target.closest("[data-edit-server]");
  if (edit) return showServerForm(edit.dataset.editServer);
  const remove = event.target.closest("[data-remove-server]");
  if (!remove || !confirm("Gỡ server " + remove.dataset.removeServer + " khỏi portal?")) return;
  try {
    await request("/admin/api/control/servers/" + encodeURIComponent(remove.dataset.removeServer), { method: "DELETE" });
    toast("Đã gỡ server");
  } catch (error) { toast(error.message); }
};
async function saveServerOrder(names, expected) {
  if (JSON.stringify(names) === JSON.stringify(expected)) return;
  try {
    await request("/admin/api/control/servers/order", { method: "POST", body: JSON.stringify({ names, expected }) });
    toast("Đã lưu thứ tự server");
  } catch (error) {
    renderServers();
    toast(error.message);
  }
}
const serverList = $("serverList");
let dragFrame = 0;
function moveDraggedServer() {
  if (!serverDrag) return;
  const { card, ghost, x, y, startX, startY } = serverDrag;
  ghost.style.transform = "translate(" + (x - startX) + "px," + (y - startY) + "px)";
  const others = [...serverList.querySelectorAll(".server-card")].filter(row => row !== card);
  const before = others.find(row => { const rect = row.getBoundingClientRect(); return y < rect.top + rect.height / 2; });
  if (card.nextElementSibling === (before || null)) return;
  if (before) serverList.insertBefore(card, before); else serverList.appendChild(card);
}
function scrollServerDrag() {
  if (!serverDrag) return;
  const y = serverDrag.y;
  if (y < 64 || y > window.innerHeight - 64) {
    window.scrollBy(0, y < 64 ? -10 : 10);
    moveDraggedServer();
  }
  dragFrame = requestAnimationFrame(scrollServerDrag);
}
serverList.addEventListener("pointerdown", event => {
  const handle = event.target.closest("[data-reorder-server]");
  if (!handle || servers.length < 2 || event.button !== 0 || socket?.readyState !== WebSocket.OPEN) return;
  event.preventDefault();
  serverList.setPointerCapture(event.pointerId);
  const card = handle.closest(".server-card"), rect = card.getBoundingClientRect(), ghost = card.cloneNode(true);
  ghost.classList.add("server-drag-ghost");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  Object.assign(ghost.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px" });
  document.body.appendChild(ghost);
  document.body.classList.add("server-drag-active");
  card.classList.add("server-dragging");
  serverDrag = { card, ghost, pointer: event.pointerId, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, expected: servers.map(server => server.name) };
  dragFrame = requestAnimationFrame(scrollServerDrag);
});
serverList.addEventListener("pointermove", event => {
  if (!serverDrag || event.pointerId !== serverDrag.pointer) return;
  event.preventDefault();
  serverDrag.x = event.clientX;
  serverDrag.y = event.clientY;
  moveDraggedServer();
});
function endServerDrag(event, cancelled = false) {
  if (!serverDrag || event.pointerId !== serverDrag.pointer) return;
  const drag = serverDrag;
  serverDrag = null;
  cancelAnimationFrame(dragFrame);
  const names = [...serverList.querySelectorAll(".server-card")].map(row => row.dataset.serverId);
  drag.ghost.remove();
  document.body.classList.remove("server-drag-active");
  if (serverList.hasPointerCapture(drag.pointer)) serverList.releasePointerCapture(drag.pointer);
  renderServers();
  if (!cancelled) saveServerOrder(names, drag.expected);
}
serverList.addEventListener("pointerup", event => endServerDrag(event));
serverList.addEventListener("pointercancel", event => endServerDrag(event, true));
serverList.addEventListener("lostpointercapture", event => endServerDrag(event, true));
serverList.addEventListener("keydown", event => {
  const handle = event.target.closest("[data-reorder-server]");
  if (!handle || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  const expected = servers.map(server => server.name), names = [...expected];
  const index = names.indexOf(handle.dataset.reorderServer);
  const next = index + (event.key === "ArrowUp" ? -1 : 1);
  if (next < 0 || next >= names.length) return;
  event.preventDefault();
  [names[index], names[next]] = [names[next], names[index]];
  saveServerOrder(names, expected);
});
function renderBackupNodes() {
  $("backupNodeList").innerHTML = servers.length ? servers.map(server => {
    const latest = latestBackups.get(server.name);
    const autoBackup = server.backupAutoEnabled === true && !server.error && !server.loading;
    const download = latest ? '<a class="ghost compact backup-download" href="/admin/api/backup/latest/' +
      encodeURIComponent(server.name) + '" download>Tải về</a>' : "";
    return '<div class="backup-node"><div><strong>' + escapeHtml(server.name) + '</strong><div>' +
      (latest ? 'Bản mới nhất: ' + escapeHtml(new Date(latest.createdAt).toLocaleString("vi-VN")) : 'Chưa có backup trên portal') +
      '</div></div><div class="backup-node-actions">' + download +
    '<button type="button" class="ghost compact" data-backup-settings="' + escapeHtml(server.name) + '"' +
      (autoBackup ? ' aria-label="Cấu hình, backup tự động đang bật" title="Backup tự động đang bật"' : "") +
      '>Cấu hình' + (autoBackup ? ' <span class="backup-auto-indicator" aria-hidden="true">✓</span>' : "") + '</button>' +
    '<button type="button" class="primary compact" data-backup-run="' + escapeHtml(server.name) + '">Backup ngay</button></div></div>';
  }).join("") : '<div class="empty">Chưa có server.</div>';
}
function renderBackupState(value) {
  latestBackups = new Map((value.latest || []).map(backup => [backup.node, backup]));
  renderBackupNodes();
  backupConfigured = Boolean(value.configured);
  $("backupTelegramStatus").textContent = backupConfigured ? "Đã cấu hình Telegram." : "Chưa cấu hình Telegram cho portal.";
  $("backupQueue").textContent = "Backup: " + value.pending + " đang chờ · " + value.sent + " đã gửi trong 30 ngày";
  $("backupSummary").textContent = value.pending + " đang chờ · " + value.sent + " đã gửi · " + (value.bytes / 1048576).toFixed(2) + " MiB trong hàng đợi" +
    (value.totalJobs > 200 ? " · Hiển thị 200 bản gần nhất" : "");
  const form = $("backupTelegramForm");
  if (document.activeElement !== form.elements.chatId) form.elements.chatId.value = value.chatId || "";
  form.elements.botToken.required = !backupConfigured;
  const date = time => time ? new Date(time).toLocaleString("vi-VN") : "—";
  const jobs = Array.isArray(value.jobs) ? value.jobs : [];
  $("backupHistory").innerHTML = jobs.length ? '<table><thead><tr><th>Server</th><th>File</th><th>Trạng thái</th><th>Thời gian</th></tr></thead><tbody>' +
    jobs.map(job => '<tr><td>' + escapeHtml(job.node) + '</td><td>' + escapeHtml(job.filename) + '</td><td>' +
      escapeHtml(job.sentAt ? "Đã gửi" : job.attempts ? "Gửi lỗi · chờ thử lại (" + job.attempts + ")" : "Đang chờ gửi") +
      '</td><td>' + escapeHtml(date(job.sentAt || job.createdAt)) + (job.nextAttempt && !job.sentAt ? '<br>Thử lại: ' + escapeHtml(date(job.nextAttempt)) : "") +
      '</td></tr>').join("") + "</tbody></table>" : '<div class="empty">Chưa có backup trong hàng đợi hoặc lịch sử.</div>';
  const portalBackups = Array.isArray(value.portalBackups) ? value.portalBackups : [];
  $("portalBackupList").innerHTML = portalBackups.length ? '<table><thead><tr><th>Ngày</th><th>Telegram</th><th>Thao tác</th></tr></thead><tbody>' +
    portalBackups.map(item => '<tr><td>' + escapeHtml(item.day) + '</td><td>' +
      escapeHtml(item.sentAt ? "Đã gửi" : item.attempts ? "Gửi lỗi · chờ thử lại" : "Chờ gửi") +
      '</td><td><a class="ghost compact backup-download" href="/admin/api/backup/portal/' + encodeURIComponent(item.name) + '" download>Tải về</a> ' +
      '<button type="button" class="ghost danger compact" data-portal-restore="' + escapeHtml(item.name) + '">Khôi phục</button></td></tr>').join("") +
    "</tbody></table>" : '<div class="empty">Chưa có bản backup portal.</div>';
}
$("portalBackupNow").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  $("portalBackupError").textContent = "";
  try {
    await request("/admin/api/control/backup/portal/create", { method: "POST", body: "{}" });
    toast("Đã tạo backup portal");
  } catch (error) { $("portalBackupError").textContent = error.message; }
  finally { button.disabled = false; }
};
async function restorePortal(input) {
  if (!confirm("Khôi phục sẽ thay toàn bộ danh sách server và token trên portal. Tiếp tục?")) return;
  $("portalBackupError").textContent = "";
  try {
    const result = await request("/admin/api/control/backup/portal/restore", {
      method: "POST", body: JSON.stringify({ ...input, confirmation: "RESTORE" }),
    });
    toast("Đã khôi phục " + result.count + " server");
  } catch (error) { $("portalBackupError").textContent = error.message; }
}
$("portalBackupList").onclick = event => {
  const button = event.target.closest("[data-portal-restore]");
  if (button) restorePortal({ name: button.dataset.portalRestore });
};
$("portalBackupUpload").onchange = async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  try {
    if (file.size > 600 * 1024) throw new Error("File backup portal vượt quá 600 KiB.");
    const encoded = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Không đọc được file."));
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.readAsDataURL(file);
    });
    await restorePortal({ archive: encoded });
  } catch (error) { $("portalBackupError").textContent = error.message; }
  finally { input.value = ""; }
};
$("refreshBackup").onclick = () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "getBackupStats" }));
  else toast("Chưa kết nối portal");
};
$("backupTelegramForm").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  $("backupTelegramError").textContent = "";
  try {
    await request("/admin/api/control/backup/config", { method: "POST", body: JSON.stringify({
      botToken: form.elements.botToken.value, chatId: form.elements.chatId.value,
    }) });
    form.elements.botToken.value = "";
    toast("Đã lưu cấu hình Telegram");
  } catch (error) { $("backupTelegramError").textContent = error.message; }
  finally { button.disabled = false; }
};
$("backupNodeList").onclick = async event => {
  const settings = event.target.closest("[data-backup-settings]");
  const run = event.target.closest("[data-backup-run]");
  const button = settings || run;
  if (!button) return;
  const name = settings ? settings.dataset.backupSettings : run.dataset.backupRun;
  button.disabled = true;
  try {
    if (settings) {
      const result = await request("/admin/api/control/backup/nodes/" + encodeURIComponent(name) + "/settings", {
        method: "POST", body: JSON.stringify({ action: "read" }),
      });
      const form = $("backupNodeForm"), config = result.settings;
      form.dataset.server = name;
      form.elements.delivery.value = config.delivery;
      form.elements.enabled.checked = config.enabled;
      form.elements.autoEnabled.checked = config.autoEnabled;
      form.elements.times.value = config.times;
      $("backupNodeTitle").textContent = "Backup · " + name;
      $("backupPortalInfo").textContent = config.portalUrl ? "Portal URL trên node: " + config.portalUrl : "Node chưa cấu hình Portal URL.";
      $("backupNodeError").textContent = "";
      $("backupNodeDialog").showModal();
    } else {
      const result = await request("/admin/api/control/backup/nodes/" + encodeURIComponent(name) + "/run", { method: "POST", body: "{}" });
      const delivery = result.delivery;
      toast(delivery.ok ? (delivery.state === "sent" ? "Backup đã gửi" : "Backup đã được tiếp nhận") :
        delivery.skipped ? "Đã lưu backup trên node, chưa bật gửi" : "Đã lưu backup trên node, gửi thất bại");
    }
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};
$("cancelBackupNode").onclick = () => $("backupNodeDialog").close();
$("backupNodeForm").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  $("backupNodeError").textContent = "";
  try {
    await request("/admin/api/control/backup/nodes/" + encodeURIComponent(form.dataset.server) + "/settings", {
      method: "POST", body: JSON.stringify({ action: "save", delivery: form.elements.delivery.value,
        enabled: form.elements.enabled.checked, autoEnabled: form.elements.autoEnabled.checked, times: form.elements.times.value }),
    });
    $("backupNodeDialog").close();
    toast("Đã lưu cấu hình backup");
  } catch (error) { $("backupNodeError").textContent = error.message; }
  finally { button.disabled = false; }
};
async function api(url, options) {
  const result = await request(url, options);
  if (Array.isArray(result.clients)) {
    const match = url.match(/^\/admin\/api\/control\/nodes\/([^/]+)\//);
    if (match) {
      const name = decodeURIComponent(match[1]);
      const previous = nodeData.get(name);
      if (previous) nodeData.set(name, { ...previous, clients: result.clients });
    }
  }
  result.clients = combinedClients();
  if (result.failures?.length) throw new Error("Một số server thất bại: " + result.failures.join(", "));
  return result;
}
$("refreshSnapshot").onclick = () => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "getSnapshot" }));
  } else {
    toast("Đang kết nối portal");
  }
};
connectStream();
