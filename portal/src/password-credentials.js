import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const options = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function validPassword(password) {
  return typeof password === "string" && [...password].length >= 14 && Buffer.byteLength(password) <= 1024;
}

export async function hashPassword(password) {
  if (!validPassword(password)) throw new Error("Password must be at least 14 characters and at most 1024 bytes");
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64, options);
  return { algorithm: "scrypt", N: options.N, r: options.r, p: options.p, salt: salt.toString("base64"), hash: hash.toString("base64") };
}

export async function passwordMatches(password, stored) {
  if (!stored || stored.algorithm !== "scrypt" || stored.N !== options.N || stored.r !== options.r || stored.p !== options.p) {
    throw new Error("Invalid stored password configuration");
  }
  const salt = Buffer.from(stored.salt, "base64");
  const expected = Buffer.from(stored.hash, "base64");
  if (salt.length !== 16 || expected.length !== 64) throw new Error("Invalid stored password hash");
  const actual = await scrypt(password, salt, 64, options);
  return timingSafeEqual(actual, expected);
}
