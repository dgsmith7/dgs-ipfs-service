function formatBytes(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(2)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

function quotaText(value) {
  return `${formatBytes(value.usedBytes)} used of ${formatBytes(value.capacityBytes)}`;
}

function filesystemText(value) {
  return `${value.usedPercent}% used; ${formatBytes(value.availableBytes)} available of ${formatBytes(value.totalBytes)}`;
}

function updateMeter(id, used, capacity) {
  const meter = document.getElementById(id);
  meter.hidden = capacity <= 0;
  if (!meter.hidden) meter.value = Math.min(1, used / capacity);
}

function uptimeText(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

async function updateNode() {
  const status = document.getElementById("node-status");
  const details = document.getElementById("node-details");
  const refresh = document.getElementById("refresh-node");
  status.textContent = "Checking node activity...";
  status.dataset.state = "checking";
  details.hidden = true;
  refresh.disabled = true;
  try {
    const response = await fetch("/admin/node", { cache: "no-store" });
    if (response.status === 401) {
      status.dataset.state = "unavailable";
      status.textContent = "Your session has expired. Sign in again to view node activity.";
      return;
    }
    if (!response.ok) throw new Error("Node monitoring unavailable");
    const { node, pins } = await response.json();
    const connection = document.getElementById("node-connection");
    connection.textContent = node.peerCount > 0 ?
      "Kubo responding; peers connected" : "Kubo responding; no peers connected";
    connection.dataset.state = node.peerCount > 0 ? "ready" : "checking";
    document.getElementById("node-peers").textContent = String(node.peerCount);
    document.getElementById("node-version").textContent = node.version;
    document.getElementById("node-uptime").textContent = uptimeText(node.startedAt);
    document.getElementById("node-bandwidth").textContent =
      `\u2193 ${formatBytes(node.bandwidth.rateInBytesPerSecond)}/s / \u2191 ${formatBytes(node.bandwidth.rateOutBytesPerSecond)}/s`;
    document.getElementById("node-traffic").textContent =
      `\u2193 ${formatBytes(node.bandwidth.totalInBytes)} in / \u2191 ${formatBytes(node.bandwidth.totalOutBytes)} out`;
    document.getElementById("pin-completed").textContent = String(pins.pinned);
    document.getElementById("pin-pending").textContent = `${pins.pinning} pinning; ${pins.deleting} removing`;
    document.getElementById("pin-failed").textContent = String(pins.failedPending);
    document.getElementById("pin-missing").textContent = String(pins.missingRoots);
    document.getElementById("pin-extra").textContent = String(pins.extraRoots);
    document.getElementById("pin-failed").dataset.state = pins.failedPending ? "unavailable" : "ready";
    document.getElementById("pin-missing").dataset.state = pins.missingRoots ? "unavailable" : "ready";
    details.hidden = false;
    status.dataset.state = pins.missingRoots || pins.failedPending ? "unavailable" : "ready";
    status.textContent = pins.missingRoots || pins.failedPending ?
      "Attention: pin health needs investigation." : "Node readings are current.";
  } catch {
    status.dataset.state = "unavailable";
    status.textContent = "Node monitoring is unavailable. Check the service logs and monitoring token.";
  } finally {
    refresh.disabled = false;
  }
}

async function updateStorage() {
  const status = document.getElementById("storage-status");
  const details = document.getElementById("storage-details");
  const refresh = document.getElementById("refresh-storage");
  status.textContent = "Checking storage...";
  details.hidden = true;
  refresh.disabled = true;
  try {
    const response = await fetch("/admin/storage", { cache: "no-store" });
    if (response.status === 401) {
      status.textContent = "Your session has expired. Sign in again to view storage.";
      return;
    }
    if (!response.ok) throw new Error("Storage monitoring unavailable");
    const data = await response.json();
    document.getElementById("admin-quota").textContent = quotaText(data.quotas.admin);
    document.getElementById("guest-quota").textContent = quotaText(data.quotas.guests);
    document.getElementById("repository-size").textContent =
      `${formatBytes(data.repository.sizeBytes)} / ${formatBytes(data.repository.storageTargetBytes)}`;
    document.getElementById("volume-capacity").textContent = filesystemText(data.disks["kubo-volume"]);
    document.getElementById("upload-capacity").textContent = filesystemText(data.disks["upload-filesystem"]);
    updateMeter("admin-quota-meter", data.quotas.admin.usedBytes, data.quotas.admin.capacityBytes);
    updateMeter("guest-quota-meter", data.quotas.guests.usedBytes, data.quotas.guests.capacityBytes);
    updateMeter("repository-meter", data.repository.sizeBytes, data.repository.storageTargetBytes);
    updateMeter("volume-meter", data.disks["kubo-volume"].usedPercent, 100);
    updateMeter("upload-meter", data.disks["upload-filesystem"].usedPercent, 100);
    details.hidden = false;
    status.textContent = "Storage readings are current.";
  } catch {
    status.textContent = "Storage monitoring is unavailable or not configured. Check the service logs and monitoring token.";
  } finally {
    refresh.disabled = false;
  }
}

document.getElementById("refresh-storage").addEventListener("click", updateStorage);
document.getElementById("refresh-node").addEventListener("click", updateNode);
updateStorage();
updateNode();
