import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { generate, generateSecret } from "otplib";
import { createAdminAuth } from "../src/admin-auth.js";
import { enrollAdmin, recoverAdmin } from "../src/admin-enrollment.js";
import { createApp } from "../src/app.js";
import { portalMongoConfig } from "../src/mongo-config.js";

test("portal database configuration keeps the account database separate", () => {
  const env = { MONGO_HOST: "cluster.example.test", MONGO_USERNAME: "test", MONGO_PASSWORD: "test" };
  const config = portalMongoConfig(env);
  assert.equal(config.database, "smittys_portal");
  assert.equal(config.options.tls, true);
  assert.throws(() => portalMongoConfig({ ...env, PORTAL_MONGO_DB: "dgsc-ipfs" }), /separate/);
  assert.throws(() => portalMongoConfig({ ...env, PORTAL_MONGO_DB: "admin" }), /separate/);
  assert.throws(() => portalMongoConfig({ ...env, MONGO_HOST: "mongodb://example.test" }), /hostname/);
});

test("private recovery replaces credentials and invalidates old and concurrent sessions", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const accounts = db.collection("accounts");
  const sessions = db.collection("sessions");
  const encryptionKey = randomBytes(32);
  const oldPassword = "old secure test password";
  const oldSecret = generateSecret();
  const oldCodes = await enrollAdmin({
    accounts, password: oldPassword, secret: oldSecret, code: await generate({ secret: oldSecret }), encryptionKey,
  });
  let now = Date.now() + 31000;
  const auth = createAdminAuth({ accounts, sessions, encryptionKey, clock: () => now });
  const legacyToken = randomBytes(32).toString("base64url");
  await sessions.insertOne({
    _id: createHash("sha256").update(legacyToken).digest("hex"),
    ownerId: "admin", expiresAt: new Date(now + 60000),
  });
  assert.ok(await auth.session(legacyToken));
  const oldLogin = await auth.login(oldPassword, oldCodes[0]);
  assert.equal(oldLogin.status, "ok");
  assert.ok(await auth.session(oldLogin.token));

  const newPassword = "new secure test password";
  const newSecret = generateSecret();
  const newCode = await generate({ secret: newSecret });
  const recovery = { accounts, password: newPassword, secret: newSecret, code: newCode, encryptionKey };
  await assert.rejects(recoverAdmin({ ...recovery, encryptionKey: randomBytes(32) }), /does not unlock/);
  await assert.rejects(recoverAdmin({ ...recovery, code: newCode === "000000" ? "000001" : "000000" }), /not accepted/);
  assert.ok(await auth.session(oldLogin.token));

  let updateReached;
  let releaseUpdate;
  const updateStarted = new Promise((resolve) => { updateReached = resolve; });
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  const delayedAccounts = {
    findOneAndUpdate: (...args) => accounts.findOneAndUpdate(...args),
    findOne: (...args) => accounts.findOne(...args),
    async updateOne(...args) { updateReached(); await updateGate; return accounts.updateOne(...args); },
  };
  const slowUpdateAuth = createAdminAuth({ accounts: delayedAccounts, sessions, encryptionKey, clock: () => now });
  const pendingUpdate = slowUpdateAuth.login(oldPassword, oldCodes[1]);
  await updateStarted;

  let insertReached;
  let releaseInsert;
  const insertStarted = new Promise((resolve) => { insertReached = resolve; });
  const insertGate = new Promise((resolve) => { releaseInsert = resolve; });
  const delayedSessions = {
    async insertOne(...args) { insertReached(); await insertGate; return sessions.insertOne(...args); },
    findOne: (...args) => sessions.findOne(...args),
    deleteOne: (...args) => sessions.deleteOne(...args),
  };
  const slowInsertAuth = createAdminAuth({ accounts, sessions: delayedSessions, encryptionKey, clock: () => now });
  const pendingInsert = slowInsertAuth.login(oldPassword, oldCodes[2]);
  await insertStarted;

  const newCodes = await recoverAdmin(recovery);
  releaseUpdate();
  releaseInsert();
  assert.equal((await pendingUpdate).status, "invalid");
  assert.equal((await pendingInsert).status, "invalid");
  assert.equal(await auth.session(legacyToken), null);
  assert.equal(await auth.session(oldLogin.token), null);
  assert.equal((await auth.login(oldPassword, oldCodes[3])).status, "invalid");
  assert.equal((await auth.login(newPassword, oldCodes[3])).status, "invalid");
  assert.equal((await auth.login(newPassword, newCodes[0])).status, "ok");
  const freshCode = await generate({ secret: newSecret, epoch: Math.floor(now / 1000) });
  assert.equal((await auth.login(newPassword, freshCode)).status, "ok");

  let reads = 0;
  let releaseReads;
  const bothReads = new Promise((resolve) => { releaseReads = resolve; });
  const racingAccounts = {
    async findOne(...args) {
      const account = await accounts.findOne(...args);
      reads++;
      if (reads === 2) releaseReads();
      await bothReads;
      return account;
    },
    updateOne: (...args) => accounts.updateOne(...args),
  };
  const race = await Promise.allSettled([
    recoverAdmin({ ...recovery, accounts: racingAccounts }),
    recoverAdmin({ ...recovery, accounts: racingAccounts }),
  ]);
  assert.equal(race.filter((item) => item.status === "fulfilled").length, 1);
  assert.match(race.find((item) => item.status === "rejected").reason.message, /changed during recovery/);

  await accounts.updateOne({ _id: "admin" }, { $set: { status: "disabled" } });
  await assert.rejects(recoverAdmin(recovery), /Active administrator not found/);
  assert.equal((await accounts.findOne({ _id: "admin" })).status, "disabled");
});

