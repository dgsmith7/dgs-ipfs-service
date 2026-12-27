import { fileURLToPath } from "node:url";
import { join } from "node:path";
import express from "express";
import helmet from "helmet";
import QRCode from "qrcode";
import { createAuthRoutes } from "./auth-routes.js";
import { createInvitationRoutes } from "./invitation-routes.js";
import { createGuestRoutes } from "./guest-routes.js";
import { donationOptions } from "./donations.js";

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const defaultBrandImage = fileURLToPath(new URL("../../public/images/smittys.png", import.meta.url));

export function createApp({
  apiReadyUrl, brandImagePath = defaultBrandImage, fetchImpl = fetch, logger = console,
  isDevelopment = process.env.NODE_ENV === "development", adminAuth, authOrigin, storageMonitor, nodeMonitor,
  invitationRequests, invitationDelivery, invitationTrustProxy = false, guestAuth, guestRegistration, guestDashboard, guestManagement,
  donations = donationOptions(), zelleQr = null,
}) {
  if (invitationRequests && (!adminAuth || !authOrigin)) {
    throw new Error("Invitation requests require administrator authentication");
  }
  if ((guestAuth || guestRegistration) && (!guestAuth || !guestRegistration || !authOrigin)) {
    throw new Error("Guest access requires authentication, registration, and an exact portal origin");
  }
  if (guestDashboard && (!guestAuth || !guestRegistration)) {
    throw new Error("Guest dashboard requires guest authentication and registration");
  }
  if (guestManagement && (!adminAuth || !guestAuth || !guestRegistration)) {
    throw new Error("Guest management requires administrator and guest access");
  }
  if (invitationDelivery && (!adminAuth || !invitationRequests || !guestAuth || !guestRegistration || !guestDashboard)) {
    throw new Error("Invitation delivery requires administrator access, request intake, guest access, and the artist dashboard");
  }
  const readyUrl = new URL(apiReadyUrl);
  if (!["http:", "https:"].includes(readyUrl.protocol) || readyUrl.username || readyUrl.password) {
    throw new Error("API_READY_URL must be an HTTP(S) URL without credentials");
  }
  const identityUrl = new URL("/health/node-info", readyUrl);

  let cached;
  let expiresAt = 0;
  let pending;
  async function readiness() {
    if (cached && Date.now() < expiresAt) return cached;
    if (!pending) {
      pending = (async () => {
        try {
          const response = await fetchImpl(readyUrl, {
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          if (response.status !== 200 || (await response.json()).status !== "ready") {
            logger.warn("API readiness check returned an unexpected response");
            return { status: "unavailable" };
          }
          return { status: "ready" };
        } catch (error) {
          logger.warn("API readiness check failed", error.message);
          return { status: "unavailable" };
        }
      })().then((result) => {
        cached = result;
        expiresAt = Date.now() + 15000;
        return result;
      }).finally(() => { pending = undefined; });
    }
    return pending;
  }

  let cachedIdentity;
  let identityExpiresAt = 0;
  let pendingIdentity;
  async function nodeIdentity() {
    if (cachedIdentity && Date.now() < identityExpiresAt) return cachedIdentity;
    if (!pendingIdentity) {
      pendingIdentity = (async () => {
        try {
          const response = await fetchImpl(identityUrl, {
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          if (!response.ok) throw new Error(`Unexpected identity response: ${response.status}`);
          const data = await response.json();
          if (typeof data.peerId !== "string" || !/^[a-zA-Z0-9]{32,128}$/.test(data.peerId)) {
            throw new Error("Invalid node identity response");
          }
          return { peerId: data.peerId };
        } catch (error) {
          logger.warn("Node identity check failed", error.message);
          return { error: "Node identity unavailable" };
        }
      })().then((result) => {
        cachedIdentity = result;
        identityExpiresAt = Date.now() + 15000;
        return result;
      }).finally(() => { pendingIdentity = undefined; });
    }
    return pendingIdentity;
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: isDevelopment ? null : [] } },
    strictTransportSecurity: isDevelopment ? false : undefined,
  }));
  if (adminAuth) app.use(createAuthRoutes({
    auth: adminAuth, origin: authOrigin, isDevelopment, logger, storageMonitor, nodeMonitor, invitationRequests, invitationDelivery, guestManagement,
  }));
  if (guestAuth) app.use(createGuestRoutes({
    auth: guestAuth, register: guestRegistration, dashboard: guestDashboard,
    origin: authOrigin, isDevelopment, trustProxy: invitationTrustProxy, logger,
  }));
  app.use(createInvitationRoutes({
    requests: invitationRequests, origin: authOrigin, trustProxy: invitationTrustProxy, logger,
  }));
  app.get("/status", async (_req, res) => {
    const result = await readiness();
    res.set("Cache-Control", "no-store").status(result.status === "ready" ? 200 : 503).json(result);
  });
  app.get("/node-identity", async (_req, res) => {
    const result = await nodeIdentity();
    res.set("Cache-Control", "no-store").status(result.peerId ? 200 : 503).json(result);
  });
  app.get("/nodeinfo", (_req, res) => res.sendFile(join(publicDir, "nodeinfo.html")));
  app.get("/donation-options", (_req, res) => res.set("Cache-Control", "no-store")
    .json({ ...donations, zelleQr: Boolean(zelleQr) }));
  app.get("/donation-qr/:method", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.params.method === "zelle" && zelleQr) return res.type("png").send(zelleQr);
    const address = ["bitcoin", "ethereum", "arbitrum"].includes(req.params.method) && donations[req.params.method];
    if (!address) return res.status(404).json({ error: "Donation option unavailable" });
    try {
      const image = await QRCode.toBuffer(address, { type: "png", errorCorrectionLevel: "M", margin: 4, width: 320 });
      return res.type("png").send(image);
    } catch (error) {
      logger.error("Donation QR code generation failed", error);
      return res.status(503).json({ error: "Donation QR code unavailable" });
    }
  });
  app.get("/brand/smittys.png", (_req, res) => res.sendFile(brandImagePath));
  app.use(express.static(publicDir, { index: "index.html" }));
  return app;
}
