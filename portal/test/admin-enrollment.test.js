import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { generate, generateSecret } from "otplib";
import { enrollAdmin, readEncryptionKey } from "../src/admin-enrollment.js";

test("admin enrollment verifies TOTP and stores protected credentials and recovery codes", async () => {
  const secret = generateSecret();
  const code = await generate({ secret });
  const password = "a secure long password";
  const key = randomBytes(32);
  let stored;
  const accounts = { async insertOne(record) { stored = record; } };
  const codes = await enrollAdmin({ accounts, password, secret, code, encryptionKey: key });

  assert.equal(stored._id, "admin");
  assert.equal(stored.ownerId, "admin");
  const derived = scryptSync(password, Buffer.from(stored.password.salt, "base64"), 64, {
    N: stored.password.N, r: stored.password.r, p: stored.password.p, maxmem: 64 * 1024 * 1024,
  });
  assert.equal(derived.toString("base64"), stored.password.hash);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(stored.totp.iv, "base64"));
  decipher.setAAD(Buffer.from("smittys:admin:totp:v1"));
  decipher.setAuthTag(Buffer.from(stored.totp.tag, "base64"));
  assert.equal(Buffer.concat([decipher.update(Buffer.from(stored.totp.ciphertext, "base64")), decipher.final()]).toString(), secret);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  assert.deepEqual(stored.recoveryHashes, codes.map((value) => createHash("sha256").update(value).digest("hex")));
  const serialized = JSON.stringify(stored);
  assert.equal(serialized.includes(password), false);
  assert.equal(serialized.includes(secret), false);
  for (const recoveryCode of codes) assert.equal(serialized.includes(recoveryCode), false);
});

test("invalid setup, duplicate insert and wrong authenticator code fail without success", async () => {
  const secret = generateSecret();
  const validCode = await generate({ secret });
  const wrongCode = validCode === "000000" ? "000001" : "000000";
  let writes = 0;
  const accounts = { async insertOne() { writes++; throw new Error("duplicate administrator"); } };
  const options = { accounts, password: "a secure long password", secret, code: validCode, encryptionKey: randomBytes(32) };
  await assert.rejects(enrollAdmin({ ...options, password: "short" }), /at least 14/);
  await assert.rejects(enrollAdmin({ ...options, code: wrongCode }), /not accepted/);
  assert.equal(writes, 0);
  await assert.rejects(enrollAdmin(options), /duplicate administrator/);
});

test("authentication key requires canonical base64 for 32 bytes", () => {
  const key = randomBytes(32);
  assert.deepEqual(readEncryptionKey(key.toString("base64")), key);
  for (const input of ["", "not-a-key", Buffer.alloc(31).toString("base64")]) {
    assert.throws(() => readEncryptionKey(input), /32-byte key/);
  }
});

test("administrator setup and recovery refuse noninteractive execution", () => {
  for (const args of [[], ["--recover"]]) {
    const result = spawnSync(process.execPath, ["src/setup-admin.js", ...args], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires an interactive terminal/);
  }
});
