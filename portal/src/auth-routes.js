import { Router, json } from "express";
import { fileURLToPath } from "node:url";
import { InvitationRequestError } from "./invitation-requests.js";

const adminPage = fileURLToPath(new URL("../private/admin.html", import.meta.url));

export function validateAuthOrigin(origin, isDevelopment) {
  const parsed = new URL(origin);
  if (parsed.origin !== origin || parsed.username || parsed.password ||
      (parsed.protocol !== "https:" &&
       !(isDevelopment && parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname)))) {
    throw new Error("PORTAL_AUTH_ORIGIN must be the exact HTTPS portal origin (or a local HTTP origin in development)");
  }
}

export function createAuthRoutes({ auth, origin, isDevelopment, logger, storageMonitor, invitationRequests }) {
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
  router.get("/admin/invitation-requests", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.status(401).json({ error: "Administrator session required" });
      if (!invitationRequests) return res.status(503).json({ error: "Invitation requests are not configured" });
      return res.json({ requests: await invitationRequests.list() });
    } catch (error) {
      logger.error("Invitation inbox unavailable", error);
      return res.status(503).json({ error: "Invitation inbox unavailable" });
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
