import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { createGuestAuth } from "../src/guest-auth.js";
import { createGuestInvitationIssuer, GuestInvitationError, invitationLifetimeMs } from "../src/guest-invitations.js";
import { createGuestProvisioner } from "../src/guest-provisioner.js";
import { createGuestRegistration } from "../src/guest-registration.js";
import { createInvitationDelivery } from "../src/invitation-delivery.js";
import { createInvitationMailer } from "../src/invitation-mail.js";
import { createInvitationRequests } from "../src/invitation-requests.js";

test("only an approved request can create a single-use invitation", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requests = db.collection("invitation_requests");
  const guests = db.collection("guest_accounts");
  let now = Date.now();
  let notifications = 0;
  let provisions = 0;
  const inbox = createInvitationRequests({
    requests, clock: () => now, logger: { error() {} },
    async sendNotification() { notifications++; },
  });
  const issue = await createGuestInvitationIssuer({ requests, guests, clock: () => now });
  const register = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) { provisions++; return { ownerId, capacityBytes: 250000000 }; },
  });
  const submit = async (email) => {
    await inbox.submit({ name: "Artist", email, context: "We met through art." });
    return (await requests.find({ email }).sort({ _id: -1 }).limit(1).next())._id.toString();
  };
  const id = await submit("Artist@example.test");
  await assert.rejects(issue(id), { code: "invalid_approval" });
  await assert.rejects(issue("invalid"), { code: "invalid_approval" });
  assert.equal(await guests.countDocuments(), 0);

  await inbox.saveDraft(id, { message: "Welcome!" });
  const approval = await inbox.approve(id);
  now += 2 * 24 * 60 * 60 * 1000;
  const issuedAt = now;
  const results = await Promise.allSettled([issue(id), issue(id)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.find((result) => result.status === "rejected").reason.code, "already_issued");
  const issued = results.find((result) => result.status === "fulfilled").value;
  assert.equal(issued.ownerId, approval.ownerId);
  assert.equal(issued.email, "Artist@example.test");
  assert.equal(issued.message, "Welcome!");
  assert.equal(issued.invitationExpiresAt.getTime(), issuedAt + invitationLifetimeMs);
  const guest = await guests.findOne({ _id: approval.ownerId });
  assert.equal(guest.status, "invited");
  assert.equal(guest.approvalRequestId, id);
  assert.equal(guest.invitationHash, createHash("sha256").update(issued.invitation).digest("hex"));
  assert.equal(JSON.stringify(guest).includes(issued.invitation), false);
  assert.equal(notifications, 0);
  assert.equal(provisions, 0);

  const duplicate = await submit("artist@example.test");
  await inbox.approve(duplicate);
  await assert.rejects(issue(duplicate), { code: "email_in_use" });
  now = issuedAt + invitationLifetimeMs - 1;
  const password = "a secure guest password";
  assert.deepEqual(await register(issued.invitation, password), {
    ownerId: approval.ownerId, capacityBytes: 250000000,
  });
  await assert.rejects(register(issued.invitation, password), { code: "invalid_invitation" });
  assert.equal(provisions, 1);
  await inbox.remove(id);
  assert.equal((await guests.findOne({ _id: approval.ownerId })).status, "active");

  const expiringId = await submit("other@example.test");
  await inbox.approve(expiringId);
  const expiring = await issue(expiringId);
  now += invitationLifetimeMs;
  await assert.rejects(register(expiring.invitation, password), { code: "invalid_invitation" });
  assert.equal(provisions, 1);
  const replacementId = await submit("other@example.test");
  await assert.rejects(issue(replacementId), { code: "invalid_approval" });
  const replacementApproval = await inbox.approve(replacementId);
  const replacement = await issue(replacementId);
  assert.notEqual(replacement.ownerId, expiring.ownerId);
  const expiredGuest = await guests.findOne({ _id: expiring.ownerId });
  assert.equal(expiredGuest.status, "expired");
  assert.equal(expiredGuest.emailKey, undefined);
  assert.equal(expiredGuest.invitationHash, undefined);
  await assert.rejects(issue(expiringId), { code: "already_issued" });
  assert.deepEqual(await register(replacement.invitation, password), {
    ownerId: replacementApproval.ownerId, capacityBytes: 250000000,
  });
  assert.equal(provisions, 2);

  const interruptedId = await submit("interrupted@example.test");
  await inbox.approve(interruptedId);
  const interrupted = await issue(interruptedId);
  const failingRegister = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest() { throw new Error("provisioning interrupted"); },
  });
  await assert.rejects(failingRegister(interrupted.invitation, password), /provisioning interrupted/);
  now += invitationLifetimeMs;
  const anotherRequest = await submit("interrupted@example.test");
  await inbox.approve(anotherRequest);
  await assert.rejects(issue(anotherRequest), { code: "email_in_use" });
  assert.equal((await guests.findOne({ _id: interrupted.ownerId })).status, "provisioning");
});

