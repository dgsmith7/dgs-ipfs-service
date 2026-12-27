import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { createGuestRegistration } from "../src/guest-registration.js";
import { passwordMatches } from "../src/password-credentials.js";

test("approved guest registration is single-use and recovers safely from provisioning failures", {
  skip: !process.env.TEST_MONGO_URI, timeout: 15000,
}, async (t) => {
  const uri = process.env.TEST_MONGO_URI;
  if (!["127.0.0.1", "localhost"].includes(new URL(uri).hostname)) throw new Error("Test MongoDB must be isolated and local");
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`copilot_portal_test_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const guests = db.collection("guest_accounts");
  let now = Date.now();
  const password = "a secure guest password";
  const createInvite = async (overrides = {}) => {
    const token = randomBytes(32).toString("base64url");
    const ownerId = `guest_${randomUUID()}`;
    await guests.insertOne({
      _id: ownerId, ownerId, email: `${ownerId}@example.test`, approvalRequestId: randomBytes(12).toString("hex"),
      approvedAt: new Date(now), invitationIssuedAt: new Date(now),
      invitationExpiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
      invitationHash: createHash("sha256").update(token).digest("hex"), status: "invited",
      ...overrides,
    });
    return { token, ownerId };
  };
  let attempts = 0;
  let fail = true;
  const register = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) {
      attempts++;
      if (fail) { fail = false; throw new Error("connection interrupted after API operation"); }
      return { ownerId, capacityBytes: 250000000 };
    },
  });
  const invite = await createInvite();
  await assert.rejects(register(invite.token, "too short"), { code: "invalid_password" });
  await assert.rejects(register(randomBytes(32).toString("base64url"), password), { code: "invalid_invitation" });
  assert.equal(attempts, 0);
  await assert.rejects(register(invite.token, password), /connection interrupted/);
  let guest = await guests.findOne({ _id: invite.ownerId });
  assert.equal(guest.status, "provisioning");
  assert.equal(JSON.stringify(guest).includes(password), false);
  assert.equal(JSON.stringify(guest).includes(invite.token), false);
  await assert.rejects(register(invite.token, "a different guest password"), { code: "invalid_invitation" });
  assert.equal(attempts, 1);
  assert.deepEqual(await register(invite.token, password), { ownerId: invite.ownerId, capacityBytes: 250000000 });
  guest = await guests.findOne({ _id: invite.ownerId });
  assert.equal(guest.status, "active");
  assert.equal(guest.invitationHash, undefined);
  assert.equal(await passwordMatches(password, guest.password), true);
  await assert.rejects(register(invite.token, password), { code: "invalid_invitation" });
  assert.equal(attempts, 2);

  for (const overrides of [
    { approvedAt: undefined },
    { invitationIssuedAt: undefined },
    { invitationIssuedAt: new Date(now + 1000) },
    { approvedAt: new Date(now - 1000), invitationIssuedAt: new Date(now - 2000) },
    { invitationExpiresAt: new Date(now) },
    { invitationExpiresAt: new Date(now + 8 * 24 * 60 * 60 * 1000) },
    { status: "disabled" },
    { approvalRequestId: "not-an-approved-request" },
  ]) {
    const invalid = await createInvite(overrides);
    await assert.rejects(register(invalid.token, password), { code: "invalid_invitation" });
  }
  assert.equal(attempts, 2);

  const racingInvite = await createInvite();
  const racing = await Promise.allSettled([
    register(racingInvite.token, password),
    register(racingInvite.token, "another secure guest password"),
  ]);
  assert.equal(racing.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(racing.find((result) => result.status === "rejected").reason.code, "invalid_invitation");
  assert.equal((await guests.findOne({ _id: racingInvite.ownerId })).status, "active");

  const expiring = await createInvite({ invitationExpiresAt: new Date(now + 1000) });
  const slowRegister = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) {
      now += 1000;
      return { ownerId, capacityBytes: 250000000 };
    },
  });
  await assert.rejects(slowRegister(expiring.token, password), { code: "invalid_invitation" });
  assert.equal((await guests.findOne({ _id: expiring.ownerId })).status, "provisioning");
  await assert.rejects(register(expiring.token, password), { code: "invalid_invitation" });

  const revoked = await createInvite();
  const revokedRegister = await createGuestRegistration({
    guests, clock: () => now,
    async provisionGuest(ownerId) {
      await guests.updateOne({ _id: ownerId }, { $set: { status: "revoked" } });
      return { ownerId, capacityBytes: 250000000 };
    },
  });
  await assert.rejects(revokedRegister(revoked.token, password), { code: "invalid_invitation" });
  assert.equal((await guests.findOne({ _id: revoked.ownerId })).status, "revoked");
});
