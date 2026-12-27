function validBytes(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function quota(value) {
  if (!value || !validBytes(value.usedBytes) || !validBytes(value.capacityBytes) || value.capacityBytes === 0) {
    throw new Error("Invalid quota statistics");
  }
  return { usedBytes: value.usedBytes, capacityBytes: value.capacityBytes };
}

function filesystem(value) {
  if (!value || !validBytes(value.totalBytes) || value.totalBytes === 0 ||
      !validBytes(value.availableBytes) || value.availableBytes > value.totalBytes ||
      typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent) ||
      value.usedPercent < 0 || value.usedPercent > 100) {
    throw new Error("Invalid filesystem statistics");
  }
  return { totalBytes: value.totalBytes, availableBytes: value.availableBytes, usedPercent: value.usedPercent };
}

export function createStorageMonitor({ apiReadyUrl, token, fetchImpl = fetch }) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("PORTAL_MONITOR_TOKEN must be a 43-character base64url API token");
  }
  const url = new URL("/admin/storage", apiReadyUrl);
  return async () => {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Storage monitoring request failed (${response.status})`);
    const data = await response.json();
    if (!data.repository || !validBytes(data.repository.sizeBytes) || !validBytes(data.repository.storageTargetBytes)) {
      throw new Error("Invalid repository statistics");
    }
    return {
      quotas: { admin: quota(data.quotas?.admin), guests: quota(data.quotas?.guests) },
      repository: { sizeBytes: data.repository.sizeBytes, storageTargetBytes: data.repository.storageTargetBytes },
      disks: {
        "kubo-volume": filesystem(data.disks?.["kubo-volume"]),
        "upload-filesystem": filesystem(data.disks?.["upload-filesystem"]),
      },
    };
  };
}

export function createNodeMonitor({ apiReadyUrl, token, fetchImpl = fetch }) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("PORTAL_MONITOR_TOKEN must be a 43-character base64url API token");
  }
  const url = new URL("/admin/node", apiReadyUrl);
  return async () => {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Node monitoring request failed (${response.status})`);
    const data = await response.json();
    const node = data.node;
    const bandwidth = node?.bandwidth;
    const pins = data.pins;
    const pinFields = ["pinned", "pinning", "deleting", "failedPending", "missingRoots", "extraRoots"];
    if (!node || !validBytes(node.peerCount) ||
        typeof node.version !== "string" || !/^[0-9A-Za-z.+-]{1,80}$/.test(node.version) ||
        typeof node.startedAt !== "string" || !Number.isFinite(Date.parse(node.startedAt)) ||
        !bandwidth || !validBytes(bandwidth.totalInBytes) || !validBytes(bandwidth.totalOutBytes) ||
        ![bandwidth.rateInBytesPerSecond, bandwidth.rateOutBytesPerSecond]
          .every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0) ||
        !pins || !pinFields.every((field) => validBytes(pins[field])) ||
        pins.failedPending > pins.pinning + pins.deleting) {
      throw new Error("Invalid node monitoring statistics");
    }
    return {
      node: {
        peerCount: node.peerCount, version: node.version, startedAt: node.startedAt,
        bandwidth: {
          totalInBytes: bandwidth.totalInBytes, totalOutBytes: bandwidth.totalOutBytes,
          rateInBytesPerSecond: bandwidth.rateInBytesPerSecond, rateOutBytesPerSecond: bandwidth.rateOutBytesPerSecond,
        },
      },
      pins: Object.fromEntries(pinFields.map((field) => [field, pins[field]])),
    };
  };
}
