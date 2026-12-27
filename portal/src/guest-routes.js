import { Router, json } from "express";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { validateAuthOrigin } from "./auth-routes.js";
import { createRequestLimiter } from "./invitation-requests.js";
import { GuestRegistrationError } from "./guest-registration.js";
import { GuestDashboardError } from "./guest-dashboard.js";

const guestPage = fileURLToPath(new URL("../private/guest.html", import.meta.url));

export function createGuestRoutes({ auth, register, dashboard, origin, isDevelopment, trustProxy, logger }) {
  validateAuthOrigin(origin, isDevelopment);
  const router = Router();
  const cookieName = isDevelopment ? "smitty_guest_session" : "__Host-smitty_guest_session";
  const cookieOptions = { httpOnly: true, secure: !isDevelopment, sameSite: "strict", path: "/" };
  const allowLogin = createRequestLimiter({ windowMs: 15 * 60 * 1000, perClient: 10, totalLimit: 100 });
  const allowRegistration = createRequestLimiter({ windowMs: 15 * 60 * 1000, perClient: 10, totalLimit: 100 });

  function getToken(req) {
    const matches = (req.get("cookie") || "").split(";").map((part) => part.trim())
      .filter((part) => part.startsWith(`${cookieName}=`));
    return matches.length === 1 ? matches[0].slice(cookieName.length + 1) : null;
  }
  function sameOrigin(req, res, next) {
    if (req.get("origin") !== origin) return res.status(403).json({ error: "Origin not allowed" });
    next();
  }
  function limited(allow) {
    return (req, res, next) => {
      const address = trustProxy ? req.get("X-Portal-Client-IP") : req.socket.remoteAddress;
      if (!address || !isIP(address)) {
        logger.error("Guest authentication client address unavailable");
        return res.status(503).json({ error: "Guest access is unavailable" });
      }
      if (!allow(address)) {
        res.set("Retry-After", "900");
        return res.status(429).json({ error: "Too many attempts; try again later" });
      }
      next();
    };
  }
  function requireJson(req, res, next) {
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON required" });
    next();
  }
  async function requireDashboard(req, res, next) {
    try {
      const guest = await auth.session(getToken(req));
      if (!guest) return res.status(401).json({ error: "Guest session required" });
      if (!dashboard) return res.status(503).json({ error: "Artist dashboard is not configured" });
      req.guest = guest;
      next();
    } catch {
      logger.error("Guest dashboard session check failed");
      return res.status(503).json({ error: "Artist dashboard unavailable" });
    }
  }
  function dashboardError(error, res) {
    if (error instanceof GuestDashboardError) return res.status(error.status).json({ error: error.message });
    logger.error("Guest dashboard operation failed");
    return res.status(503).json({ error: "The operation could not be confirmed. Check your account before retrying." });
  }
  router.use("/guest", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post("/guest/register", sameOrigin, limited(allowRegistration), requireJson, json({ limit: "4kb" }), async (req, res) => {
    try {
      await register(req.body?.invitation, req.body?.password);
      return res.status(201).json({ status: "registered" });
    } catch (error) {
      if (error instanceof GuestRegistrationError) {
        return res.status(error.code === "email_in_use" ? 409 : 400).json({ error: error.message });
      }
      logger.error("Guest registration failed", error);
      return res.status(503).json({ error: "Registration unavailable; retry with the same invitation and password" });
    }
  });
  router.post("/guest/login", sameOrigin, limited(allowLogin), requireJson, json({ limit: "4kb" }), async (req, res) => {
    try {
      const result = await auth.login(req.body?.email, req.body?.password);
      if (result.status !== "ok") return res.status(401).json({ error: "Invalid credentials or login unavailable" });
      res.cookie(cookieName, result.token, { ...cookieOptions, expires: result.expiresAt });
      return res.json({ status: "ok" });
    } catch (error) {
      logger.error("Guest login failed", error);
      return res.status(503).json({ error: "Guest login unavailable" });
    }
  });
  router.post("/guest/logout", sameOrigin, async (req, res) => {
    try {
      await auth.logout(getToken(req));
      res.clearCookie(cookieName, cookieOptions);
      return res.json({ status: "ok" });
    } catch (error) {
      logger.error("Guest logout failed", error);
      return res.status(503).json({ error: "Guest logout unavailable" });
    }
  });
  router.get("/guest/me", async (req, res) => {
    try {
      const guest = await auth.session(getToken(req));
      if (!guest) return res.status(401).json({ error: "Guest session required" });
      return res.json({ email: guest.email });
    } catch (error) {
      logger.error("Guest session check failed", error);
      return res.status(503).json({ error: "Guest access unavailable" });
    }
  });
  router.get("/guest/dashboard/config", requireDashboard, (_req, res) => {
    res.json({ gatewayOrigin: dashboard.gateway, maxUploadBytes: dashboard.maxUploadBytes });
  });
  router.get("/guest/dashboard/account", requireDashboard, async (req, res) => {
    try { return res.json(await dashboard.account(req.guest.ownerId)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.get("/guest/dashboard/pins", requireDashboard, async (req, res) => {
    try { return res.json(await dashboard.pins(req.guest.ownerId, req.query.before)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.post("/guest/dashboard/pins", sameOrigin, requireDashboard, requireJson, json({ limit: "4kb" }), async (req, res) => {
    try { return res.status(202).json(await dashboard.addPin(req.guest.ownerId, req.body)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.post("/guest/dashboard/upload", sameOrigin, requireDashboard, async (req, res) => {
    try {
      return res.status(202).json(await dashboard.upload(
        req.guest.ownerId, req, req.get("content-type"), req.get("content-length"),
      ));
    } catch (error) { return dashboardError(error, res); }
  });
  router.delete("/guest/dashboard/pins/:id", sameOrigin, requireDashboard, async (req, res) => {
    try { return res.status(202).json(await dashboard.removePin(req.guest.ownerId, req.params.id)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.get("/guest/dashboard/tokens", requireDashboard, async (req, res) => {
    try { return res.json(await dashboard.tokens(req.guest.ownerId, req.query.before)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.post("/guest/dashboard/tokens", sameOrigin, requireDashboard, requireJson, json({ limit: "4kb" }), async (req, res) => {
    try { return res.status(201).json(await dashboard.createToken(req.guest.ownerId, req.body)); }
    catch (error) { return dashboardError(error, res); }
  });
  router.delete("/guest/dashboard/tokens/:id", sameOrigin, requireDashboard, async (req, res) => {
    try { await dashboard.revokeToken(req.guest.ownerId, req.params.id); return res.status(204).end(); }
    catch (error) { return dashboardError(error, res); }
  });
  router.get("/guest", async (req, res) => {
    try {
      if (!await auth.session(getToken(req))) return res.redirect(303, "/guest-login.html");
      return res.sendFile(guestPage);
    } catch (error) {
      logger.error("Guest session check failed", error);
      return res.status(503).send("Guest access is unavailable.");
    }
  });
  router.use((error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request is too large" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request" });
    next(error);
  });
  return router;
}
