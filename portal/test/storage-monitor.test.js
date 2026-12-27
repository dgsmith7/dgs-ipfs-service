import test from "node:test";
import assert from "node:assert/strict";
import { createNodeMonitor, createStorageMonitor } from "../src/storage-monitor.js";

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

test("node monitor forwards only validated read-only aggregates", async () => {
  const nodeMetrics = {
    node: {
      peerCount: 2, version: "0.43.2", startedAt: "2026-01-01T00:00:00.000Z",
      bandwidth: { totalInBytes: 123, totalOutBytes: 456, rateInBytesPerSecond: 1.5, rateOutBytesPerSecond: 2 },
      peerAddresses: ["private"],
    },
    pins: { pinned: 2, pinning: 1, deleting: 0, failedPending: 1, missingRoots: 0, extraRoots: 1 },
  };
  let payload = nodeMetrics;
  const monitor = createNodeMonitor({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (url, options) => {
      assert.equal(url.href, "http://app:3000/admin/node");
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.redirect, "error");
      return Response.json(payload);
    },
  });
  const result = await monitor();
  assert.equal(result.node.peerAddresses, undefined);
  assert.deepEqual(result.pins, nodeMetrics.pins);
  payload = { ...nodeMetrics, pins: { ...nodeMetrics.pins, failedPending: 2 } };
  await assert.rejects(monitor(), /Invalid node monitoring statistics/);
  payload = { ...nodeMetrics, node: { ...nodeMetrics.node, startedAt: "not a date" } };
  await assert.rejects(monitor(), /Invalid node monitoring statistics/);
});
