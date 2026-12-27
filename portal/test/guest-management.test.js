import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { createGuestAuth } from "../src/guest-auth.js";
import { createGuestManagement, createGuestManagementClient } from "../src/guest-management.js";
import { hashPassword } from "../src/password-credentials.js";

test("management client protects its credential and rejects unconfirmed updates", async () => {
  const ownerId = `guest_${randomUUID()}`;
  const token = "m".repeat(43);
  const account = { ownerId, status: "disabled", accessRevision: 1, capacityBytes: 100, usedBytes: 20 };
  let call;
  const client = createGuestManagementClient({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (url, options) => {
      call = { url, options };
      return Response.json({ ...account, privateField: "hidden" });
    },
  });
  assert.deepEqual(await client.access(ownerId, "disabled", 1), {
    status: "disabled", accessRevision: 1, capacityBytes: 100, usedBytes: 20,
  });
  assert.equal(call.options.headers.Authorization, `Bearer ${token}`);
  assert.equal(call.options.redirect, "error");
  assert.deepEqual(JSON.parse(call.options.body), { status: "disabled", revision: 1 });
  await assert.rejects(client.access(ownerId, "active", 2), { status: 409 });
  await assert.rejects(client.read("admin"), { status: 400 });
  assert.throws(() => createGuestManagementClient({ apiReadyUrl: "http://evil.example", token }), /trusted/);
});

test("holds and restoration survive uncertain API responses without restoring old sessions", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const guests = db.collection("guest_accounts");
  const sessions = db.collection("sessions");
  const ownerId = `guest_${randomUUID()}`;
  const password = "a secure guest password";
  await guests.insertOne({
    _id: ownerId, ownerId, email: "Artist@example.test", emailKey: "artist@example.test", status: "active",
    password: await hashPassword(password), credentialVersion: randomBytes(32).toString("hex"),
  });
  const auth = await createGuestAuth({ guests, sessions });
  const login = await auth.login("artist@example.test", password);
  assert.equal(login.status, "ok");
  let apiState = { status: "active", accessRevision: 0, capacityBytes: 100, usedBytes: 60 };
  let uncertain = true;
  const api = {
    async read() { return { ...apiState }; },
    async access(_owner, status, revision) {
      if (revision < apiState.accessRevision ||
          (revision === apiState.accessRevision && status !== apiState.status)) throw new Error("stale revision");
      apiState = { ...apiState, status, accessRevision: revision };
      if (uncertain) { uncertain = false; throw new Error("response lost"); }
      return { ...apiState };
    },
    async quota(_owner, expected, capacityBytes) {
      if (apiState.capacityBytes !== expected && apiState.capacityBytes !== capacityBytes) throw new Error("quota changed");
      apiState = { ...apiState, capacityBytes };
      return { ...apiState };
    },
  };
  const manager = createGuestManagement({ guests, api, logger: { error() {} } });
  await assert.rejects(manager.changeAccess(ownerId, "hold"), /response lost/);
  assert.equal((await guests.findOne({ _id: ownerId })).status, "holding");
  assert.equal(await auth.session(login.token), null);
  assert.equal(apiState.status, "disabled");
  await assert.rejects(manager.changeAccess(ownerId, "restore"), { status: 409 });
  await manager.changeAccess(ownerId, "hold");
  assert.equal((await manager.list()).results[0].status, "held");
  await manager.changeQuota(ownerId, 100, 50);
  assert.equal(apiState.capacityBytes, 50);
  assert.equal(apiState.usedBytes, 60);
  uncertain = true;
  await assert.rejects(manager.changeAccess(ownerId, "restore"), /response lost/);
  assert.equal((await guests.findOne({ _id: ownerId })).status, "reactivating");
  assert.equal(await auth.session(login.token), null);
  await manager.changeAccess(ownerId, "restore");
  assert.equal((await guests.findOne({ _id: ownerId })).status, "active");
  assert.equal(await auth.session(login.token), null);
  assert.equal((await auth.login("artist@example.test", password)).status, "ok");
  assert.equal(apiState.status, "active");
  assert.equal(apiState.accessRevision, 2);

  let release;
  let started;
  const delayed = new Promise((resolve) => { release = resolve; });
  const hasStarted = new Promise((resolve) => { started = resolve; });
  const applyAccess = api.access;
  let first = true;
  api.access = async (...args) => {
    if (first) {
      first = false;
      started();
      await delayed;
    }
    return applyAccess(...args);
  };
  const stale = manager.changeAccess(ownerId, "hold").then(() => null, (error) => error);
  await hasStarted;
  await manager.changeAccess(ownerId, "hold");
  await manager.changeAccess(ownerId, "restore");
  release();
  assert.match((await stale).message, /stale revision/);
  assert.equal((await guests.findOne({ _id: ownerId })).status, "active");
  assert.equal(apiState.status, "active");
  assert.equal(apiState.accessRevision, 4);
  await guests.insertMany(Array.from({ length: 51 }, (_, index) => {
    const id = `guest_${randomUUID()}`;
    return { _id: id, ownerId: id, email: `artist${index}@example.test`, status: "active", password: "private" };
  }));
  const firstPage = await manager.list();
  const secondPage = await manager.list(firstPage.next);
  assert.equal(firstPage.results.length, 50);
  assert.equal(secondPage.results.length, 2);
  assert.equal(secondPage.next, null);
  assert.ok([...firstPage.results, ...secondPage.results].every((guest) => !("password" in guest)));
  await assert.rejects(manager.list("invalid"), { status: 400 });
});

