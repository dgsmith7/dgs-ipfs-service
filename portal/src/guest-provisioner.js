const guestOwnerIdPattern = /^guest_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function isGuestOwnerId(value) {
  return typeof value === "string" && guestOwnerIdPattern.test(value);
}

export class GuestProvisioningError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.code = code;
  }
}

export function createGuestProvisioner({ apiReadyUrl, token, fetchImpl = fetch }) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("Guest provisioning token must be a 43-character base64url API token");
  }
  const apiUrl = new URL(apiReadyUrl);
  if (apiUrl.username || apiUrl.password ||
      (apiUrl.protocol !== "https:" &&
       !(apiUrl.protocol === "http:" && ["app", "localhost", "127.0.0.1"].includes(apiUrl.hostname)))) {
    throw new Error("Guest provisioning requires an HTTPS API or a trusted local API");
  }

  return async function provisionGuest(ownerId) {
    if (!isGuestOwnerId(ownerId)) {
      throw new GuestProvisioningError("Invalid guest owner ID", "invalid_owner");
    }
    const url = new URL(`/admin/guests/${ownerId}`, apiUrl);
    let response;
    try {
      response = await fetchImpl(url, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      throw new GuestProvisioningError("Guest provisioning request failed; retry with the same owner ID", "unavailable", { cause: error });
    }
    if (response.status === 409) {
      throw new GuestProvisioningError("Guest owner cannot be provisioned", "conflict");
    }
    if (response.status === 401 || response.status === 403) {
      throw new GuestProvisioningError("Guest provisioning was not authorized", "unauthorized");
    }
    if (response.status === 429 || response.status >= 500) {
      throw new GuestProvisioningError(`Guest provisioning request failed (${response.status}); retry with the same owner ID`, "unavailable");
    }
    if (response.status !== 200) {
      throw new GuestProvisioningError(`Guest provisioning request was rejected (${response.status})`, "rejected");
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw new GuestProvisioningError("Invalid guest provisioning response; retry with the same owner ID", "invalid_response", { cause: error });
    }
    if (!data || data.ownerId !== ownerId || !Number.isSafeInteger(data.capacityBytes) || data.capacityBytes <= 0) {
      throw new GuestProvisioningError("Invalid guest provisioning response; retry with the same owner ID", "invalid_response");
    }
    return { ownerId: data.ownerId, capacityBytes: data.capacityBytes };
  };
}
