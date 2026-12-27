import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createGuestProvisioner } from "../src/guest-provisioner.js";

const token = "a".repeat(43);
const ownerId = `guest_${randomUUID()}`;

test("guest provisioner sends only the scoped credential and returns validated quota", async () => {
  const provision = createGuestProvisioner({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (url, options) => {
      assert.equal(url.href, `http://app:3000/admin/guests/${ownerId}`);
      assert.equal(options.method, "PUT");
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.redirect, "error");
      assert.equal(options.body, undefined);
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json({ ownerId, capacityBytes: 250000000, secret: "not returned" });
    },
  });
  assert.deepEqual(await provision(ownerId), { ownerId, capacityBytes: 250000000 });
});

test("guest provisioner rejects unsafe configuration and owner IDs before making requests", async () => {
  for (const apiReadyUrl of [
    "http://example.test/health/ready", "https://user:pass@example.test/health/ready",
    "ftp://app/health/ready",
  ]) {
    assert.throws(() => createGuestProvisioner({ apiReadyUrl, token }), /HTTPS API/);
  }
  assert.throws(() => createGuestProvisioner({ apiReadyUrl: "http://app/health/ready", token: "invalid" }), /base64url/);
  let called = false;
  const provision = createGuestProvisioner({
    apiReadyUrl: "https://api.example.test/health/ready", token,
    fetchImpl: () => { called = true; },
  });
  await assert.rejects(provision("admin"), { code: "invalid_owner" });
  assert.equal(called, false);
});

test("guest provisioner distinguishes conflicts, authorization and uncertain failures", async () => {
  for (const [result, code] of [
    [() => new Response("private response", { status: 409 }), "conflict"],
    [() => new Response("private response", { status: 401 }), "unauthorized"],
    [() => new Response("private response", { status: 403 }), "unauthorized"],
    [() => new Response("private response", { status: 404 }), "rejected"],
    [() => new Response("private response", { status: 429 }), "unavailable"],
    [() => new Response("private response", { status: 503 }), "unavailable"],
    [() => { throw new Error("connection interrupted"); }, "unavailable"],
    [() => new Response("not JSON"), "invalid_response"],
    [() => Response.json({ ownerId: "another owner", capacityBytes: 250000000 }), "invalid_response"],
    [() => Response.json({ ownerId, capacityBytes: 0 }), "invalid_response"],
  ]) {
    const provision = createGuestProvisioner({ apiReadyUrl: "http://app/health/ready", token, fetchImpl: result });
    await assert.rejects(provision(ownerId), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.message.includes("private response"), false);
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
});
