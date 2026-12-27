import { createApp } from "./app.js";
import { MongoClient } from "mongodb";
import { createAdminAuth } from "./admin-auth.js";
import { readEncryptionKey } from "./admin-enrollment.js";
import { portalMongoConfig } from "./mongo-config.js";
import { createNodeMonitor, createStorageMonitor } from "./storage-monitor.js";
import { createInvitationRequests } from "./invitation-requests.js";
import { createInvitationMailer } from "./invitation-mail.js";
import { createInvitationDelivery } from "./invitation-delivery.js";
import { createGuestInvitationIssuer } from "./guest-invitations.js";
import { createGuestAuth } from "./guest-auth.js";
import { createGuestRegistration } from "./guest-registration.js";
import { createGuestProvisioner } from "./guest-provisioner.js";
import { createGuestDashboard } from "./guest-dashboard.js";
import { createGuestManagement, createGuestManagementClient } from "./guest-management.js";
import { donationOptions, loadZelleQr } from "./donations.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port");

const enabled = process.env.PORTAL_AUTH_ENABLED ?? "false";
if (!["true", "false"].includes(enabled)) throw new Error("PORTAL_AUTH_ENABLED must be true or false");
const requestsEnabled = process.env.PORTAL_REQUESTS_ENABLED ?? "false";
const guestsEnabled = process.env.PORTAL_GUESTS_ENABLED ?? "false";
const deliveryEnabled = process.env.PORTAL_DELIVERY_ENABLED ?? "false";
const trustProxy = process.env.PORTAL_REQUESTS_TRUST_PROXY ?? "false";
if (!["true", "false"].includes(requestsEnabled)) throw new Error("PORTAL_REQUESTS_ENABLED must be true or false");
if (!["true", "false"].includes(guestsEnabled)) throw new Error("PORTAL_GUESTS_ENABLED must be true or false");
if (!["true", "false"].includes(deliveryEnabled)) throw new Error("PORTAL_DELIVERY_ENABLED must be true or false");
if (!["true", "false"].includes(trustProxy)) throw new Error("PORTAL_REQUESTS_TRUST_PROXY must be true or false");
if (requestsEnabled === "true" && enabled !== "true") throw new Error("Invitation requests require administrator authentication");
if (guestsEnabled === "true" && enabled !== "true") throw new Error("Guest access requires administrator authentication");
if (deliveryEnabled === "true" && (requestsEnabled !== "true" || guestsEnabled !== "true")) {
  throw new Error("Invitation delivery requires invitation requests and guest access");
}
let mongo;
let key;
let adminAuth;
let storageMonitor;
let nodeMonitor;
let invitationRequests;
let invitationMailer;
let invitationDelivery;
let notificationTimer;
let guestAuth;
let guestRegistration;
let guestDashboard;
let guestManagement;
const apiReadyUrl = process.env.API_READY_URL ?? "http://app:3000/health/ready";
const isDevelopment = process.env.NODE_ENV === "development";
const donations = donationOptions(process.env);
const zelleQr = await loadZelleQr(process.env.PORTAL_DONATION_ZELLE_QR_ENABLED);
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
    nodeMonitor = createNodeMonitor({ apiReadyUrl, token: process.env.PORTAL_MONITOR_TOKEN });
  } else {
    console.warn("Administrator storage monitoring is not configured");
  }
  if (requestsEnabled === "true") {
    invitationMailer = createInvitationMailer();
    const requests = db.collection("invitation_requests");
    await requests.createIndex({ notification: 1, createdAt: 1, _id: 1 });
    invitationRequests = createInvitationRequests({
      requests, guests: db.collection("guest_accounts"), sendNotification: () => invitationMailer.send(), logger: console,
    });
  }
  if (guestsEnabled === "true") {
    const provisionToken = process.env.PORTAL_GUEST_PROVISION_TOKEN;
    const dashboardToken = process.env.PORTAL_GUEST_DASHBOARD_TOKEN;
    const managementToken = process.env.PORTAL_GUEST_MANAGEMENT_TOKEN;
    const configuredTokens = [provisionToken, dashboardToken, managementToken, process.env.PORTAL_MONITOR_TOKEN].filter(Boolean);
    if (new Set(configuredTokens).size !== configuredTokens.length) {
      throw new Error("Guest provisioning, dashboard, management, and monitoring credentials must be separate");
    }
    const maxUploadBytes = Number(process.env.PORTAL_MAX_UPLOAD_BYTES ?? "100000000");
    const provisionGuest = createGuestProvisioner({ apiReadyUrl, token: provisionToken });
    guestDashboard = createGuestDashboard({
      apiReadyUrl, token: dashboardToken, isDevelopment,
      portalOrigin: process.env.PORTAL_AUTH_ORIGIN, publicApiOrigin: process.env.PORTAL_PUBLIC_API_ORIGIN,
      gatewayOrigin: process.env.PORTAL_PREVIEW_ORIGIN, maxUploadBytes,
    });
    const guests = db.collection("guest_accounts");
    guestAuth = await createGuestAuth({ guests, sessions });
    guestRegistration = await createGuestRegistration({ guests, provisionGuest });
    guestManagement = createGuestManagement({
      guests, api: createGuestManagementClient({ apiReadyUrl, token: managementToken }),
    });
    if (deliveryEnabled === "true") {
      const requests = db.collection("invitation_requests");
      const issueInvitation = await createGuestInvitationIssuer({ requests, guests });
      invitationDelivery = createInvitationDelivery({
        requests, guests, issueInvitation, logger: console,
        sendInvitation: (invitation) => invitationMailer.sendGuestInvitation(invitation, {
          origin: process.env.PORTAL_AUTH_ORIGIN, isDevelopment,
        }),
      });
    }
  }
}
const app = createApp({
  apiReadyUrl,
  brandImagePath: process.env.BRAND_IMAGE_PATH,
  adminAuth,
  storageMonitor,
  nodeMonitor,
  invitationRequests,
  invitationDelivery,
  guestAuth,
  guestRegistration,
  guestDashboard,
  guestManagement,
  donations,
  zelleQr,
  invitationTrustProxy: trustProxy === "true",
  authOrigin: process.env.PORTAL_AUTH_ORIGIN,
});
const host = isDevelopment ? "127.0.0.1" : "0.0.0.0";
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
