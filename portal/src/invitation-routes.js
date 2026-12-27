import { Router, json } from "express";
import { isIP } from "node:net";
import { createRequestLimiter, InvitationRequestError } from "./invitation-requests.js";

export function createInvitationRoutes({ requests, origin, trustProxy, logger }) {
  const router = Router();
  const allow = createRequestLimiter();
  router.post("/invitation-requests", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!requests) return res.status(503).json({ code: "not_enabled", error: "Invitation requests are not available." });
    if (req.get("origin") !== origin) return res.status(403).json({ error: "Origin not allowed." });
    const address = trustProxy ? req.get("X-Portal-Client-IP") : req.socket.remoteAddress;
    if (!address || !isIP(address)) {
      logger.error("Invitation request client address unavailable");
      return res.status(503).json({ error: "Invitation requests are unavailable." });
    }
    if (!allow(address)) {
      res.set("Retry-After", "3600");
      return res.status(429).json({ error: "Too many requests; please try again later." });
    }
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON required." });
    next();
  }, json({ limit: "12kb" }), async (req, res) => {
    try {
      await requests.submit(req.body);
      requests.triggerNotifications();
      return res.status(201).json({ status: "received" });
    } catch (error) {
      if (error instanceof InvitationRequestError) return res.status(error.status).json({ error: error.message });
      logger.error("Invitation request could not be saved");
      return res.status(503).json({ error: "Your request could not be saved. Please try again later." });
    }
  });
  router.use((error, _req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Request is too large." });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request." });
    next(error);
  });
  return router;
}
