import { isGuestOwnerId } from "./guest-provisioner.js";
import { validateAuthOrigin } from "./auth-routes.js";

const cidPattern = /^[a-zA-Z0-9]{46,128}$/;
const requestIdPattern = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const objectIdPattern = /^[a-f\d]{24}$/i;
const pinCursorPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[a-f\d]{24}$/;
const guestScopes = ["pins:read", "pins:write", "tokens:manage"];

export class GuestDashboardError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function validBytes(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validCursor(value, pattern) {
  return value === undefined || (typeof value === "string" && pattern.test(value));
}

function previewOrigin(value, portalOrigin, publicApiOrigin, isDevelopment) {
  if (!value) return null;
  validateAuthOrigin(value, false);
  validateAuthOrigin(portalOrigin, isDevelopment);
  validateAuthOrigin(publicApiOrigin, false);
  const gateway = new URL(value);
  if ([new URL(portalOrigin).hostname, new URL(publicApiOrigin).hostname].includes(gateway.hostname)) {
    throw new Error("Preview gateway must use a hostname distinct from the portal and public API");
  }
  return gateway.origin;
}

export function createGuestDashboard({
  apiReadyUrl, token, portalOrigin, publicApiOrigin, gatewayOrigin,
  maxUploadBytes = 100000000, isDevelopment = false, fetchImpl = fetch,
}) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("Guest dashboard requires a dedicated 43-character portal API token");
  }
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes <= 0 ||
      !Number.isSafeInteger(maxUploadBytes + 65536)) throw new Error("Invalid dashboard upload limit");
  const apiUrl = new URL(apiReadyUrl);
  if (apiUrl.username || apiUrl.password ||
      (apiUrl.protocol !== "https:" &&
       !(apiUrl.protocol === "http:" && ["app", "localhost", "127.0.0.1"].includes(apiUrl.hostname)))) {
    throw new Error("Guest dashboard requires an HTTPS API or a trusted local API");
  }
  const gateway = previewOrigin(gatewayOrigin, portalOrigin, publicApiOrigin, isDevelopment);

  async function request(ownerId, path, { method = "GET", body, contentType, timeout = 10000 } = {}) {
    if (!isGuestOwnerId(ownerId)) throw new GuestDashboardError("Guest account unavailable", 403);
    let response;
    try {
      response = await fetchImpl(new URL(path, apiUrl), {
        method,
        headers: {
          Authorization: `Bearer ${token}`, "X-Guest-Owner": ownerId,
          ...(contentType ? { "Content-Type": contentType } : {}),
        },
        ...(body !== undefined ? { body, ...(contentType?.toLowerCase().startsWith("multipart/form-data") ? { duplex: "half" } : {}) } : {}),
        redirect: "error", signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new GuestDashboardError("The operation could not be confirmed. Check your account before retrying.", 503);
    }
    if (!response.ok) {
      if (response.status === 400) throw new GuestDashboardError("The request was not accepted.", 400);
      if (response.status === 403) throw new GuestDashboardError("This account cannot perform that action.", 403);
      if (response.status === 404) throw new GuestDashboardError("The requested item was not found.", 404);
      if (response.status === 413) throw new GuestDashboardError("The file or pin exceeds a size or quota limit.", 413);
      if (response.status === 429) throw new GuestDashboardError("The service is busy; try again later.", 429);
      throw new GuestDashboardError("The operation could not be confirmed. Check your account before retrying.", 503);
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new GuestDashboardError("The service returned an invalid response. Check your account before retrying.", 503);
    }
  }

  function pin(value) {
    if (!value || typeof value.requestid !== "string" || !requestIdPattern.test(value.requestid) ||
        typeof value.cid !== "string" || !cidPattern.test(value.cid) ||
        typeof value.name !== "string" || value.name.length > 255 ||
        !["pinned", "pinning", "deleting"].includes(value.status) ||
        typeof value.created !== "string" || !Number.isFinite(Date.parse(value.created))) {
      throw new GuestDashboardError("The service returned invalid pin information.", 503);
    }
    return { requestid: value.requestid, cid: value.cid, name: value.name, status: value.status, created: value.created };
  }

  function tokenRecord(value, includeToken = false) {
    if (!value || typeof value.id !== "string" || !objectIdPattern.test(value.id) ||
        typeof value.name !== "string" || value.name.length > 100 ||
        !Array.isArray(value.scopes) || value.scopes.some((scope) => typeof scope !== "string") ||
        typeof value.revoked !== "boolean" || typeof value.created !== "string" ||
        !Number.isFinite(Date.parse(value.created)) ||
        (value.lastUsed !== null && (typeof value.lastUsed !== "string" || !Number.isFinite(Date.parse(value.lastUsed)))) ||
        (includeToken && (typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)))) {
      throw new GuestDashboardError("The service returned invalid token information.", 503);
    }
    return {
      id: value.id, name: value.name, scopes: value.scopes, created: value.created,
      lastUsed: value.lastUsed, revoked: value.revoked, ...(includeToken ? { token: value.token } : {}),
    };
  }

  async function page(ownerId, path, before, pattern, map) {
    if (!validCursor(before, pattern)) throw new GuestDashboardError("Invalid page cursor.", 400);
    const url = new URL(path, apiUrl);
    if (before !== undefined) url.searchParams.set("before", before);
    const data = await request(ownerId, `${url.pathname}${url.search}`);
    if (!data || !Array.isArray(data.results) || data.results.length > 100 ||
        !(data.next === null || (typeof data.next === "string" && pattern.test(data.next)))) {
      throw new GuestDashboardError("The service returned invalid page information.", 503);
    }
    return { results: data.results.map((item) => map(item)), next: data.next };
  }

  return {
    gateway,
    maxUploadBytes,
    async account(ownerId) {
      const value = await request(ownerId, "/account");
      if (!value || !validBytes(value.usedBytes) || !validBytes(value.capacityBytes) || value.capacityBytes === 0) {
        throw new GuestDashboardError("The service returned invalid quota information.", 503);
      }
      return { usedBytes: value.usedBytes, capacityBytes: value.capacityBytes };
    },
    pins: (ownerId, before) => page(ownerId, "/pins", before, pinCursorPattern, pin),
    async addPin(ownerId, value) {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).some((key) => !["cid", "name"].includes(key)) ||
          typeof value.cid !== "string" || !cidPattern.test(value.cid) ||
          (value.name !== undefined && (typeof value.name !== "string" || value.name.length > 255))) {
        throw new GuestDashboardError("Provide a valid CID and optional name.", 400);
      }
      return pin(await request(ownerId, "/pins", {
        method: "POST", contentType: "application/json", body: JSON.stringify(value), timeout: 300000,
      }));
    },
    async upload(ownerId, body, contentType, contentLength) {
      if (typeof contentType !== "string" || !/^multipart\/form-data;\s*boundary=.{1,200}$/i.test(contentType)) {
        throw new GuestDashboardError("A multipart file upload is required.", 415);
      }
      if (typeof contentLength !== "string" || !/^\d+$/.test(contentLength)) {
        throw new GuestDashboardError("Upload size is required.", 411);
      }
      const length = Number(contentLength);
      if (!Number.isSafeInteger(length) || length > maxUploadBytes + 65536) {
        throw new GuestDashboardError("The upload exceeds the size limit.", 413);
      }
      return pin(await request(ownerId, "/pins", { method: "POST", body, contentType, timeout: 300000 }));
    },
    async removePin(ownerId, id) {
      if (typeof id !== "string" || !requestIdPattern.test(id)) throw new GuestDashboardError("Invalid pin request ID.", 400);
      const value = await request(ownerId, `/pins/${id}`, { method: "DELETE", timeout: 300000 });
      if (!value || value.requestid !== id || value.status !== "unpinned") {
        throw new GuestDashboardError("The removal could not be confirmed. Check your pins before retrying.", 503);
      }
      return { requestid: id, status: "unpinned" };
    },
    tokens: (ownerId, before) => page(ownerId, "/tokens", before, objectIdPattern, tokenRecord),
    async createToken(ownerId, value) {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).some((key) => !["name", "scopes"].includes(key)) ||
          typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 100 ||
          !Array.isArray(value.scopes) || !value.scopes.length ||
          value.scopes.some((scope) => !guestScopes.includes(scope)) ||
          new Set(value.scopes).size !== value.scopes.length) {
        throw new GuestDashboardError("Provide a token name and valid permissions.", 400);
      }
      return tokenRecord(await request(ownerId, "/tokens", {
        method: "POST", contentType: "application/json", body: JSON.stringify(value),
      }), true);
    },
    async revokeToken(ownerId, id) {
      if (typeof id !== "string" || !objectIdPattern.test(id)) throw new GuestDashboardError("Invalid token ID.", 400);
      await request(ownerId, `/tokens/${id}`, { method: "DELETE" });
    },
  };
}
