import { ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";

export class InvitationRequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function validInvitationEmail(email) {
  return typeof email === "string" && email.length <= 254 &&
    /^[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+$/.test(email);
}

function requestFields(value) {
  if (!value || typeof value.name !== "string" || typeof value.email !== "string" ||
      typeof value.context !== "string" || (value.website !== undefined && value.website !== "")) {
    throw new InvitationRequestError("Please complete the request form.", 400);
  }
  const name = value.name.trim();
  const email = value.email.trim();
  const context = value.context.trim();
  if (!name || name.length > 100 || !context || context.length > 2000 ||
      !validInvitationEmail(email)) {
    throw new InvitationRequestError("Please provide a name, valid email address, and message within the stated limits.", 400);
  }
  return { name, email, context };
}

export function createRequestLimiter({ clock = Date.now, windowMs = 60 * 60 * 1000, perClient = 3, totalLimit = 30 } = {}) {
  let start = clock();
  let total = 0;
  const clients = new Map();
  return function allow(address) {
    const now = clock();
    if (now < start || now - start >= windowMs) {
      start = now;
      total = 0;
      clients.clear();
    }
    if (total >= totalLimit || (clients.get(address) ?? 0) >= perClient) return false;
    total++;
    clients.set(address, (clients.get(address) ?? 0) + 1);
    return true;
  };
}

export function createInvitationRequests({ requests, guests, sendNotification, logger, clock = Date.now }) {
  let accepting = false;
  let sending = false;

  async function submit(value) {
    const fields = requestFields(value);
    if (accepting) throw new InvitationRequestError("Request intake is busy; please try again.", 503);
    accepting = true;
    try {
      if (await requests.countDocuments({}, { limit: 500 }) >= 500) {
        throw new InvitationRequestError("Request intake is full; please try again later.", 503);
      }
      await requests.insertOne({ ...fields, createdAt: new Date(clock()), notification: "pending" });
    } finally {
      accepting = false;
    }
  }

  async function list() {
    const records = await requests.find({}).sort({ createdAt: -1, _id: -1 }).limit(500).toArray();
    return records.map((record) => ({
      id: record._id.toString(), name: record.name, email: record.email, context: record.context,
      created: record.createdAt, notification: record.notification,
      notificationFailedAt: record.notificationFailedAt ?? null,
      draftMessage: record.draftMessage ?? "",
      approval: record.approval ? {
        deliveryStatus: record.approval.deliveryStatus,
        deliveryError: record.approval.deliveryError ?? null,
      } : null,
    }));
  }

  async function saveDraft(id, value) {
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) return false;
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 1 || typeof value.message !== "string" || value.message.length > 2000) {
      throw new InvitationRequestError("The draft message must be a string of at most 2,000 characters.", 400);
    }
    const update = value.message === ""
      ? { $unset: { draftMessage: "" } }
      : { $set: { draftMessage: value.message } };
    return (await requests.updateOne({ _id: new ObjectId(id), approval: { $exists: false } }, update)).matchedCount === 1;
  }

  async function approve(id, expected) {
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) return false;
    const _id = new ObjectId(id);
    const request = await requests.findOne({ _id });
    if (!request) return false;
    if (request.approval) throw new InvitationRequestError("This request has already been approved.", 409);
    if (!validInvitationEmail(request.email) ||
        (request.draftMessage !== undefined &&
         (typeof request.draftMessage !== "string" || request.draftMessage.length > 2000))) {
      throw new InvitationRequestError("The request cannot be approved; its saved details are invalid.", 409);
    }
    if (expected && (expected.email !== request.email || expected.message !== (request.draftMessage ?? ""))) {
      throw new InvitationRequestError("The request changed; refresh the inbox before approving it.", 409);
    }

    const approval = {
      ownerId: `guest_${randomUUID()}`,
      email: request.email,
      message: request.draftMessage ?? "",
      approvedAt: new Date(clock()),
      deliveryStatus: "ready",
    };
    const result = await requests.updateOne({
      _id, approval: { $exists: false }, email: request.email,
      draftMessage: request.draftMessage === undefined ? { $exists: false } : request.draftMessage,
    }, { $set: { approval } });
    if (result.matchedCount !== 1) {
      throw new InvitationRequestError("The request changed; refresh the inbox before approving it.", 409);
    }
    return approval;
  }

  async function remove(id) {
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) return false;
    const _id = new ObjectId(id);
    const request = await requests.findOne({ _id });
    if (!request) return false;
    if (["sending", "cancelling"].includes(request.approval?.deliveryStatus)) return false;
    if (request.approval && request.approval.deliveryStatus !== "cancelled") {
      const ownerId = request.approval.ownerId;
      const active = guests && await guests.findOne({
        _id: ownerId, ownerId, approvalRequestId: _id.toHexString(),
        status: { $in: ["active", "holding", "held", "reactivating"] },
      }, { projection: { _id: 1 } });
      if (!active) {
        throw new InvitationRequestError("Cancel the unused invitation before deleting this request.", 409);
      }
    }
    return (await requests.deleteOne({
      _id,
      ...(request.approval
        ? { "approval.ownerId": request.approval.ownerId, "approval.deliveryStatus": request.approval.deliveryStatus }
        : { approval: { $exists: false } }),
    })).deletedCount === 1;
  }

  async function processNotifications() {
    if (sending) return;
    sending = true;
    try {
      while (true) {
        const record = await requests.findOne({ notification: "pending" }, { sort: { createdAt: 1, _id: 1 } });
        if (!record) return;
        try {
          await sendNotification();
        } catch (error) {
          logger.error("Invitation notification failed", {
            code: typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : "SEND_FAILED",
          });
          await requests.updateOne({ _id: record._id, notification: "pending" }, {
            $set: { notificationFailedAt: new Date(clock()) },
          });
          return;
        }
        await requests.updateOne({ _id: record._id, notification: "pending" }, {
          $set: { notification: "sent", notificationSentAt: new Date(clock()) },
          $unset: { notificationFailedAt: "" },
        });
      }
    } finally {
      sending = false;
    }
  }

  function triggerNotifications() {
    void processNotifications().catch(() => logger.error("Invitation notification queue could not be processed"));
  }

  return { submit, list, saveDraft, approve, remove, processNotifications, triggerNotifications };
}
