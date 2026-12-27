import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { verify } from "otplib";
import { passwordMatches } from "./password-credentials.js";

const windowMs = 15 * 60 * 1000;
const sessionMs = 8 * 60 * 60 * 1000;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function decryptSecret(totp, key) {
  if (!totp || totp.algorithm !== "aes-256-gcm") throw new Error("Invalid stored authenticator configuration");
  const iv = Buffer.from(totp.iv, "base64");
  const tag = Buffer.from(totp.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid stored authenticator data");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from("smittys:admin:totp:v1"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(totp.ciphertext, "base64")), decipher.final()]).toString("utf8");
}

export function createAdminAuth({ accounts, sessions, encryptionKey, clock = Date.now }) {
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw new Error("Invalid authentication encryption key");

  async function login(password, factor) {
    const now = new Date(clock());
    const cutoff = new Date(now.getTime() - windowMs);
    const expired = { $lte: [{ $ifNull: ["$loginWindowStart", new Date(0)] }, cutoff] };
    const account = await accounts.findOneAndUpdate({
      _id: "admin",
      status: "active",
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
    if (!account) return { status: "unavailable" };
    if (typeof password !== "string" || Buffer.byteLength(password) > 1024 ||
        typeof factor !== "string" || factor.length > 64 ||
        !await passwordMatches(password, account.password)) return { status: "invalid" };

    let update;
    if (/^\d{6}$/.test(factor)) {
      const result = await verify({ secret: decryptSecret(account.totp, encryptionKey), token: factor, epoch: Math.floor(clock() / 1000) });
      if (!result.valid || !Number.isSafeInteger(result.timeStep)) return { status: "invalid" };
      update = await accounts.updateOne({
        _id: "admin",
        status: "active",
        credentialVersion: account.credentialVersion ?? null,
        $or: [{ lastTotpStep: { $lt: result.timeStep } }, { lastTotpStep: { $exists: false } }],
      }, { $set: { lastTotpStep: result.timeStep } });
    } else if (/^[0-9a-f]{32}$/.test(factor)) {
      const hash = digest(factor);
      update = await accounts.updateOne({
        _id: "admin", status: "active", credentialVersion: account.credentialVersion ?? null, recoveryHashes: hash,
      }, { $pull: { recoveryHashes: hash } });
    } else {
      return { status: "invalid" };
    }
    if (update.modifiedCount !== 1) return { status: "invalid" };

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(clock() + sessionMs);
    await sessions.insertOne({
      _id: digest(token), ownerId: "admin", credentialVersion: account.credentialVersion ?? null, expiresAt,
    });
    const active = await accounts.findOne({
      _id: "admin", status: "active", credentialVersion: account.credentialVersion ?? null,
    }, { projection: { _id: 1 } });
    if (!active) {
      await sessions.deleteOne({ _id: digest(token) });
      return { status: "invalid" };
    }
    return { status: "ok", token, expiresAt };
  }

  async function session(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const stored = await sessions.findOne({ _id: digest(token), ownerId: "admin", expiresAt: { $gt: new Date(clock()) } });
    if (!stored) return null;
    const active = await accounts.findOne({
      _id: "admin", status: "active", credentialVersion: stored.credentialVersion ?? null,
    }, { projection: { _id: 1 } });
    return active ? stored : null;
  }

  async function logout(token) {
    if (typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token)) {
      await sessions.deleteOne({ _id: digest(token) });
    }
  }

  return { login, session, logout };
}
