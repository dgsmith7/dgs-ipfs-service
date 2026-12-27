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
    requests, guests, clock: () => now, logger: { error() {} },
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
  const inbox = createInvitationRequests({ requests, guests, logger: { error() {} } });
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
    requests, guests, issueInvitation: issue, logger: { error() {} },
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
  assert.equal((await adminPost("cancel", undefined, "")).status, 401);
  assert.equal((await adminPost("cancel", undefined, adminCookie, "https://evil.example")).status, 403);
  assert.equal((await adminPost("cancel")).status, 409);
  assert.equal((await guests.findOne({ _id: approval.ownerId })).status, "active");

  await inbox.submit({ name: "Other", email: "other@example.test", context: "Another request." });
  const otherId = (await requests.findOne({ email: "other@example.test" }))._id.toString();
  const otherPath = `${base}/admin/invitation-requests/${otherId}`;
  assert.equal((await fetch(`${otherPath}/approve`, {
    method: "POST", headers: { Origin: origin, Cookie: adminCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "other@example.test", message: "" }),
  })).status, 204);
  assert.equal((await fetch(`${otherPath}/send`, {
    method: "POST", headers: { Origin: origin, Cookie: adminCookie },
  })).status, 200);
  const otherLink = new URL(delivered.text.split("\n").find((line) => line.startsWith(`${origin}/guest-register.html#`)));
  assert.equal((await fetch(otherPath, { method: "DELETE", headers: { Origin: origin, Cookie: adminCookie } })).status, 409);
  const cancelled = await fetch(`${otherPath}/cancel`, { method: "POST", headers: { Origin: origin, Cookie: adminCookie } });
  assert.deepEqual(await cancelled.json(), { status: "cancelled" });
  assert.equal((await post("/guest/register", { invitation: otherLink.hash.slice(1), password })).status, 400);
  assert.equal((await fetch(otherPath, { method: "DELETE", headers: { Origin: origin, Cookie: adminCookie } })).status, 204);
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
  const guests = db.collection("guest_accounts");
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
    requests, guests, logger: { error: (...args) => logs.push(args) },
    async issueInvitation() { return { invitation: "private token" }; },
    async sendInvitation() {
      sends++;
      started();
      await wait;
      throw new Error("private SMTP diagnostic");
    },
  });
  const first = deliver.send(id);
  await sending;
  assert.equal(await inbox.remove(id), false);
  await assert.rejects(deliver.send(id), { status: 409 });
  await assert.rejects(deliver.cancel(id), { status: 409, message: /in progress/ });
  release();
  await assert.rejects(first, { status: 503, message: /may have been sent/ });
  assert.equal(sends, 1);
  assert.equal((await inbox.list())[0].approval.deliveryStatus, "uncertain");
  await assert.rejects(deliver.send(id), { status: 409 });
  assert.equal(JSON.stringify(logs).includes("private"), false);

  await inbox.submit({ name: "Other", email: "other@example.test", context: "Another request." });
  const secondId = (await requests.findOne({ email: "other@example.test" }))._id.toString();
  await inbox.approve(secondId);
  const blocked = createInvitationDelivery({
    requests, guests, logger: { error() {} },
    async issueInvitation() { throw new GuestInvitationError("Email already used", "email_in_use"); },
    async sendInvitation() { sends++; },
  });
  await assert.rejects(blocked.send(secondId), { status: 409, message: /No invitation was sent/ });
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
    requests: interruptedStore, guests, logger: { error() {} },
    async issueInvitation() { return { invitation: "private token" }; },
    async sendInvitation() { sends++; },
  });
  await assert.rejects(interrupted.send(thirdId), /database response lost/);
  assert.equal((await inbox.list()).find((request) => request.id === thirdId).approval.deliveryStatus, "sending");
  await assert.rejects(interrupted.send(thirdId), { status: 409 });
  assert.equal(sends, 2);
});

