import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { verify } from "otplib";
import { decryptSecret } from "./admin-auth.js";
import { hashPassword, validPassword } from "./password-credentials.js";

export function readEncryptionKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error("PORTAL_AUTH_KEY must be a base64-encoded 32-byte key");
  }
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value) {
    throw new Error("PORTAL_AUTH_KEY must be a base64-encoded 32-byte key");
  }
  return key;
}

async function prepareCredentials({ password, secret, code, encryptionKey }) {
  if (!validPassword(password)) {
    throw new Error("Password must be at least 14 characters and at most 1024 bytes");
  }
  if (typeof secret !== "string" || !/^[A-Z2-7]+$/.test(secret) ||
      typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new Error("Invalid authenticator enrollment");
  }
  const result = await verify({ secret, token: code });
  if (!result.valid || !Number.isSafeInteger(result.timeStep)) throw new Error("Authenticator code was not accepted");
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) {
    throw new Error("Invalid authentication encryption key");
  }

  const passwordHash = await hashPassword(password);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  cipher.setAAD(Buffer.from("smittys:admin:totp:v1"));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(16).toString("hex"));
  const recoveryHashes = recoveryCodes.map((value) => createHash("sha256").update(value).digest("hex"));
  return {
    password: passwordHash,
    totp: { algorithm: "aes-256-gcm", iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") },
    lastTotpStep: result.timeStep,
    recoveryHashes,
    recoveryCodes,
  };
}

export async function enrollAdmin({ accounts, password, secret, code, encryptionKey }) {
  const { recoveryCodes, ...credentials } = await prepareCredentials({ password, secret, code, encryptionKey });
  await accounts.insertOne({
    _id: "admin",
    ownerId: "admin",
    status: "active",
    ...credentials,
    createdAt: new Date(),
  });
  return recoveryCodes;
}

export async function recoverAdmin({ accounts, password, secret, code, encryptionKey }) {
  const account = await accounts.findOne({ _id: "admin", status: "active" });
  if (!account) throw new Error("Active administrator not found; recovery will not create or enable an account");
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw new Error("Invalid authentication encryption key");
  try {
    decryptSecret(account.totp, encryptionKey);
  } catch (error) {
    throw new Error("Authentication key does not unlock the existing administrator; recovery stopped", { cause: error });
  }
  const { recoveryCodes, ...credentials } = await prepareCredentials({ password, secret, code, encryptionKey });
  const result = await accounts.updateOne({
    _id: "admin", status: "active", credentialVersion: account.credentialVersion ?? null,
  }, {
    $set: { ...credentials, credentialVersion: randomBytes(32).toString("hex"), credentialsChangedAt: new Date() },
    $unset: { loginAttempts: "", loginWindowStart: "" },
  });
  if (result.matchedCount !== 1) throw new Error("Administrator changed during recovery; no credentials were replaced");
  return recoveryCodes;
}
