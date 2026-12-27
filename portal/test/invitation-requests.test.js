import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { createInvitationMailer } from "../src/invitation-mail.js";
import { createInvitationRequests, createRequestLimiter } from "../src/invitation-requests.js";

test("request rate limits bound both a client and the whole service", () => {
  let now = 0;
  const allow = createRequestLimiter({ clock: () => now });
  assert.equal(allow("one"), true);
  assert.equal(allow("one"), true);
  assert.equal(allow("one"), true);
  assert.equal(allow("one"), false);
  for (let index = 0; index < 27; index++) assert.equal(allow(`other-${index}`), true);
  assert.equal(allow("another"), false);
  now += 60 * 60 * 1000;
  assert.equal(allow("one"), true);
});

test("notification mail uses authenticated TLS and contains no request details", async () => {
  const env = {
    PORTAL_SMTP_HOST: "smtp.example.test", PORTAL_SMTP_PORT: "587", PORTAL_SMTP_SECURE: "false",
    PORTAL_SMTP_USERNAME: "test", PORTAL_SMTP_PASSWORD: "test",
    PORTAL_SMTP_FROM: "sender@example.test", PORTAL_NOTIFY_TO: "owner@example.test",
  };
  let options;
  let message;
  const mailer = createInvitationMailer(env, (value) => {
    options = value;
    return {
      async sendMail(mail) { message = mail; return { accepted: ["owner@example.test"] }; },
      close() {},
    };
  });
  await mailer.send();
  assert.equal(options.requireTLS, true);
  assert.equal(options.secure, false);
  assert.equal(message.to, "owner@example.test");
  assert.match(message.text, /administrator dashboard/);
  assert.equal("replyTo" in message, false);
  assert.throws(() => createInvitationMailer({ ...env, PORTAL_SMTP_FROM: "a@example.test\nBcc: other@example.test" }), /single email/);
  assert.throws(() => createInvitationMailer({ ...env, PORTAL_SMTP_SECURE: "yes" }), /true or false/);
  const rejected = createInvitationMailer(env, () => ({ async sendMail() { return { accepted: [] }; } }));
  await assert.rejects(rejected.send(), /not accepted/);
});