test("uncertain issuance does not create another invitation or return a replacement token", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requests = db.collection("invitation_requests");
  const guests = db.collection("guest_accounts");
  const inbox = createInvitationRequests({ requests, logger: { error() {} } });
  await inbox.submit({ name: "Artist", email: "artist@example.test", context: "A request." });
  const id = (await requests.findOne({}))._id.toString();
  await inbox.approve(id);
  const interruptedGuests = {
    createIndex: (...args) => guests.createIndex(...args),
    findOne: (...args) => guests.findOne(...args),
    updateOne: (...args) => guests.updateOne(...args),
    async insertOne(document) {
      await guests.insertOne(document);
      throw new Error("database response lost");
    },
  };
  const interruptedIssue = await createGuestInvitationIssuer({ requests, guests: interruptedGuests });
  await assert.rejects(interruptedIssue(id), /database response lost/);
  const issue = await createGuestInvitationIssuer({ requests, guests });
  await assert.rejects(issue(id), { code: "already_issued" });
  assert.equal(await guests.countDocuments(), 1);
});

test("an explicitly approved invitation can be mailed and used for guest login", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
  });
  const requests = db.collection("invitation_requests");
  const guests = db.collection("guest_accounts");
  const sessions = db.collection("sessions");
  const inbox = createInvitationRequests({ requests, logger: { error() {} } });
  const issue = await createGuestInvitationIssuer({ requests, guests });
  const auth = await createGuestAuth({ guests, sessions });
  const apiToken = "p".repeat(43);
  let provisions = 0;
  const provisionGuest = createGuestProvisioner({
    apiReadyUrl: "http://app:3000/health/ready", token: apiToken,
    async fetchImpl(url, options) {
      assert.equal(options.headers.Authorization, `Bearer ${apiToken}`);
      provisions++;
      return Response.json({ ownerId: url.pathname.split("/").at(-1), capacityBytes: 250000000 });
    },
  });
  const register = await createGuestRegistration({ guests, provisionGuest });
  const origin = "https://portal.example.test";
  let delivered;
  const mailer = createInvitationMailer({
    PORTAL_SMTP_HOST: "smtp.example.test", PORTAL_SMTP_PORT: "587", PORTAL_SMTP_SECURE: "false",
    PORTAL_SMTP_USERNAME: "test", PORTAL_SMTP_PASSWORD: "test",
    PORTAL_SMTP_FROM: "sender@example.test", PORTAL_NOTIFY_TO: "owner@example.test",
  }, () => ({
    async sendMail(mail) { delivered = mail; return { accepted: [mail.to] }; },
  }));
  const deliver = createInvitationDelivery({
    requests, issueInvitation: issue, logger: { error() {} },
    sendInvitation: (invitation) => mailer.sendGuestInvitation(invitation, { origin }),
  });
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready", authOrigin: origin,
    adminAuth: { session: async (token) => token === "admin" }, invitationRequests: inbox,
    invitationDelivery: deliver, guestAuth: auth, guestRegistration: register, guestDashboard: {}, isDevelopment: false,
    logger: { error() {}, warn() {} },
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await inbox.submit({ name: "Artist", email: "artist@example.test", context: "We met through art." });
  const id = (await requests.findOne({}))._id.toString();
  await assert.rejects(issue(id), { code: "invalid_approval" });
  assert.equal(delivered, undefined);
  await inbox.saveDraft(id, { message: "Welcome, friend!" });
  const adminCookie = "__Host-smitty_session=admin";
  const adminPost = (action, body, cookie = adminCookie, requestOrigin = origin) => fetch(
    `${base}/admin/invitation-requests/${id}/${action}`,
    {
      method: "POST",
      headers: { Origin: requestOrigin, Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  const expected = { email: "artist@example.test", message: "Welcome, friend!" };
  assert.equal((await adminPost("send", undefined, "")).status, 401);
  assert.equal((await adminPost("send", undefined, adminCookie, "https://evil.example")).status, 403);
  assert.equal((await adminPost("send")).status, 409);
  assert.equal((await adminPost("approve", expected, "")).status, 401);
  assert.equal((await adminPost("approve", expected, adminCookie, "https://evil.example")).status, 403);
  assert.equal((await adminPost("approve", { ...expected, message: "not the saved draft" })).status, 409);
  assert.equal((await adminPost("approve", expected)).status, 204);
  assert.equal(delivered, undefined);
  const approval = (await requests.findOne({})).approval;
  const sent = await adminPost("send");
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), { status: "accepted" });
  assert.equal((await adminPost("send")).status, 409);
  assert.equal(delivered.to, "artist@example.test");
  assert.match(delivered.text, /Welcome, friend!/);
  const link = new URL(delivered.text.split("\n").find((line) => line.startsWith(`${origin}/guest-register.html#`)));
  assert.match(link.hash.slice(1), /^[A-Za-z0-9_-]{43}$/);
  const post = (path, body) => fetch(`${base}${path}`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const password = "a secure guest password";
  assert.equal((await post("/guest/register", { invitation: link.hash.slice(1), password })).status, 201);
  assert.equal(provisions, 1);
  assert.equal((await post("/guest/register", { invitation: link.hash.slice(1), password })).status, 400);
  const login = await post("/guest/login", { email: "ARTIST@example.test", password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const me = await fetch(`${base}/guest/me`, { headers: { Cookie: cookie } });
  assert.deepEqual(await me.json(), { email: "artist@example.test" });
  assert.equal((await guests.findOne({ _id: approval.ownerId })).status, "active");
});

test("delivery failures and concurrent attempts do not cause automatic or duplicate sends", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requests = db.collection("invitation_requests");
  const inbox = createInvitationRequests({ requests, logger: { error() {} } });
  await inbox.submit({ name: "Artist", email: "artist@example.test", context: "A request." });
  const id = (await requests.findOne({}))._id.toString();
  await inbox.approve(id);
  let sends = 0;
  let release;
  let started;
  const sending = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const logs = [];
  const deliver = createInvitationDelivery({
    requests, logger: { error: (...args) => logs.push(args) },
    async issueInvitation() { return { invitation: "private token" }; },
    async sendInvitation() {
      sends++;
      started();
      await wait;
      throw new Error("private SMTP diagnostic");
    },
  });
  const first = deliver(id);
  await sending;
  assert.equal(await inbox.remove(id), false);
  await assert.rejects(deliver(id), { status: 409 });
  release();
  await assert.rejects(first, { status: 503, message: /may have been sent/ });
  assert.equal(sends, 1);
  assert.equal((await inbox.list())[0].approval.deliveryStatus, "uncertain");
  await assert.rejects(deliver(id), { status: 409 });
  assert.equal(JSON.stringify(logs).includes("private"), false);

  await inbox.submit({ name: "Other", email: "other@example.test", context: "Another request." });
  const secondId = (await requests.findOne({ email: "other@example.test" }))._id.toString();
  await inbox.approve(secondId);
  const blocked = createInvitationDelivery({
    requests, logger: { error() {} },
    async issueInvitation() { throw new GuestInvitationError("Email already used", "email_in_use"); },
    async sendInvitation() { sends++; },
  });
  await assert.rejects(blocked(secondId), { status: 409, message: /No invitation was sent/ });
  const second = (await inbox.list()).find((request) => request.id === secondId);
  assert.equal(second.approval.deliveryStatus, "issue_failed");
  assert.equal(second.approval.deliveryError, "email_in_use");
  assert.equal(sends, 1);

  await inbox.submit({ name: "Third", email: "third@example.test", context: "A request." });
  const thirdId = (await requests.findOne({ email: "third@example.test" }))._id.toString();
  await inbox.approve(thirdId);
  const interruptedStore = {
    findOneAndUpdate: (...args) => requests.findOneAndUpdate(...args),
    async updateOne(filter, update) {
      if (update.$set["approval.deliveryStatus"] === "accepted") throw new Error("database response lost");
      return requests.updateOne(filter, update);
    },
  };
  const interrupted = createInvitationDelivery({
    requests: interruptedStore, logger: { error() {} },
    async issueInvitation() { return { invitation: "private token" }; },
    async sendInvitation() { sends++; },
  });
  await assert.rejects(interrupted(thirdId), /database response lost/);
  assert.equal((await inbox.list()).find((request) => request.id === thirdId).approval.deliveryStatus, "sending");
  await assert.rejects(interrupted(thirdId), { status: 409 });
  assert.equal(sends, 2);
});
