import { createHash, randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { ensureGuestIndexes } from "./guest-auth.js";
import { isGuestOwnerId } from "./guest-provisioner.js";
import { validInvitationEmail } from "./invitation-requests.js";

export const invitationLifetimeMs = 7 * 24 * 60 * 60 * 1000;

export class GuestInvitationError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export async function createGuestInvitationIssuer({ requests, guests, clock = Date.now }) {
  await ensureGuestIndexes(guests);

  return async function issue(requestId) {
    if (typeof requestId !== "string" || !/^[a-f\d]{24}$/i.test(requestId)) {
      throw new GuestInvitationError("Approved request not found", "invalid_approval");
    }
    const _id = new ObjectId(requestId);
    const request = await requests.findOne({ _id });
    const approval = request?.approval;
    const issuedAt = new Date(clock());
    if (!approval || !isGuestOwnerId(approval.ownerId) || !validInvitationEmail(approval.email) ||
        typeof approval.message !== "string" || approval.message.length > 2000 ||
        !(approval.approvedAt instanceof Date) || !Number.isFinite(approval.approvedAt.getTime()) ||
        !Number.isFinite(issuedAt.getTime()) || approval.approvedAt > issuedAt) {
      throw new GuestInvitationError("Approved request not found or invalid", "invalid_approval");
    }

    const invitation = randomBytes(32).toString("base64url");
    const invitationExpiresAt = new Date(issuedAt.getTime() + invitationLifetimeMs);
    const approvalRequestId = _id.toHexString();
    await guests.updateOne({
      emailKey: approval.email.toLowerCase(), status: "invited",
      invitationExpiresAt: { $lte: issuedAt },
    }, {
      $set: { status: "expired" },
      $unset: { emailKey: "", invitationHash: "" },
    });
    try {
      await guests.insertOne({
        _id: approval.ownerId, ownerId: approval.ownerId,
        email: approval.email, emailKey: approval.email.toLowerCase(),
        approvalRequestId, approvedAt: approval.approvedAt,
        invitationIssuedAt: issuedAt, invitationExpiresAt,
        invitationHash: createHash("sha256").update(invitation).digest("hex"),
        status: "invited",
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const existing = await guests.findOne({ _id: approval.ownerId }, { projection: { approvalRequestId: 1 } });
      if (existing?.approvalRequestId === approvalRequestId) {
        throw new GuestInvitationError("An invitation has already been created for this request", "already_issued");
      }
      if (error.keyPattern?.emailKey === 1) {
        throw new GuestInvitationError("An account already uses this email", "email_in_use");
      }
      if (error.keyPattern?.approvalRequestId === 1) {
        throw new GuestInvitationError("An invitation has already been created for this request", "already_issued");
      }
      throw error;
    }
    return {
      invitation, email: approval.email, message: approval.message,
      ownerId: approval.ownerId, invitationExpiresAt,
    };
  };
}
