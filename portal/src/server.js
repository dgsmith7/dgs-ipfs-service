import { createApp } from "./app.js";
import { MongoClient } from "mongodb";
import { createAdminAuth } from "./admin-auth.js";
import { readEncryptionKey } from "./admin-enrollment.js";
import { portalMongoConfig } from "./mongo-config.js";
import { createStorageMonitor } from "./storage-monitor.js";
import { createInvitationRequests } from "./invitation-requests.js";
import { createInvitationMailer } from "./invitation-mail.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port");

const enabled = process.env.PORTAL_AUTH_ENABLED ?? "false";
if (!["true", "false"].includes(enabled)) throw new Error("PORTAL_AUTH_ENABLED must be true or false");
const requestsEnabled = process.env.PORTAL_REQUESTS_ENABLED ?? "false";
const trustProxy = process.env.PORTAL_REQUESTS_TRUST_PROXY ?? "false";
if (!["true", "false"].includes(requestsEnabled)) throw new Error("PORTAL_REQUESTS_ENABLED must be true or false");
if (!["true", "false"].includes(trustProxy)) throw new Error("PORTAL_REQUESTS_TRUST_PROXY must be true or false");
if (requestsEnabled === "true" && enabled !== "true") throw new Error("Invitation requests require administrator authentication");
let mongo;
let key;
let adminAuth;
let storageMonitor;
let invitationRequests;
let invitationMailer;
let notificationTimer;
const apiReadyUrl = process.env.API_READY_URL ?? "http://app:3000/health/ready";
if (enabled === "true") {
  key = readEncryptionKey(process.env.PORTAL_AUTH_KEY);
  const { database, uri, options } = portalMongoConfig();
  mongo = new MongoClient(uri, options);
  await mongo.connect();
  const db = mongo.db(database);
  const sessions = db.collection("sessions");
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  adminAuth = createAdminAuth({ accounts: db.collection("accounts"), sessions, encryptionKey: key });
  if (process.env.PORTAL_MONITOR_TOKEN) {
    storageMonitor = createStorageMonitor({ apiReadyUrl, token: process.env.PORTAL_MONITOR_TOKEN });
  } else {
    console.warn("Administrator storage monitoring is not configured");
  }
  if (requestsEnabled === "true") {
    invitationMailer = createInvitationMailer();
    const requests = db.collection("invitation_requests");
    await requests.createIndex({ notification: 1, createdAt: 1, _id: 1 });
    invitationRequests = createInvitationRequests({
      requests, sendNotification: () => invitationMailer.send(), logger: console,
    });
  }
}
const app = createApp({
  apiReadyUrl,
  brandImagePath: process.env.BRAND_IMAGE_PATH,
  adminAuth,
  storageMonitor,
  invitationRequests,
  invitationTrustProxy: trustProxy === "true",
  authOrigin: process.env.PORTAL_AUTH_ORIGIN,
});
const host = process.env.NODE_ENV === "development" ? "127.0.0.1" : "0.0.0.0";
const server = app.listen(port, host, () => console.log(`Portal listening on ${host}:${port}`));
if (invitationRequests) {
  invitationRequests.triggerNotifications();
  notificationTimer = setInterval(() => invitationRequests.triggerNotifications(), 60000);
  notificationTimer.unref();
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    clearInterval(notificationTimer);
    server.close(async () => {
      invitationMailer?.close();
      await mongo?.close();
      key?.fill(0);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  });
}
