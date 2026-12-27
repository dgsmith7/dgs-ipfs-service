import { Router, json } from "express";
import { fileURLToPath } from "node:url";
import { InvitationRequestError } from "./invitation-requests.js";
import { InvitationDeliveryError } from "./invitation-delivery.js";
import { GuestManagementError } from "./guest-management.js";

const adminPage = fileURLToPath(new URL("../private/admin.html", import.meta.url));

export function validateAuthOrigin(origin, isDevelopment) {
  const parsed = new URL(origin);
  if (parsed.origin !== origin || parsed.username || parsed.password ||
      (parsed.protocol !== "https:" &&
       !(isDevelopment && parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname)))) {
    throw new Error("PORTAL_AUTH_ORIGIN must be the exact HTTPS portal origin (or a local HTTP origin in development)");
  }
}

export function createAuthRoutes({ auth, origin, isDevelopment, logger, storageMonitor, nodeMonitor, invitationRequests, invitationDelivery, guestManagement }) {
  validateAuthOrigin(origin, isDevelopment);
  const cookieName = isDevelopment ? "smitty_session" : "__Host-smitty_session";
  const cookieOptions = { httpOnly: true, secure: !isDevelopment, sameSite: "strict", path: "/" };
  const router = Router();

  function getToken(req) {
    const matches = (req.get("cookie") || "").split(";").map((part) => part.trim())
      .filter((part) => part.startsWith(`${cookieName}=`));
    if (matches.length !== 1) return null;
    return matches[0].slice(cookieName.length + 1);
  }
  function sameOrigin(req, res, next) {
    if (req.get("origin") !== origin) return res.status(403).json({ error: "Origin not allowed" });
    next();
  }
  function requireJson(req, res, next) {
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON required" });
    next();
  }

  router.use(["/auth", "/admin"], (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post("/auth/login", sameOrigin, requireJson, json({ limit: "4kb" }), async (req, res) => {
    try {
      const { password, factor } = req.body ?? {};
      const result = await auth.login(password, factor);
      if (result.status === "unavailable") return res.status(429).json({ error: "Login unavailable; try again later" });
      if (result.status !== "ok") return res.status(401).json({ error: "Invalid credentials" });
      res.cookie(cookieName, result.token, { ...cookieOptions, expires: result.expiresAt });
      return res.json({ status: "ok" });
    } catch (error) {
      logger.error("Administrator login failed", error);
      return res.status(503).json({ error: "Login unavailable" });
    }
  });
  router.post("/auth/logout", sameOrigin, async (req, res) => {
    try {
      await auth.logout(getToken(req));
      res.clearCookie(cookieName, cookieOptions);
      return res.json({ status: "ok" });
    } catch (error) {
      logger.error("Administrator logout failed", error);
      return res.status(503).json({ error: "Logout unavailable" });
    }
  });
  router.get("/admin/storage", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!storageMonitor) return res.status(503).json({ error: "Storage monitoring is not configured" });
      return res.json(await storageMonitor());
    } catch (error) {
      logger.error("Administrator storage monitoring failed", error);
      return res.status(503).json({ error: "Storage monitoring unavailable" });
    }
  });
  router.get("/admin/node", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!nodeMonitor) return res.status(503).json({ error: "Node monitoring is not configured" });
      return res.json(await nodeMonitor());
    } catch (error) {
      logger.error("Administrator node monitoring failed", error);
      return res.status(503).json({ error: "Node monitoring unavailable" });
    }
  });
  function managementError(error, res) {
    if (error instanceof GuestManagementError) return res.status(error.status).json({ error: error.message });
    logger.error("Guest management operation failed", error);
    return res.status(503).json({ error: "The change could not be confirmed. Refresh and retry." });
  }
  router.get("/admin/guests", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!guestManagement) return res.status(503).json({ error: "Guest management is not configured" });
      return res.json(await guestManagement.list(req.query.before));
    } catch (error) { return managementError(error, res); }
  });
  router.put("/admin/guests/:ownerId/access", sameOrigin, requireJson, json({ limit: "4kb" }), async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!guestManagement) return res.status(503).json({ error: "Guest management is not configured" });
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
          Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, "action")) {
        return res.status(400).json({ error: "Invalid guest access request" });
      }
      await guestManagement.changeAccess(req.params.ownerId, req.body.action);
      return res.status(204).end();
    } catch (error) { return managementError(error, res); }
  });
  router.put("/admin/guests/:ownerId/quota", sameOrigin, requireJson, json({ limit: "4kb" }), async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!guestManagement) return res.status(503).json({ error: "Guest management is not configured" });
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
          Object.keys(req.body).length !== 2 ||
          !Object.hasOwn(req.body, "expectedBytes") || !Object.hasOwn(req.body, "capacityBytes")) {
        return res.status(400).json({ error: "Invalid guest quota request" });
      }
      await guestManagement.changeQuota(req.params.ownerId, req.body.expectedBytes, req.body.capacityBytes);
      return res.status(204).end();
    } catch (error) { return managementError(error, res); }
  });
  router.use("/admin/guests", (error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request is too large" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request" });
    next(error);
  });
  router.get("/admin/invitation-requests", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationRequests) return res.status(503).json({ error: "Invitation requests are not configured" });
      return res.json({ requests: await invitationRequests.list(), deliveryEnabled: Boolean(invitationDelivery) });
    } catch (error) {
      logger.error("Invitation inbox unavailable", error);
      return res.status(503).json({ error: "Invitation inbox unavailable" });
    }
  });
  router.post("/admin/invitation-requests/:id/approve", sameOrigin, requireJson, json({ limit: "12kb" }), async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationRequests || !invitationDelivery) return res.status(503).json({ error: "Invitation approval is not enabled" });
      const value = req.body;
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).length !== 2 || typeof value.email !== "string" ||
          typeof value.message !== "string" || value.message.length > 2000) {
        return res.status(400).json({ error: "Invalid approval details" });
      }
      if (!await invitationRequests.approve(req.params.id, value)) return res.status(404).json({ error: "Request not found" });
      return res.status(204).end();
    } catch (error) {
      if (error instanceof InvitationRequestError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation approval failed");
      return res.status(503).json({ error: "Approval could not be confirmed; refresh the inbox" });
    }
  }, (error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request is too large" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request" });
    next(error);
  });
  router.post("/admin/invitation-requests/:id/send", sameOrigin, async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationDelivery) return res.status(503).json({ error: "Invitation delivery is not enabled" });
      return res.json(await invitationDelivery.send(req.params.id));
    } catch (error) {
      if (error instanceof InvitationDeliveryError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation delivery state could not be confirmed");
      return res.status(503).json({ error: "Delivery could not be confirmed; refresh the inbox before taking action" });
    }
  });
  router.post("/admin/invitation-requests/:id/cancel", sameOrigin, async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationDelivery) return res.status(503).json({ error: "Invitation delivery is not enabled" });
      return res.json(await invitationDelivery.cancel(req.params.id));
    } catch (error) {
      if (error instanceof InvitationDeliveryError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation cancellation state could not be confirmed");
      return res.status(503).json({ error: "Cancellation could not be confirmed; refresh and retry." });
    }
  });
  router.put("/admin/invitation-requests/:id/draft", sameOrigin, requireJson, json({ limit: "12kb" }), async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationRequests) return res.status(503).json({ error: "Invitation requests are not configured" });
      if (!await invitationRequests.saveDraft(req.params.id, req.body)) return res.status(404).json({ error: "Request not found" });
      return res.status(204).end();
    } catch (error) {
      if (error instanceof InvitationRequestError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation draft could not be saved", error);
      return res.status(503).json({ error: "Invitation draft unavailable" });
    }
  }, (error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request is too large" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request" });
    next(error);
  });
  router.delete("/admin/invitation-requests/:id", sameOrigin, async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationRequests) return res.status(503).json({ error: "Invitation requests are not configured" });
      if (!await invitationRequests.remove(req.params.id)) return res.status(404).json({ error: "Request not found" });
      return res.status(204).end();
    } catch (error) {
      if (error instanceof InvitationRequestError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation request deletion failed", error);
      return res.status(503).json({ error: "Invitation request deletion unavailable" });
    }
  });
  router.get("/admin", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.redirect(303, "/login.html");
      return res.sendFile(adminPage);
    } catch (error) {
      logger.error("Administrator session check failed", error);
      return res.status(503).send("Administrator access is unavailable.");
    }
  });
  return router;
}
