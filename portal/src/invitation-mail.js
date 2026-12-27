import nodemailer from "nodemailer";

function required(env, name) {
  if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`Missing ${name}`);
  return env[name];
}

function mailbox(env, name) {
  const value = required(env, name);
  if (value.length > 254 || !/^[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+$/.test(value)) {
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
    close() { transport.close(); },
  };
}
