import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { createGuestAuth } from "../src/guest-auth.js";
import { createGuestRegistration } from "../src/guest-registration.js";

test("guest registration and login require an approved invitation and use separate protected sessions", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  const guests = db.collection("guest_accounts");
  const sessions = db.collection("sessions");
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
  });
  let now = Date.now();
  const auth = await createGuestAuth({ guests, sessions, clock: () => now });
  let provisions = 0;
  const register = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) { provisions++; return { ownerId, capacityBytes: 250000000 }; },
  });
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready", isDevelopment: false,
    authOrigin: "https://portal.example.test",
    guestAuth: auth, guestRegistration: register,
    adminAuth: { session: async () => false },
    logger: { warn() {}, error() {} },
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, origin = "https://portal.example.test", cookie) => fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      Origin: origin, "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  const me = (cookie) => fetch(`${base}/guest/me`, { headers: cookie ? { Cookie: cookie } : {} });
  assert.equal((await me()).status, 401);
  assert.equal((await fetch(`${base}/guest`, { redirect: "manual" })).status, 303);
  const token = randomBytes(32).toString("base64url");
  const password = "a secure guest password";
  assert.equal((await post("/guest/register", { invitation: token, password }, "https://evil.example")).status, 403);
  assert.equal((await post("/guest/register", { invitation: token, password })).status, 400);
  assert.equal(provisions, 0);

  const ownerId = `guest_${randomUUID()}`;
  await guests.insertOne({
    _id: ownerId, ownerId, email: "Artist@example.test", approvalRequestId: "123456789012345678901234",
    approvedAt: new Date(now), invitationIssuedAt: new Date(now),
    invitationExpiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
    invitationHash: createHash("sha256").update(token).digest("hex"), status: "invited",
  });
  assert.equal((await post("/guest/register", { invitation: token, password: "short" })).status, 400);
  const registration = await post("/guest/register", { invitation: token, password });
  assert.equal(registration.status, 201);
  assert.deepEqual(await registration.json(), { status: "registered" });
  assert.equal(registration.headers.get("cache-control"), "no-store");
  assert.equal((await post("/guest/register", { invitation: token, password })).status, 400);
  assert.equal(provisions, 1);
  assert.equal((await post("/guest/login", { email: "unknown@example.test", password })).status, 401);
  assert.equal((await post("/guest/login", { email: "artist@example.test", password: "wrong" })).status, 401);
  const login = await post("/guest/login", { email: "ARTIST@example.test", password });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-smitty_guest_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];
  assert.deepEqual(await (await me(cookie)).json(), { email: "Artist@example.test" });
  assert.equal((await fetch(`${base}/admin/invitation-requests`, { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await me(`${cookie}; ${cookie}`)).status, 401);
  assert.equal((await fetch(`${base}/guest`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await post("/guest/logout", {}, "https://evil.example", cookie)).status, 403);
  assert.equal((await me(cookie)).status, 200);
  await guests.updateOne({ _id: ownerId }, { $set: { status: "disabled" } });
  assert.equal((await me(cookie)).status, 401);
  await guests.updateOne({ _id: ownerId }, { $set: { status: "active", credentialVersion: randomBytes(32).toString("hex") } });
  assert.equal((await me(cookie)).status, 401);
  const nextLogin = await post("/guest/login", { email: "artist@example.test", password });
  const nextCookie = nextLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await post("/guest/logout", {}, "https://portal.example.test", nextCookie)).status, 200);
  assert.equal((await me(nextCookie)).status, 401);

  const anotherId = `guest_${randomUUID()}`;
  const otherToken = randomBytes(32).toString("base64url");
  await guests.insertOne({
    _id: anotherId, ownerId: anotherId, email: "artist@example.test", approvalRequestId: "abcdefabcdefabcdefabcdef",
    approvedAt: new Date(now), invitationIssuedAt: new Date(now),
    invitationExpiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
    invitationHash: createHash("sha256").update(otherToken).digest("hex"), status: "invited",
  });
  assert.equal((await post("/guest/register", { invitation: otherToken, password })).status, 409);
  assert.equal(provisions, 1);
  assert.equal((await guests.findOne({ _id: anotherId })).status, "invited");

  await guests.updateOne({ _id: ownerId }, { $unset: { loginAttempts: "", loginWindowStart: "" } });
  const failures = await Promise.all(Array.from({ length: 10 }, () => auth.login("artist@example.test", "wrong")));
  assert.ok(failures.every((item) => item.status === "invalid"));
  assert.equal((await guests.findOne({ _id: ownerId })).loginAttempts, 5);
  assert.equal((await auth.login("artist@example.test", password)).status, "invalid");
  now += 15 * 60 * 1000;
  const refreshed = await auth.login("artist@example.test", password);
  assert.equal(refreshed.status, "ok");
  assert.ok(await auth.session(refreshed.token));
  now += 8 * 60 * 60 * 1000;
  assert.equal(await auth.session(refreshed.token), null);

  const racingSessions = {
    async insertOne(record) {
      await guests.updateOne({ _id: ownerId }, { $set: { credentialVersion: randomBytes(32).toString("hex") } });
      return sessions.insertOne(record);
    },
    findOne: (...args) => sessions.findOne(...args),
    deleteOne: (...args) => sessions.deleteOne(...args),
  };
  const racingAuth = await createGuestAuth({ guests, sessions: racingSessions, clock: () => now });
  assert.equal((await racingAuth.login("artist@example.test", password)).status, "invalid");
  assert.equal(await sessions.countDocuments({ kind: "guest", ownerId, expiresAt: { $gt: new Date(now) } }), 0);
});

test("guest registration page keeps the invitation out of the URL and sends it only in the request body", async (t) => {
  const app = createApp({ apiReadyUrl: "http://app:3000/health/ready", isDevelopment: true });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const script = await (await fetch(`${base}/guest-register.js`)).text();
  const token = randomBytes(32).toString("base64url");
  const button = {};
  const form = {
    addEventListener(_name, listener) { this.submit = listener; },
    querySelector() { return button; },
  };
  const fields = new Map([
    ["guest-register-form", form], ["guest-register-result", {}],
    ["guest-password", { value: "a secure guest password" }],
    ["guest-confirm", { value: "a secure guest password" }],
  ]);
  let replaced;
  let request;
  let destination;
  runInNewContext(script, {
    document: { getElementById: (id) => fields.get(id) },
    location: { hash: `#${token}`, pathname: "/guest-register.html", assign: (value) => { destination = value; } },
    history: { replaceState: (_state, _title, path) => { replaced = path; } },
    fetch: async (url, options) => { request = { url, body: JSON.parse(options.body) }; return new Response(null, { status: 201 }); },
  });
  assert.equal(replaced, "/guest-register.html");
  await form.submit({ preventDefault() {} });
  assert.equal(request.url, "/guest/register");
  assert.equal(request.body.invitation, token);
  assert.equal(destination, "/guest-login.html?registered=1");
});