test("request intake, notification retry, and private review use isolated MongoDB", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  const requests = db.collection("invitation_requests");
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
  });
  const errors = [];
  let sends = 0;
  const inbox = createInvitationRequests({
    requests, logger: { error: (...args) => errors.push(args) },
    async sendNotification() { sends++; if (sends === 1) throw new Error("private diagnostic"); },
  });
  const triggerNotifications = inbox.triggerNotifications;
  inbox.triggerNotifications = () => {};
  const app = createApp({
    apiReadyUrl: "http://example.test/health/ready", isDevelopment: true,
    adminAuth: { session: async (token) => token === "valid" },
    authOrigin: "http://localhost:3000", invitationRequests: inbox, invitationTrustProxy: true,
    logger: { warn() {}, error: (...args) => errors.push(args) },
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = { name: "Artist", email: "artist@example.test", context: "We met through generative art.", website: "" };
  const submit = (body, address = "192.0.2.1", origin = "http://localhost:3000") => fetch(`${base}/invitation-requests`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "X-Portal-Client-IP": address },
    body: JSON.stringify(body),
  });
  assert.equal((await submit(data, "192.0.2.1", "https://evil.example")).status, 403);
  assert.equal((await submit({ ...data, website: "spam" }, "192.0.2.2")).status, 400);
  assert.equal((await submit({ ...data, email: "not-an-address" }, "192.0.2.3")).status, 400);
  assert.equal((await submit({ ...data, context: "x".repeat(2001) }, "192.0.2.4")).status, 400);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await submit({ ...data, email: "invalid" }, "192.0.2.10")).status, 400);
  }
  assert.equal((await submit(data, "192.0.2.10")).status, 429);
  assert.equal((await fetch(`${base}/invitation-requests`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify(data),
  })).status, 503);
  assert.equal((await submit({ ...data, context: "x".repeat(13000) }, "192.0.2.11")).status, 413);
  const submitted = await submit(data);
  assert.equal(submitted.status, 201);
  assert.equal(submitted.headers.get("cache-control"), "no-store");
  assert.deepEqual(await submitted.json(), { status: "received" });
  assert.equal(await requests.countDocuments(), 1);
  assert.equal((await fetch(`${base}/admin/invitation-requests`)).status, 401);
  const adminHeaders = { Cookie: "smitty_session=valid" };
  const first = await fetch(`${base}/admin/invitation-requests`, { headers: adminHeaders });
  assert.equal(first.headers.get("cache-control"), "no-store");
  const entry = (await first.json()).requests[0];
  assert.equal(entry.context, data.context);
  assert.equal(entry.email, data.email);
  assert.equal(entry.notification, "pending");
  assert.equal(entry.draftMessage, "");
  const path = `${base}/admin/invitation-requests/${entry.id}`;
  const draftPath = `${path}/draft`;
  const saveDraft = (body, headers = {}) => fetch(draftPath, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000", ...headers },
    body: JSON.stringify(body),
  });
  assert.equal((await saveDraft({ message: "Hello" })).status, 401);
  assert.equal((await saveDraft({ message: "Hello" }, { ...adminHeaders, Origin: "https://evil.example" })).status, 403);
  assert.equal((await saveDraft({ message: "x".repeat(2001) }, adminHeaders)).status, 400);
  assert.equal((await saveDraft({ message: 4 }, adminHeaders)).status, 400);
  assert.equal((await saveDraft({ message: "Hello", approved: true }, adminHeaders)).status, 400);
  const message = `<script>alert("not HTML")</script>\n${"x".repeat(1900)}`;
  const saved = await saveDraft({ message }, adminHeaders);
  assert.equal(saved.status, 204);
  assert.equal(saved.headers.get("cache-control"), "no-store");
  assert.equal((await requests.findOne({})).draftMessage, message);
  const reloaded = await (await fetch(`${base}/admin/invitation-requests`, { headers: adminHeaders })).json();
  assert.equal(reloaded.requests[0].draftMessage, message);
  assert.equal(sends, 0);
  assert.equal((await saveDraft({ message: "" }, adminHeaders)).status, 204);
  assert.equal((await requests.findOne({})).draftMessage, undefined);
  assert.equal((await saveDraft({ message: "x".repeat(2000) }, adminHeaders)).status, 204);
  assert.equal((await requests.findOne({})).draftMessage.length, 2000);
  await inbox.processNotifications();
  assert.equal((await requests.findOne({})).notification, "pending");
  assert.ok((await requests.findOne({})).notificationFailedAt);
  assert.equal(JSON.stringify(errors).includes("private diagnostic"), false);
  await inbox.processNotifications();
  assert.equal((await requests.findOne({})).notification, "sent");
  assert.equal(sends, 2);
  assert.equal((await fetch(path, { method: "DELETE", headers: { ...adminHeaders, Origin: "https://evil.example" } })).status, 403);
  assert.equal((await fetch(path, { method: "DELETE", headers: { Origin: "http://localhost:3000" } })).status, 401);
  assert.equal((await fetch(path, { method: "DELETE", headers: { ...adminHeaders, Origin: "http://localhost:3000" } })).status, 204);
  assert.equal(await requests.countDocuments(), 0);
  assert.equal((await saveDraft({ message: "Too late" }, adminHeaders)).status, 404);
  assert.equal(await requests.countDocuments(), 0);

  inbox.triggerNotifications = triggerNotifications;
  assert.equal((await submit(data, "192.0.2.12")).status, 201);
  for (let attempt = 0; attempt < 50 && (await requests.findOne({}))?.notification !== "sent"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await requests.findOne({})).notification, "sent");
  assert.equal(sends, 3);
  await requests.deleteMany({});
  await requests.insertMany(Array.from({ length: 500 }, () => ({ notification: "sent", createdAt: new Date() })));
  assert.equal((await submit(data, "192.0.2.5")).status, 503);
  assert.equal(await requests.countDocuments(), 500);
  await requests.deleteMany({});
  const simultaneous = await Promise.allSettled(Array.from({ length: 5 }, () => inbox.submit(data)));
  assert.equal(simultaneous.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(await requests.countDocuments(), 1);
});