test("cancellation invalidates unused invitations and preserves active or unexpired registrations", {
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
  const inbox = createInvitationRequests({ requests, guests, clock: () => now, logger: { error() {} } });
  const issue = await createGuestInvitationIssuer({ requests, guests, clock: () => now });
  const register = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) { return { ownerId, capacityBytes: 250000000 }; },
  });
  const sent = new Map();
  const delivery = createInvitationDelivery({
    requests, guests, issueInvitation: issue, clock: () => now, logger: { error() {} },
    async sendInvitation(invitation) { sent.set(invitation.email, invitation); },
  });
  const approved = async (email) => {
    await inbox.submit({ name: "Artist", email, context: "A request." });
    const request = await requests.find({ email }).sort({ _id: -1 }).limit(1).next();
    const id = request._id.toHexString();
    await inbox.approve(id);
    return id;
  };
  const password = "a secure guest password";

  const id = await approved("unused@example.test");
  await delivery.send(id);
  const invitation = sent.get("unused@example.test");
  await assert.rejects(inbox.remove(id), { status: 409, message: /Cancel the unused invitation/ });
  assert.deepEqual(await delivery.cancel(id), { status: "cancelled" });
  assert.deepEqual(await delivery.cancel(id), { status: "cancelled" });
  await assert.rejects(register(invitation.invitation, password), { code: "invalid_invitation" });
  const cancelled = await guests.findOne({ _id: invitation.ownerId });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.invitationHash, undefined);
  assert.equal(cancelled.emailKey, undefined);
  assert.equal(await inbox.remove(id), true);
  const replacement = await approved("unused@example.test");
  await delivery.send(replacement);
  assert.notEqual(sent.get("unused@example.test").ownerId, invitation.ownerId);

  const activeId = await approved("active@example.test");
  await delivery.send(activeId);
  const activeInvitation = sent.get("active@example.test");
  await register(activeInvitation.invitation, password);
  await assert.rejects(delivery.cancel(activeId), { status: 409, message: /account is active/ });
  assert.equal((await guests.findOne({ _id: activeInvitation.ownerId })).status, "active");
  assert.equal((await requests.findOne({ "approval.ownerId": activeInvitation.ownerId })).approval.deliveryStatus, "accepted");
  assert.equal(await inbox.remove(activeId), true);
  assert.equal((await guests.findOne({ _id: activeInvitation.ownerId })).status, "active");

  const pendingId = await approved("pending@example.test");
  await delivery.send(pendingId);
  const pendingInvitation = sent.get("pending@example.test");
  const failingRegister = await createGuestRegistration({
    guests, clock: () => now, async provisionGuest() { throw new Error("unavailable"); },
  });
  await assert.rejects(failingRegister(pendingInvitation.invitation, password), /unavailable/);
  await assert.rejects(delivery.cancel(pendingId), { status: 409, message: /within its invitation period/ });
  now += invitationLifetimeMs;
  await delivery.cancel(pendingId);
  const pending = await guests.findOne({ _id: pendingInvitation.ownerId });
  assert.equal(pending.status, "cancelled");
  assert.equal(pending.password, undefined);
  assert.equal(pending.emailKey, undefined);
  await delivery.send(await approved("pending@example.test"));

  const racingId = await approved("racing@example.test");
  await delivery.send(racingId);
  const racingInvitation = sent.get("racing@example.test");
  let release;
  let started;
  const provisioning = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const slowRegister = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) { started(); await wait; return { ownerId, capacityBytes: 250000000 }; },
  });
  const registration = slowRegister(racingInvitation.invitation, password);
  await provisioning;
  now += invitationLifetimeMs;
  await delivery.cancel(racingId);
  release();
  await assert.rejects(registration, { code: "invalid_invitation" });
  assert.equal((await guests.findOne({ _id: racingInvitation.ownerId })).status, "cancelled");
});

test("cancellation survives interrupted writes and blocks late invitation issuance", {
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
  await inbox.submit({ name: "Artist", email: "late@example.test", context: "A request." });
  const id = (await requests.findOne({}))._id.toHexString();
  const approval = await inbox.approve(id);
  let release;
  let started;
  const insertStarted = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const delayedGuests = {
    createIndex: (...args) => guests.createIndex(...args),
    findOne: (...args) => guests.findOne(...args),
    updateOne: (...args) => guests.updateOne(...args),
    async insertOne(document) { started(); await wait; return guests.insertOne(document); },
  };
  const lateIssue = await createGuestInvitationIssuer({ requests, guests: delayedGuests });
  const issuing = lateIssue(id);
  await insertStarted;
  const delivery = createInvitationDelivery({ requests, guests, logger: { error() {} } });
  await delivery.cancel(id);
  release();
  await assert.rejects(issuing, { code: "already_issued" });
  assert.equal((await guests.findOne({ _id: approval.ownerId })).status, "cancelled");

  await inbox.submit({ name: "Other", email: "retry@example.test", context: "A request." });
  const retryId = (await requests.findOne({ email: "retry@example.test" }))._id.toHexString();
  await inbox.approve(retryId);
  const issue = await createGuestInvitationIssuer({ requests, guests });
  await issue(retryId);
  let interrupted = true;
  const flakyGuests = {
    findOne: (...args) => guests.findOne(...args),
    insertOne: (...args) => guests.insertOne(...args),
    async updateOne(...args) {
      const result = await guests.updateOne(...args);
      if (interrupted) { interrupted = false; throw new Error("write response lost"); }
      return result;
    },
  };
  const recovering = createInvitationDelivery({ requests, guests: flakyGuests, logger: { error() {} } });
  await assert.rejects(recovering.cancel(retryId), /write response lost/);
  assert.equal((await inbox.list()).find((request) => request.id === retryId).approval.deliveryStatus, "cancelling");
  assert.equal(await inbox.remove(retryId), false);
  assert.deepEqual(await recovering.cancel(retryId), { status: "cancelled" });
});
