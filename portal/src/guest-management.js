import { randomBytes } from "node:crypto";
import { isGuestOwnerId } from "./guest-provisioner.js";
import { validInvitationEmail } from "./invitation-requests.js";

const managedStatuses = ["active", "holding", "held", "reactivating"];
const pageSize = 50;

export class GuestManagementError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createGuestManagementClient({ apiReadyUrl, token, fetchImpl = fetch }) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("Guest management requires a dedicated 43-character API token");
  }
  const apiUrl = new URL(apiReadyUrl);
  if (apiUrl.username || apiUrl.password ||
      (apiUrl.protocol !== "https:" &&
       !(apiUrl.protocol === "http:" && ["app", "localhost", "127.0.0.1"].includes(apiUrl.hostname)))) {
    throw new Error("Guest management requires an HTTPS API or a trusted local API");
  }

  async function request(ownerId, suffix = "", body) {
    if (!isGuestOwnerId(ownerId)) throw new GuestManagementError("Invalid guest account.", 400);
    let response;
    try {
      response = await fetchImpl(new URL(`/admin/guest-management/${ownerId}${suffix}`, apiUrl), {
        method: body === undefined ? "GET" : "PUT",
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new GuestManagementError("API access could not be confirmed. Refresh and retry.", 503);
    }
    if (response.status === 409) throw new GuestManagementError("The account changed. Refresh and retry.", 409);
    if (!response.ok) throw new GuestManagementError("API access could not be confirmed. Refresh and retry.", 503);
    let result;
    try { result = await response.json(); }
    catch { throw new GuestManagementError("The API returned an invalid response. Refresh and retry.", 503); }
    if (!result || result.ownerId !== ownerId || !["active", "disabled"].includes(result.status) ||
        !Number.isSafeInteger(result.accessRevision) || result.accessRevision < 0 ||
        !Number.isSafeInteger(result.capacityBytes) || result.capacityBytes <= 0 ||
        !Number.isSafeInteger(result.usedBytes) || result.usedBytes < 0) {
      throw new GuestManagementError("The API returned invalid account information. Refresh and retry.", 503);
    }
    return {
      status: result.status, accessRevision: result.accessRevision,
      capacityBytes: result.capacityBytes, usedBytes: result.usedBytes,
    };
  }

  return {
    read: (ownerId) => request(ownerId),
    async access(ownerId, status, revision) {
      const result = await request(ownerId, "/access", { status, revision });
      if (result.status !== status || result.accessRevision !== revision) {
        throw new GuestManagementError("Access changed concurrently. Refresh and retry.", 409);
      }
      return result;
    },
    async quota(ownerId, expectedBytes, capacityBytes) {
      const result = await request(ownerId, "/quota", { expectedBytes, capacityBytes });
      if (result.capacityBytes !== capacityBytes) {
        throw new GuestManagementError("Quota changed concurrently. Refresh and retry.", 409);
      }
      return result;
    },
  };
}

export function createGuestManagement({ guests, api, logger = console }) {
  function validateGuest(guest) {
    if (!guest) throw new GuestManagementError("Guest account not found.", 404);
    const revision = guest?.accessRevision ?? 0;
    if (!guest || !isGuestOwnerId(guest._id) || guest.ownerId !== guest._id ||
        !validInvitationEmail(guest.email) || !managedStatuses.includes(guest.status) ||
        !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error("Invalid managed guest account");
    }
    return revision;
  }

  async function list(before) {
    if (before !== undefined && !isGuestOwnerId(before)) throw new GuestManagementError("Invalid page cursor.", 400);
    const filter = { status: { $in: managedStatuses } };
    if (before !== undefined) filter._id = { $gt: before };
    const records = await guests.find(filter, {
      projection: { _id: 1, ownerId: 1, email: 1, status: 1, accessRevision: 1 },
    }).sort({ _id: 1 }).limit(pageSize + 1).toArray();
    const page = records.slice(0, pageSize);
    const results = await Promise.all(page.map(async (guest) => {
      const accessRevision = validateGuest(guest);
      let apiAccount = null;
      try { apiAccount = await api.read(guest._id); }
      catch { logger.error("Could not retrieve guest API account"); }
      return { ownerId: guest._id, email: guest.email, status: guest.status, accessRevision, api: apiAccount };
    }));
    return { results, next: records.length > pageSize ? page.at(-1)._id : null };
  }

  async function changeAccess(ownerId, action) {
    if (!isGuestOwnerId(ownerId) || !["hold", "restore"].includes(action)) {
      throw new GuestManagementError("Invalid guest access request.", 400);
    }
    const starting = action === "hold" ? "active" : "held";
    const pending = action === "hold" ? "holding" : "reactivating";
    const finished = action === "hold" ? "held" : "active";
    const apiStatus = action === "hold" ? "disabled" : "active";
    let guest = await guests.findOne({ _id: ownerId });
    let revision = validateGuest(guest);
    if (guest.status === finished) return;
    if (guest.status === starting) {
      if (!Number.isSafeInteger(revision + 1)) throw new Error("Guest access revision exhausted");
      const filter = { _id: ownerId, status: starting, accessRevision: guest.accessRevision ?? { $exists: false } };
      guest = await guests.findOneAndUpdate(filter, {
        $set: {
          status: pending, accessRevision: revision + 1,
          ...(action === "hold" ? { credentialVersion: randomBytes(32).toString("hex") } : {}),
        },
      }, { returnDocument: "after" });
      if (!guest) throw new GuestManagementError("The account changed. Refresh and retry.", 409);
      revision = validateGuest(guest);
    } else if (guest.status !== pending) {
      throw new GuestManagementError("Another access change is pending. Finish it first.", 409);
    }
    await api.access(ownerId, apiStatus, revision);
    const result = await guests.updateOne(
      { _id: ownerId, status: pending, accessRevision: revision },
      { $set: { status: finished } },
    );
    if (result.matchedCount !== 1) {
      const current = await guests.findOne({ _id: ownerId });
      if (!current || current.status !== finished || current.accessRevision !== revision) {
        throw new GuestManagementError("Access changed concurrently. Refresh and retry.", 409);
      }
    }
  }

  async function changeQuota(ownerId, expectedBytes, capacityBytes) {
    if (!isGuestOwnerId(ownerId) || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 ||
        !Number.isSafeInteger(capacityBytes) || capacityBytes <= 0) {
      throw new GuestManagementError("Enter a valid guest quota.", 400);
    }
    const guest = await guests.findOne({ _id: ownerId });
    validateGuest(guest);
    if (!["active", "held"].includes(guest.status)) {
      throw new GuestManagementError("Finish the pending access change first.", 409);
    }
    return api.quota(ownerId, expectedBytes, capacityBytes);
  }

  return { list, changeAccess, changeQuota };
}
