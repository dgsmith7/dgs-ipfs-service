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
    details.hidden = false;
    status.textContent = "Storage readings are current.";
  } catch {
    status.textContent = "Storage monitoring is unavailable or not configured. Check the service logs and monitoring token.";
  } finally {
    refresh.disabled = false;
  }
}

document.getElementById("refresh-storage").addEventListener("click", updateStorage);
updateStorage();
