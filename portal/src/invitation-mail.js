import nodemailer from "nodemailer";
import { validateAuthOrigin } from "./auth-routes.js";
import { validInvitationEmail } from "./invitation-requests.js";

function required(env, name) {
  if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`Missing ${name}`);
  return env[name];
}

function mailbox(env, name) {
  const value = required(env, name);
  if (!validInvitationEmail(value)) {
    throw new Error(`${name} must be a single email address`);
  }
  return value;
}

export function createInvitationMailer(env = process.env, createTransport = nodemailer.createTransport) {
  const host = required(env, "PORTAL_SMTP_HOST");
  if (!/^[a-z\d.-]+$/i.test(host)) throw new Error("PORTAL_SMTP_HOST must be a hostname");
  const port = Number(required(env, "PORTAL_SMTP_PORT"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORTAL_SMTP_PORT must be a valid port");
  const secure = required(env, "PORTAL_SMTP_SECURE");
  if (!["true", "false"].includes(secure)) throw new Error("PORTAL_SMTP_SECURE must be true or false");
  const from = mailbox(env, "PORTAL_SMTP_FROM");
  const to = mailbox(env, "PORTAL_NOTIFY_TO");
  const transport = createTransport({
    host, port, secure: secure === "true", requireTLS: secure === "false",
    auth: { user: required(env, "PORTAL_SMTP_USERNAME"), pass: required(env, "PORTAL_SMTP_PASSWORD") },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
  return {
    async send() {
      const result = await transport.sendMail({
        from, to, subject: "New Smitty's invitation request",
        text: "A new invitation request is waiting in the private administrator dashboard.",
      });
      if (!Array.isArray(result.accepted) || result.accepted.length === 0) throw new Error("Notification recipient was not accepted");
    },
    async sendGuestInvitation(issued, { origin, isDevelopment = false } = {}) {
      validateAuthOrigin(origin, isDevelopment);
      if (!issued || !validInvitationEmail(issued.email) ||
          typeof issued.message !== "string" || issued.message.length > 2000 ||
          typeof issued.invitation !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(issued.invitation) ||
          !(issued.invitationExpiresAt instanceof Date) || !Number.isFinite(issued.invitationExpiresAt.getTime()) ||
          issued.invitationExpiresAt.getTime() <= Date.now()) {
        throw new Error("Invalid guest invitation");
      }
      const link = new URL("/guest-register.html", origin);
      link.hash = issued.invitation;
      const result = await transport.sendMail({
        from, to: issued.email, subject: "Your invitation to Smitty's IPFS",
        text: [
          ...(issued.message ? [issued.message, ""] : []),
          "You have been invited to create an artist account at Smitty's IPFS.",
          "This invitation is for you only and can be used once. Please do not forward it.",
          `It expires at ${issued.invitationExpiresAt.toISOString()}.`,
          "",
          link.href,
        ].join("\n"),
      });
      if (!Array.isArray(result.accepted) ||
          !result.accepted.some((address) => typeof address === "string" && address.toLowerCase() === issued.email.toLowerCase())) {
        throw new Error("Invitation recipient was not accepted");
      }
    },
    close() { transport.close(); },
  };
}