test("admin login, replay prevention, recovery, rate limiting and logout use isolated MongoDB", {
  skip: !process.env.TEST_MONGO_URI,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  const accounts = db.collection("accounts");
  const sessions = db.collection("sessions");
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
  });
  const key = randomBytes(32);
  const password = "a secure long test password";
  const secret = generateSecret();
  const initialCode = await generate({ secret });
  const codes = await enrollAdmin({ accounts, password, secret, code: initialCode, encryptionKey: key });
  await assert.rejects(enrollAdmin({ accounts, password, secret, code: initialCode, encryptionKey: key }), /duplicate key/);
  let now = Date.now() + 31000;
  const auth = createAdminAuth({ accounts, sessions, encryptionKey: key, clock: () => now });
  const app = createApp({
    apiReadyUrl: "http://example.test/health/ready",
    adminAuth: auth, authOrigin: "https://portal.example.test", isDevelopment: false,
    storageMonitor: async () => ({ status: "private test metrics" }),
    invitationRequests: { async list() { return [{ name: "test request" }]; } },
    logger: { warn() {}, error() {} },
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = (factor, passwordValue = password, origin = "https://portal.example.test") => fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ password: passwordValue, factor }),
    redirect: "manual",
  });
  const admin = (cookie) => fetch(`${base}/admin`, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" });
  const storage = (cookie) => fetch(`${base}/admin/storage`, { headers: cookie ? { Cookie: cookie } : {} });
  const inbox = (cookie) => fetch(`${base}/admin/invitation-requests`, { headers: cookie ? { Cookie: cookie } : {} });
  assert.equal((await admin()).status, 303);
  assert.equal((await storage()).status, 401);
  assert.equal((await inbox()).status, 401);
  assert.equal((await login(codes[0], password, "https://evil.example")).status, 403);
  assert.equal((await fetch(`${base}/auth/login`, {
    method: "POST", headers: { Origin: "https://portal.example.test", "Content-Type": "text/plain" }, body: "{}",
  })).status, 415);
  assert.equal((await login(codes[0], "wrong password")).status, 401);
  assert.equal((await login(initialCode)).status, 401);

  const code = await generate({ secret, epoch: Math.floor(now / 1000) });
  const response = await login(code);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const setCookie = response.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-smitty_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];
  assert.equal((await admin(cookie)).status, 200);
  const storageResponse = await storage(cookie);
  assert.equal(storageResponse.status, 200);
  assert.equal(storageResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await storageResponse.json(), { status: "private test metrics" });
  assert.deepEqual(await (await inbox(cookie)).json(), { requests: [{ name: "test request" }], deliveryEnabled: false });
  await accounts.updateOne({ _id: "admin" }, { $set: { status: "disabled" } });
  assert.equal((await admin(cookie)).status, 303);
  assert.equal((await storage(cookie)).status, 401);
  assert.equal((await inbox(cookie)).status, 401);
  await accounts.updateOne({ _id: "admin" }, { $set: { status: "active" } });
  assert.equal((await admin(`${cookie}; ${cookie}`)).status, 303);
  assert.equal((await login(code)).status, 401);
  assert.equal((await fetch(`${base}/auth/logout`, {
    method: "POST", headers: { Origin: "https://evil.example", Cookie: cookie },
  })).status, 403);
  assert.equal((await admin(cookie)).status, 200);
  assert.equal((await fetch(`${base}/auth/logout`, {
    method: "POST", headers: { Origin: "https://portal.example.test", Cookie: cookie },
  })).status, 200);
  assert.equal((await admin(cookie)).status, 303);
  assert.equal((await storage(cookie)).status, 401);
  assert.equal((await inbox(cookie)).status, 401);

  await accounts.updateOne({ _id: "admin" }, { $unset: { loginAttempts: "", loginWindowStart: "" } });
  const concurrent = await Promise.all([login(codes[0]), login(codes[0])]);
  assert.deepEqual(concurrent.map((item) => item.status).sort(), [200, 401]);
  const recoveryCookie = concurrent.find((item) => item.status === 200).headers.get("set-cookie").split(";")[0];
  now += 8 * 60 * 60 * 1000;
  assert.equal((await admin(recoveryCookie)).status, 303);

  await accounts.updateOne({ _id: "admin" }, { $unset: { loginAttempts: "", loginWindowStart: "" } });
  const failures = await Promise.all(Array.from({ length: 10 }, () => login(codes[1], "incorrect")));
  assert.equal(failures.filter((item) => item.status === 401).length, 5);
  assert.equal(failures.filter((item) => item.status === 429).length, 5);
  assert.equal((await login(codes[1])).status, 429);
  now += 15 * 60 * 1000 + 1;
  assert.equal((await login(codes[1])).status, 200);
});