test("guest admin routes require a session and exact origin without exposing the API credential", async (t) => {
  const ownerId = `guest_${randomUUID()}`;
  const calls = [];
  const management = {
    async list() { return { results: [{ ownerId, email: "artist@example.test", status: "held", api: null }], next: null }; },
    async changeAccess(...args) { calls.push(args); },
    async changeQuota(...args) { calls.push(args); },
  };
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready", isDevelopment: true, authOrigin: "http://localhost:3000",
    adminAuth: { session: async (token) => token === "valid" },
    guestAuth: { session: async () => null }, guestRegistration: async () => {},
    guestManagement: management, logger: { error() {}, warn() {} },
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/admin/guests`)).status, 401);
  const headers = { Cookie: "smitty_session=valid", Origin: "http://localhost:3000", "Content-Type": "application/json" };
  const listing = await fetch(`${base}/admin/guests`, { headers });
  assert.equal(listing.headers.get("cache-control"), "no-store");
  assert.equal((await listing.json()).results[0].email, "artist@example.test");
  const path = `${base}/admin/guests/${ownerId}/access`;
  assert.equal((await fetch(path, { method: "PUT", headers: { ...headers, Origin: "https://evil.example" }, body: '{"action":"hold"}' })).status, 403);
  assert.equal((await fetch(path, { method: "PUT", headers, body: '{"action":"hold","owner":"other"}' })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await fetch(path, { method: "PUT", headers, body: '{"action":"hold"}' })).status, 204);
  assert.deepEqual(calls, [[ownerId, "hold"]]);
});

test("artist controls render untrusted names as text and warn about pending holds", async () => {
  const script = await readFile(new URL("../public/admin-guests.js", import.meta.url), "utf8");
  function node() {
    return {
      children: [], events: {}, textContent: "", hidden: false, disabled: false,
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(name, callback) { this.events[name] = callback; },
      setAttribute() {},
    };
  }
  const elements = new Map(["admin-guests-status", "admin-guests", "admin-guests-more", "admin-guests-refresh"]
    .map((id) => [id, node()]));
  const ownerId = `guest_${randomUUID()}`;
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id), createElement: node, createTextNode: (text) => ({ textContent: text }) },
    fetch: async () => Response.json({
      results: [{ ownerId, email: "<untrusted>", status: "holding", accessRevision: 1, api: null }], next: null,
    }),
    confirm: () => false,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const card = elements.get("admin-guests").children[0];
  assert.equal(card.children[0].children[1].textContent, "<untrusted>");
  assert.match(card.children[1].children[1].textContent, /API access may still be active/);
  assert.equal(card.children[3].textContent, "Retry hold");
});

test("artist controls send exact byte quotas from decimal megabytes", async () => {
  const script = await readFile(new URL("../public/admin-guests.js", import.meta.url), "utf8");
  function node() {
    return {
      children: [], events: {}, textContent: "", hidden: false, disabled: false, value: "",
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(name, callback) { this.events[name] = callback; },
      setAttribute() {},
    };
  }
  const elements = new Map(["admin-guests-status", "admin-guests", "admin-guests-more", "admin-guests-refresh"]
    .map((id) => [id, node()]));
  const ownerId = `guest_${randomUUID()}`;
  let quotaRequest;
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id), createElement: node, createTextNode: (text) => ({ textContent: text }) },
    fetch: async (path, options = {}) => {
      if (options.method === "PUT") {
        quotaRequest = { path, body: JSON.parse(options.body) };
        return new Response(null, { status: 204 });
      }
      return Response.json({
        results: [{
          ownerId, email: "artist@example.test", status: "active", accessRevision: 0,
          api: { status: "active", accessRevision: 0, capacityBytes: 250000000, usedBytes: 0 },
        }], next: null,
      });
    },
    confirm: () => true,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const card = elements.get("admin-guests").children[0];
  const quotaInput = card.children[5].children[0];
  assert.equal(quotaInput.value, "250");
  quotaInput.value = "0.000001";
  await card.children[6].events.click();
  assert.equal(quotaRequest.path, `/admin/guests/${ownerId}/quota`);
  assert.deepEqual(quotaRequest.body, { expectedBytes: 250000000, capacityBytes: 1 });
});
