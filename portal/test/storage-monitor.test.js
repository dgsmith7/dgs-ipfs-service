import test from "node:test";
import assert from "node:assert/strict";
import { createStorageMonitor } from "../src/storage-monitor.js";

const token = "a".repeat(43);
const metrics = {
  quotas: {
    admin: { usedBytes: 123, capacityBytes: 1000, secret: "ignored" },
    guests: { usedBytes: 20, capacityBytes: 500 },
  },
  repository: { sizeBytes: 200, storageTargetBytes: 1000 },
  disks: {
    "kubo-volume": { totalBytes: 1000, availableBytes: 250, usedPercent: 75 },
    "upload-filesystem": { totalBytes: 2000, availableBytes: 1000, usedPercent: 50 },
  },
};

test("monitor sends a scoped token only to the API and returns bounded metrics", async () => {
  const monitor = createStorageMonitor({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (url, options) => {
      assert.equal(url.href, "http://app:3000/admin/storage");
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.redirect, "error");
      return Response.json(metrics);
    },
  });
  const result = await monitor();
  assert.equal(result.quotas.admin.secret, undefined);
  assert.deepEqual(result.disks, metrics.disks);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("monitor rejects invalid credentials, upstream errors and invalid readings", async () => {
  assert.throws(() => createStorageMonitor({ apiReadyUrl: "http://app/health/ready", token: "invalid" }), /43-character/);
  for (const response of [
    () => new Response("private diagnostics", { status: 503 }),
    () => Response.json({ ...metrics, disks: { ...metrics.disks, "kubo-volume": { totalBytes: 0 } } }),
    () => Response.json({ ...metrics, quotas: { ...metrics.quotas, admin: { usedBytes: -1, capacityBytes: 5 } } }),
    () => { throw new Error("connection failed"); },
  ]) {
    const monitor = createStorageMonitor({ apiReadyUrl: "http://app/health/ready", token, fetchImpl: response });
    await assert.rejects(monitor());
  }
});
