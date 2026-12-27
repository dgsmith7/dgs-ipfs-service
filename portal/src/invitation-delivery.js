import { ObjectId } from "mongodb";
import { GuestInvitationError } from "./guest-invitations.js";
import { isGuestOwnerId } from "./guest-provisioner.js";

export class InvitationDeliveryError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createInvitationDelivery({ requests, guests, issueInvitation, sendInvitation, logger, clock = Date.now }) {
  const active = new Set();

  async function exclusive(id, operation) {
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) {
      throw new InvitationDeliveryError("Request not found", 404);
    }
    const key = id.toLowerCase();
    if (active.has(key)) throw new InvitationDeliveryError("Another invitation operation is in progress. Try again later.", 409);
    active.add(key);
    try { return await operation(new ObjectId(key), key); }
    finally { active.delete(key); }
  }

  async function send(id) {
    return exclusive(id, async (_id, requestId) => {
      const request = await requests.findOneAndUpdate({
        _id, "approval.deliveryStatus": "ready",
      }, {
        $set: { "approval.deliveryStatus": "sending", "approval.deliveryStartedAt": new Date(clock()) },
      }, { returnDocument: "after" });
      if (!request) {
        throw new InvitationDeliveryError("Invitation is not ready to send; refresh the inbox", 409);
      }

      async function record(status, extra = {}) {
        const result = await requests.updateOne({
          _id, "approval.ownerId": request.approval.ownerId, "approval.deliveryStatus": "sending",
        }, { $set: { "approval.deliveryStatus": status, ...extra } });
        if (result.matchedCount !== 1) throw new Error("Invitation delivery state changed unexpectedly");
      }

      let issued;
      try {
        issued = await issueInvitation(requestId);
      } catch (error) {
        const code = error instanceof GuestInvitationError ? error.code : "issue_failed";
        logger.error("Invitation issuance failed", { code });
        await record("issue_failed", { "approval.deliveryError": code });
        throw new InvitationDeliveryError(
          code === "email_in_use" ? "No invitation was sent; this email already has an account or invitation." :
            "No invitation was sent; issuance could not be completed.",
          code === "email_in_use" ? 409 : 503,
        );
      }

      try {
        await sendInvitation(issued);
      } catch {
        logger.error("Invitation delivery could not be confirmed");
        await record("uncertain");
        throw new InvitationDeliveryError("Delivery could not be confirmed; the invitation may have been sent. Do not retry.", 503);
      }
      await record("accepted", { "approval.deliveryAcceptedAt": new Date(clock()) });
      return { status: "accepted" };
    });
  }

  async function cancel(id) {
    return exclusive(id, async (_id, requestId) => {
      let request = await requests.findOne({ _id });
      if (!request?.approval || !isGuestOwnerId(request.approval.ownerId)) {
        throw new InvitationDeliveryError("Approved request not found", 404);
      }
      if (request.approval.deliveryStatus === "cancelled") return { status: "cancelled" };
      if (request.approval.deliveryStatus !== "cancelling") {
        const previous = request.approval.deliveryStatus;
        if (!["ready", "sending", "uncertain", "issue_failed", "accepted"].includes(previous)) {
          throw new InvitationDeliveryError("Invitation cannot be cancelled; refresh the inbox.", 409);
        }
        request = await requests.findOneAndUpdate({
          _id, "approval.ownerId": request.approval.ownerId, "approval.deliveryStatus": previous,
        }, {
          $set: { "approval.deliveryStatus": "cancelling", "approval.cancelPreviousStatus": previous },
        }, { returnDocument: "after" });
        if (!request) throw new InvitationDeliveryError("Invitation changed; refresh the inbox.", 409);
      }
      const ownerId = request.approval.ownerId;
      const previous = request.approval.cancelPreviousStatus;
      if (!["ready", "sending", "uncertain", "issue_failed", "accepted"].includes(previous)) {
        throw new Error("Invalid invitation cancellation state");
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const guest = await guests.findOne({ _id: ownerId });
        if (!guest) {
          try {
            await guests.insertOne({ _id: ownerId, ownerId, approvalRequestId: requestId, status: "cancelled" });
            break;
          } catch (error) {
            if (error.code !== 11000) throw error;
            continue;
          }
        }
        if (guest.ownerId !== ownerId || guest.approvalRequestId !== requestId) {
          throw new Error("Invitation owner does not match approval");
        }
        if (guest.status === "cancelled") break;
        if (!["invited", "expired"].includes(guest.status) &&
            !(guest.status === "provisioning" && guest.invitationExpiresAt instanceof Date &&
              guest.invitationExpiresAt <= new Date(clock()))) {
          const restored = await requests.updateOne({
            _id, "approval.ownerId": ownerId, "approval.deliveryStatus": "cancelling",
            "approval.cancelPreviousStatus": previous,
          }, {
            $set: { "approval.deliveryStatus": previous },
            $unset: { "approval.cancelPreviousStatus": "" },
          });
          if (restored.matchedCount !== 1) throw new Error("Invitation cancellation state changed unexpectedly");
          throw new InvitationDeliveryError(
            "The account is active or registration is still within its invitation period; it was not cancelled.", 409,
          );
        }
        const filter = { _id: ownerId, ownerId, approvalRequestId: requestId, status: guest.status };
        if (guest.status === "provisioning") filter.invitationExpiresAt = { $lte: new Date(clock()) };
        const result = await guests.updateOne(filter, {
          $set: { status: "cancelled", cancelledAt: new Date(clock()) },
          $unset: { invitationHash: "", emailKey: "", password: "" },
        });
        if (result.matchedCount === 1) break;
        if (attempt === 1) throw new Error("Invitation cancellation could not be confirmed");
      }

      const cancelled = await guests.findOne({ _id: ownerId, ownerId, approvalRequestId: requestId, status: "cancelled" });
      if (!cancelled) throw new Error("Invitation cancellation could not be confirmed");
      const result = await requests.updateOne({
        _id, "approval.ownerId": ownerId, "approval.deliveryStatus": "cancelling",
      }, {
        $set: { "approval.deliveryStatus": "cancelled", "approval.cancelledAt": new Date(clock()) },
        $unset: { "approval.cancelPreviousStatus": "" },
      });
      if (result.matchedCount !== 1) throw new Error("Invitation cancellation could not be confirmed");
      return { status: "cancelled" };
    });
  }

  return { send, cancel };
}
