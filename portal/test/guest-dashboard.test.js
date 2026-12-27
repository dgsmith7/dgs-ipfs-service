import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { createApp } from "../src/app.js";
import { createGuestDashboard } from "../src/guest-dashboard.js";

const ownerId = `guest_${randomUUID()}`;
const token = "p".repeat(43);
const pinId = randomUUID();
const pin = { requestid: pinId, status: "pinned", cid: "Qm" + "a".repeat(44), name: "art", created: "2026-01-01T00:00:00.000Z" };
const apiToken = {
  id: "0123456789abcdef01234567", name: "factory", scopes: ["pins:read"], revoked: false,
  created: "2026-01-01T00:00:00.000Z", lastUsed: null,
};

test("guest access cannot start without administrator authentication", () => {
  const result = spawnSync(process.execPath, ["src/server.js"], {
    cwd: new URL("..", import.meta.url),
    env: { PATH: process.env.PATH, PORTAL_AUTH_ENABLED: "false", PORTAL_GUESTS_ENABLED: "true" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Guest access requires administrator authentication/);
});

test("invitation delivery cannot start without requests and guest access", () => {
  for (const env of [
    { PORTAL_DELIVERY_ENABLED: "true" },
    { PORTAL_DELIVERY_ENABLED: "true", PORTAL_AUTH_ENABLED: "true", PORTAL_REQUESTS_ENABLED: "true" },
    { PORTAL_DELIVERY_ENABLED: "yes" },
  ]) {
    const result = spawnSync(process.execPath, ["src/server.js"], {
      cwd: new URL("..", import.meta.url), env: { PATH: process.env.PATH, ...env }, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PORTAL_DELIVERY_ENABLED must be true or false|Invitation delivery requires invitation requests and guest access/);
  }
});

test("dashboard client restricts delegation and validates API responses", async () => {
  const calls = [];
  const dashboard = createGuestDashboard({
    apiReadyUrl: "http://app:3000/health/ready", token,
    portalOrigin: "https://portal.example.test", publicApiOrigin: "https://api.example.test",
    gatewayOrigin: "https://preview.example.test",
    async fetchImpl(url, options) {
      calls.push({ url, options });
      if (url.pathname === "/account") return Response.json({ usedBytes: 4, capacityBytes: 10, privateField: "hidden" });
      if (url.pathname === "/pins") return Response.json({ results: [pin], next: null });
      if (url.pathname === "/tokens" && options.method === "GET") {
        return Response.json({ results: [{ ...apiToken, tokenHash: "hidden" }, apiToken], next: null });
      }
      if (url.pathname === "/tokens" && options.method === "POST") {
        return Response.json({ ...apiToken, token: "t".repeat(43), tokenHash: "hidden" }, { status: 201 });
      }
      throw new Error("unexpected request");
    },
  });
  assert.equal(dashboard.gateway, "https://preview.example.test");
  assert.deepEqual(await dashboard.account(ownerId), { usedBytes: 4, capacityBytes: 10 });
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[0].options.headers["X-Guest-Owner"], ownerId);
  assert.equal(calls[0].options.redirect, "error");
  assert.deepEqual(await dashboard.pins(ownerId), { results: [pin], next: null });
  const listed = await dashboard.tokens(ownerId);
  assert.equal(listed.results.length, 2);
  assert.equal("tokenHash" in listed.results[0], false);
  const created = await dashboard.createToken(ownerId, { name: "factory", scopes: ["pins:read"] });
  assert.equal(created.token, "t".repeat(43));
  assert.equal("tokenHash" in created, false);
  await assert.rejects(dashboard.pins("admin"), { status: 403 });
  await assert.rejects(dashboard.pins(ownerId, "bad cursor"), { status: 400 });
  await assert.rejects(dashboard.createToken(ownerId, { name: "bad", scopes: ["guests:portal"] }), { status: 400 });
  await assert.rejects(dashboard.addPin(ownerId, { cid: pin.cid, ownerId: "admin" }), { status: 400 });
  assert.throws(() => createGuestDashboard({
    apiReadyUrl: "http://app:3000/health/ready", token,
    portalOrigin: "https://portal.example.test", publicApiOrigin: "https://api.example.test",
    gatewayOrigin: "https://portal.example.test:8443",
  }), /distinct/);
  assert.throws(() => createGuestDashboard({
    apiReadyUrl: "http://app:3000/health/ready", token,
    portalOrigin: "https://portal.example.test", publicApiOrigin: "https://api.example.test",
    gatewayOrigin: "https://api.example.test",
  }), /distinct/);
  assert.throws(() => createGuestDashboard({ apiReadyUrl: "http://evil.example/health/ready", token }), /trusted/);

  const malformed = createGuestDashboard({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async () => Response.json({ results: [] }),
  });
  await assert.rejects(malformed.pins(ownerId), { status: 503 });
});

test("guest dashboard routes require a session, enforce origin, and stream bounded uploads", async (t) => {
  let upstreamCalls = 0;
  const dashboard = createGuestDashboard({
    apiReadyUrl: "http://app:3000/health/ready", token, maxUploadBytes: 100,
    async fetchImpl(url, options) {
      upstreamCalls++;
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.headers["X-Guest-Owner"], ownerId);
      if (url.pathname === "/pins" && options.method === "POST" &&
          options.headers["Content-Type"].startsWith("multipart/")) {
        assert.equal(options.duplex, "half");
        let body = "";
        for await (const chunk of options.body) body += chunk.toString();
        assert.match(body, /sample file/);
        return Response.json(pin, { status: 202 });
      }
      if (url.pathname === "/account") return Response.json({ usedBytes: 4, capacityBytes: 10 });
      if (url.pathname === "/pins") return Response.json({ results: [pin], next: null });
      throw new Error("unexpected request");
    },
  });
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready", isDevelopment: true, authOrigin: "http://localhost:3000",
    guestAuth: { session: async (value) => value === "valid" ? { ownerId, email: "artist@example.test" } : null },
    guestRegistration: async () => {}, guestDashboard: dashboard,
    logger: { error() {}, warn() {} },
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = "smitty_guest_session=valid";
  assert.equal((await fetch(`${base}/guest/dashboard/account`)).status, 401);
  assert.equal(upstreamCalls, 0);
  const account = await fetch(`${base}/guest/dashboard/account`, { headers: { Cookie: cookie } });
  assert.equal(account.headers.get("cache-control"), "no-store");
  assert.deepEqual(await account.json(), { usedBytes: 4, capacityBytes: 10 });
  const denied = await fetch(`${base}/guest/dashboard/pins`, {
    method: "POST", headers: { Cookie: cookie, Origin: "https://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ cid: pin.cid }),
  });
  assert.equal(denied.status, 403);
  assert.equal(upstreamCalls, 1);
  const forged = await fetch(`${base}/guest/dashboard/pins`, {
    method: "POST", headers: { Cookie: cookie, Origin: "http://localhost:3000", "Content-Type": "application/json" },
    body: JSON.stringify({ cid: pin.cid, ownerId: "admin" }),
  });
  assert.equal(forged.status, 400);
  assert.equal(upstreamCalls, 1);
  const form = new FormData();
  form.append("file", new Blob(["sample file"]), "art.html");
  const uploaded = await fetch(`${base}/guest/dashboard/upload`, {
    method: "POST", headers: { Cookie: cookie, Origin: "http://localhost:3000" }, body: form,
  });
  assert.equal(uploaded.status, 202);
  assert.deepEqual(await uploaded.json(), pin);
  const missingLength = dashboard.upload(ownerId, Readable.from(["x"]), "multipart/form-data; boundary=a", undefined);
  await assert.rejects(missingLength, { status: 411 });
  await assert.rejects(dashboard.upload(ownerId, Readable.from(["x"]), "multipart/form-data; boundary=a", "999999"), { status: 413 });
});

test("dashboard renders text safely, opens isolated previews, and shows a new token once", async () => {
  const { readFile } = await import("node:fs/promises");
  const script = await readFile(new URL("../public/guest-dashboard.js", import.meta.url), "utf8");
  function node() {
    return {
      children: [], events: {}, textContent: "", disabled: false, hidden: false, value: "",
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(name, callback) { this.events[name] = callback; },
      querySelector() { return this.button; },
      querySelectorAll() { return [{ value: "pins:read" }]; },
      reset() {},
    };
  }
  const ids = [
    "guest-quota", "guest-pin-form", "guest-pin-result", "guest-pin-cid", "guest-pin-name",
    "guest-upload-form", "guest-upload-limit", "guest-upload-result", "guest-pins-status", "guest-preview-note",
    "guest-pins", "guest-pins-more", "guest-pins-refresh", "guest-token-form", "guest-token-name",
    "guest-token-result", "guest-token-secret", "guest-token-value", "guest-tokens-status", "guest-tokens",
    "guest-tokens-more", "guest-tokens-refresh",
  ];
  const elements = new Map(ids.map((id) => [id, node()]));
  for (const id of ["guest-pin-form", "guest-upload-form", "guest-token-form"]) elements.get(id).button = node();
  elements.get("guest-token-name").value = "factory";
  const calls = [];
  let confirmed = false;
  let actionsDisabled = false;
  const untrustedName = "<img src=x onerror=alert(1)>";
  runInNewContext(script, {
    document: {
      getElementById: (id) => elements.get(id), createElement: node,
      createTextNode: (text) => ({ textContent: text }),
    },
    location: { assign() {} }, URL, FormData,
    confirm: () => confirmed,
    fetch: async (path, options = {}) => {
      calls.push({ path, method: options.method ?? "GET" });
      if (actionsDisabled && options.method === "POST") {
        return Response.json({ error: "Preview only: this action is disabled." }, { status: 403 });
      }
      if (path === "/guest/dashboard/config") return Response.json({ gatewayOrigin: "https://preview.example.test", maxUploadBytes: 100000000 });
      if (path === "/guest/dashboard/account") return Response.json({ usedBytes: 1000000, capacityBytes: 250000000 });
      if (path === "/guest/dashboard/pins" && !options.method) return Response.json({ results: [{ ...pin, name: untrustedName }], next: null });
      if (path === "/guest/dashboard/tokens" && !options.method) return Response.json({ results: [apiToken], next: null });
      if (path === "/guest/dashboard/tokens" && options.method === "POST") return Response.json({ ...apiToken, token: "t".repeat(43) }, { status: 201 });
      if (path === `/guest/dashboard/pins/${pinId}` && options.method === "DELETE") return Response.json({ requestid: pinId, status: "unpinned" }, { status: 202 });
      throw new Error("unexpected request");
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(elements.get("guest-quota").textContent, /1.00 MB used of 250.00 MB/);
  const card = elements.get("guest-pins").children[0];
  assert.equal(card.children[0].children[1].textContent, untrustedName);
  assert.equal("innerHTML" in card.children[0], false);
  const preview = card.children[4];
  assert.equal(preview.href, `https://preview.example.test/ipfs/${pin.cid}`);
  assert.equal(preview.target, "_blank");
  assert.equal(preview.rel, "noopener noreferrer");
  await card.children.at(-1).events.click();
  assert.equal(calls.some((call) => call.method === "DELETE"), false);
  confirmed = true;
  await card.children.at(-1).events.click();
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
  const form = elements.get("guest-token-form");
  await form.events.submit({ preventDefault() {}, currentTarget: form });
  assert.equal(elements.get("guest-token-secret").hidden, false);
  assert.equal(elements.get("guest-token-value").value, "t".repeat(43));
  assert.match(elements.get("guest-token-result").textContent, /not be shown again/);
  actionsDisabled = true;
  await form.events.submit({ preventDefault() {}, currentTarget: form });
  assert.equal(elements.get("guest-token-result").textContent, "Preview only: this action is disabled.");
  const pinForm = elements.get("guest-pin-form");
  await pinForm.events.submit({ preventDefault() {}, currentTarget: pinForm });
  assert.equal(elements.get("guest-pin-result").textContent, "Preview only: this action is disabled.");
  assert.equal(elements.get("guest-token-result").textContent, "");
});
