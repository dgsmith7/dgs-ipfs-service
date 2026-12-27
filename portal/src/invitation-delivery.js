import { ObjectId } from "mongodb";
import { GuestInvitationError } from "./guest-invitations.js";

export class InvitationDeliveryError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createInvitationDelivery({ requests, issueInvitation, sendInvitation, logger, clock = Date.now }) {
  return async function deliver(id) {
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) {
      throw new InvitationDeliveryError("Request not found", 404);
    }
    const _id = new ObjectId(id);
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
      issued = await issueInvitation(id);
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
  };
}
