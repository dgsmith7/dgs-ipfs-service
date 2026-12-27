import { createHash, randomBytes } from "node:crypto";
import { isGuestOwnerId } from "./guest-provisioner.js";
import { ensureGuestIndexes } from "./guest-auth.js";
import { invitationLifetimeMs } from "./guest-invitations.js";
import { validInvitationEmail } from "./invitation-requests.js";
import { hashPassword, passwordMatches, validPassword } from "./password-credentials.js";

export class GuestRegistrationError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function invalidInvitation() {
  return new GuestRegistrationError("Invitation is invalid or unavailable", "invalid_invitation");
}

export async function createGuestRegistration({ guests, provisionGuest, clock = Date.now }) {
  await ensureGuestIndexes(guests);
  return async function register(invitationToken, password) {
    if (typeof invitationToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invitationToken)) {
      throw invalidInvitation();
    }
    if (!validPassword(password)) {
      throw new GuestRegistrationError("Password must be at least 14 characters and at most 1024 bytes", "invalid_password");
    }
    const invitationHash = createHash("sha256").update(invitationToken).digest("hex");
    const now = new Date(clock());
    let guest = await guests.findOne({
      invitationHash, status: { $in: ["invited", "provisioning"] },
      invitationExpiresAt: { $gt: now }, approvedAt: { $lte: now },
    });
    if (!guest || !isGuestOwnerId(guest._id) || guest.ownerId !== guest._id ||
        typeof guest.approvalRequestId !== "string" || !/^[a-f0-9]{24}$/.test(guest.approvalRequestId) ||
        !validInvitationEmail(guest.email) ||
        !(guest.approvedAt instanceof Date) || !(guest.invitationIssuedAt instanceof Date) ||
        !(guest.invitationExpiresAt instanceof Date) ||
        !Number.isFinite(guest.approvedAt.getTime()) || !Number.isFinite(guest.invitationIssuedAt.getTime()) ||
        !Number.isFinite(guest.invitationExpiresAt.getTime()) ||
        guest.approvedAt > guest.invitationIssuedAt || guest.invitationIssuedAt > now ||
        guest.invitationExpiresAt <= guest.invitationIssuedAt ||
        guest.invitationExpiresAt.getTime() - guest.invitationIssuedAt.getTime() > invitationLifetimeMs) {
      throw invalidInvitation();
    }
    if (guest.status === "invited") {
      const passwordHash = await hashPassword(password);
      try {
        guest = await guests.findOneAndUpdate({
          _id: guest._id, status: "invited", invitationHash,
          ownerId: guest.ownerId, email: guest.email, approvalRequestId: guest.approvalRequestId, approvedAt: guest.approvedAt,
          invitationIssuedAt: guest.invitationIssuedAt,
          invitationExpiresAt: { $gt: new Date(clock()), $eq: guest.invitationExpiresAt },
        }, {
          $set: { status: "provisioning", emailKey: guest.email.toLowerCase(), password: passwordHash },
        }, { returnDocument: "after" });
      } catch (error) {
        if (error.code !== 11000 || error.keyPattern?.emailKey !== 1) throw error;
        throw new GuestRegistrationError("An account already uses this email; contact the administrator", "email_in_use");
      }
      if (!guest) throw invalidInvitation();
    } else if (guest.emailKey !== guest.email.toLowerCase() || !await passwordMatches(password, guest.password)) {
      throw invalidInvitation();
    }
    const provisioned = await provisionGuest(guest.ownerId);
    if (!provisioned || provisioned.ownerId !== guest.ownerId ||
        !Number.isSafeInteger(provisioned.capacityBytes) || provisioned.capacityBytes <= 0) {
      throw new Error("Invalid guest provisioning result");
    }
    const activatedAt = new Date(clock());
    const result = await guests.updateOne({
      _id: guest._id, status: "provisioning", invitationHash,
      ownerId: guest.ownerId, email: guest.email, emailKey: guest.email.toLowerCase(), "password.hash": guest.password.hash,
      approvalRequestId: guest.approvalRequestId, approvedAt: guest.approvedAt,
      invitationIssuedAt: guest.invitationIssuedAt,
      invitationExpiresAt: { $gt: activatedAt, $eq: guest.invitationExpiresAt },
    }, {
      $set: {
        status: "active", activatedAt,
        credentialVersion: randomBytes(32).toString("hex"),
      },
      $unset: { invitationHash: "" },
    });
    if (result.modifiedCount !== 1) throw invalidInvitation();
    return { ownerId: guest.ownerId, capacityBytes: provisioned.capacityBytes };
  };
}
