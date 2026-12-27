import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { MongoClient } from "mongodb";
import { generateSecret, generateURI } from "otplib";
import qrcode from "qrcode-terminal";
import { enrollAdmin, recoverAdmin, readEncryptionKey } from "./admin-enrollment.js";
import { portalMongoConfig } from "./mongo-config.js";

function required(name) {
  if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
  return process.env[name];
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  throw new Error("Administrator setup requires an interactive terminal");
}
if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--recover")) {
  throw new Error("Usage: node src/setup-admin.js [--recover]");
}
const recovery = process.argv[2] === "--recover";

const key = readEncryptionKey(required("PORTAL_AUTH_KEY"));
const { database, uri, options } = portalMongoConfig();
const mongo = new MongoClient(uri, options);

const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
const rl = createInterface({ input: process.stdin, output, terminal: true });
const abort = new AbortController();
rl.on("SIGINT", () => abort.abort());
async function promptSecret(label) {
  process.stdout.write(label);
  try {
    return await rl.question("", { signal: abort.signal });
  } finally {
    process.stdout.write("\n");
  }
}

try {
  await mongo.connect();
  const accounts = mongo.db(database).collection("accounts");
  const existing = await accounts.findOne({ _id: "admin" }, { projection: { _id: 1, status: 1 } });
  if (!recovery && existing) {
    throw new Error("Administrator already exists; setup will not overwrite it");
  }
  if (recovery && (!existing || existing.status !== "active")) {
    throw new Error("Active administrator not found; recovery will not create or enable an account");
  }
  if (recovery) {
    console.log("Recovery replaces the password, authenticator, and backup codes and invalidates all portal sessions.");
    console.log("Stop all portal instances first. Run this command and restart only with the updated portal version.");
    console.log("Use the existing authentication key in a private terminal.");
    if (await promptSecret("Type RECOVER to continue (input hidden): ") !== "RECOVER") {
      throw new Error("Administrator recovery cancelled");
    }
  }
  console.log(`${recovery ? "Recover" : "Set up"} the administrator in a private terminal. Input will not be echoed.`);
  const password = await promptSecret("New password (at least 14 characters): ");
  const confirmation = await promptSecret("Confirm password: ");
  if (password !== confirmation) throw new Error("Passwords do not match");
  if ([...password].length < 14 || Buffer.byteLength(password) > 1024) {
    throw new Error("Password must be at least 14 characters and at most 1024 bytes");
  }
  const secret = generateSecret();
  const uri = generateURI({ issuer: "Smitty's IPFS", label: "admin", secret });
  console.log("\nScan this QR code with your authenticator app:");
  qrcode.generate(uri, { small: true });
  console.log(`Manual setup key: ${secret}`);
  const code = await promptSecret("Current six-digit authenticator code: ");
  const save = recovery ? recoverAdmin : enrollAdmin;
  const recoveryCodes = await save({ accounts, password, secret, code, encryptionKey: key });
  console.log(`\nAdministrator ${recovery ? "recovered" : "created"}. Save these single-use recovery codes somewhere secure; they will not be shown again:`);
  for (const recoveryCode of recoveryCodes) console.log(recoveryCode);
  console.log("\nKeep the authentication key and recovery codes securely backed up.");
} finally {
  rl.close();
  await mongo.close();
  key.fill(0);
}
