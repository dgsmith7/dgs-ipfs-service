import { createHash, randomBytes } from "node:crypto";
import { validInvitationEmail } from "./invitation-requests.js";
import { hashPassword, passwordMatches } from "./password-credentials.js";
import { isGuestOwnerId } from "./guest-provisioner.js";

const windowMs = 15 * 60 * 1000;
const sessionMs = 8 * 60 * 60 * 1000;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export async function ensureGuestIndexes(guests) {
  await guests.createIndex({ emailKey: 1 }, { unique: true, partialFilterExpression: { emailKey: { $type: "string" } } });
  await guests.createIndex({ invitationHash: 1 }, { unique: true, partialFilterExpression: { invitationHash: { $type: "string" } } });
  await guests.createIndex({ approvalRequestId: 1 }, { unique: true, partialFilterExpression: { approvalRequestId: { $type: "string" } } });
}

export async function createGuestAuth({ guests, sessions, clock = Date.now }) {
  await ensureGuestIndexes(guests);
  const dummyPassword = await hashPassword(randomBytes(32).toString("base64url"));

  async function login(email, password) {
    const now = new Date(clock());
    const cutoff = new Date(now.getTime() - windowMs);
    const validInput = typeof email === "string" && validInvitationEmail(email.trim()) &&
      typeof password === "string" && Buffer.byteLength(password) <= 1024;
    let account;
    if (validInput) {
      const expired = { $lte: [{ $ifNull: ["$loginWindowStart", new Date(0)] }, cutoff] };
      account = await guests.findOneAndUpdate({
        emailKey: email.trim().toLowerCase(), status: "active",
        $or: [
          { loginWindowStart: { $exists: false } },
          { loginWindowStart: { $lte: cutoff } },
          { loginAttempts: { $lt: 5 } },
        ],
      }, [{
        $set: {
          loginWindowStart: { $cond: [expired, now, "$loginWindowStart"] },
          loginAttempts: { $cond: [expired, 1, { $add: [{ $ifNull: ["$loginAttempts", 0] }, 1] }] },
        },
      }], { returnDocument: "after" });
    }
    const matches = await passwordMatches(validInput ? password : "", account?.password ?? dummyPassword);
    if (!account || !matches || !isGuestOwnerId(account._id) || account.ownerId !== account._id ||
        typeof account.credentialVersion !== "string" || !/^[a-f0-9]{64}$/.test(account.credentialVersion)) {
      return { status: "invalid" };
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(clock() + sessionMs);
    await sessions.insertOne({
      _id: digest(token), kind: "guest", ownerId: account._id, credentialVersion: account.credentialVersion, expiresAt,
    });
    const active = await guests.findOne({
      _id: account._id, status: "active", credentialVersion: account.credentialVersion,
    }, { projection: { _id: 1 } });
    if (!active) {
      await sessions.deleteOne({ _id: digest(token), kind: "guest" });
      return { status: "invalid" };
    }
    return { status: "ok", token, expiresAt };
  }

  async function session(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const stored = await sessions.findOne({ _id: digest(token), kind: "guest", expiresAt: { $gt: new Date(clock()) } });
    if (!stored || !isGuestOwnerId(stored.ownerId) ||
        typeof stored.credentialVersion !== "string" || !/^[a-f0-9]{64}$/.test(stored.credentialVersion)) return null;
    const guest = await guests.findOne({
      _id: stored.ownerId, status: "active", credentialVersion: stored.credentialVersion,
    }, { projection: { _id: 1, email: 1 } });
    return guest ? { ownerId: guest._id, email: guest.email } : null;
  }

  async function logout(token) {
    if (typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token)) {
      await sessions.deleteOne({ _id: digest(token), kind: "guest" });
    }
  }

  return { login, session, logout };
}
