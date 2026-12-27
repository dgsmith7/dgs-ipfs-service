const element = (id) => document.getElementById(id);
let gatewayOrigin = null;
let pinCursor = null;
let tokenCursor = null;

function showActionError(status, error) {
  for (const id of ["guest-pin-result", "guest-upload-result", "guest-pins-status", "guest-token-result", "guest-tokens-status"]) {
    const other = element(id);
    if (other !== status && other.textContent === error.message) other.textContent = "";
  }
  status.textContent = error.message;
}

async function dashboardRequest(path, options = {}) {
  const response = await fetch(`/guest/dashboard${path}`, { cache: "no-store", ...options });
  if (response.status === 401) {
    location.assign("/guest-login.html");
    throw new Error("Your session has expired.");
  }
  if (!response.ok) {
    let message = "The operation could not be confirmed. Check your account before retrying.";
    try {
      const body = await response.json();
      if (typeof body.error === "string") message = body.error;
    } catch {
      // The service may return a non-JSON proxy error.
    }
    throw new Error(message);
  }
  return response.status === 204 ? null : response.json();
}

function bytes(value) {
  if (value >= 1000000000) return `${(value / 1000000000).toFixed(2)} GB`;
  if (value >= 1000000) return `${(value / 1000000).toFixed(2)} MB`;
  if (value >= 1000) return `${(value / 1000).toFixed(2)} KB`;
  return `${value} bytes`;
}

async function loadQuota() {
  try {
    const quota = await dashboardRequest("/account");
    element("guest-quota").textContent = `${bytes(quota.usedBytes)} used of ${bytes(quota.capacityBytes)}.`;
  } catch (error) {
    element("guest-quota").textContent = `Storage unavailable: ${error.message}`;
  }
}

function textLine(label, value) {
  const line = document.createElement("p");
  const heading = document.createElement("strong");
  heading.textContent = `${label}: `;
  line.append(heading, document.createTextNode(value));
  return line;
}

function pinCard(pin) {
  const card = document.createElement("article");
  card.className = "guest-item";
  card.append(textLine("Name", pin.name), textLine("CID", pin.cid),
    textLine("Status", pin.status), textLine("Added", new Date(pin.created).toLocaleString()));
  if (gatewayOrigin && pin.status === "pinned") {
    const preview = document.createElement("a");
    preview.href = new URL(`/ipfs/${pin.cid}`, gatewayOrigin).href;
    preview.target = "_blank";
    preview.rel = "noopener noreferrer";
    preview.textContent = "Open preview in a new tab";
    card.append(preview, document.createTextNode(" "));
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove pin";
  remove.addEventListener("click", async () => {
    if (!confirm(`Remove the pin "${pin.name}"? This does not guarantee its removal from IPFS.`)) return;
    remove.disabled = true;
    try {
      await dashboardRequest(`/pins/${encodeURIComponent(pin.requestid)}`, { method: "DELETE" });
      await Promise.all([loadPins(true), loadQuota()]);
    } catch (error) {
      showActionError(element("guest-pins-status"), error);
      remove.disabled = false;
    }
  });
  card.append(remove);
  return card;
}

async function loadPins(reset = false) {
  const status = element("guest-pins-status");
  const more = element("guest-pins-more");
  const refresh = element("guest-pins-refresh");
  more.disabled = true;
  refresh.disabled = true;
  status.textContent = "Loading pins...";
  try {
    const query = !reset && pinCursor ? `?before=${encodeURIComponent(pinCursor)}` : "";
    const page = await dashboardRequest(`/pins${query}`);
    const list = element("guest-pins");
    if (reset) list.replaceChildren();
    for (const pin of page.results) list.append(pinCard(pin));
    pinCursor = page.next;
    more.hidden = !pinCursor;
    status.textContent = list.children.length ? `${list.children.length} pin(s) shown.` : "No pins yet.";
  } catch (error) {
    status.textContent = `Pins unavailable: ${error.message}`;
  } finally {
    more.disabled = false;
    refresh.disabled = false;
  }
}

function tokenCard(token) {
  const card = document.createElement("article");
  card.className = "guest-item";
  card.append(textLine("Name", token.name), textLine("Permissions", token.scopes.join(", ")),
    textLine("Created", new Date(token.created).toLocaleString()),
    textLine("Last used", token.lastUsed ? new Date(token.lastUsed).toLocaleString() : "Never"),
    textLine("Status", token.revoked ? "Revoked" : "Active"));
  if (!token.revoked) {
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "Revoke token";
    revoke.addEventListener("click", async () => {
      if (!confirm(`Revoke "${token.name}"? Programs using it will stop working.`)) return;
      revoke.disabled = true;
      try {
        await dashboardRequest(`/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
        await loadTokens(true);
      } catch (error) {
        showActionError(element("guest-tokens-status"), error);
        revoke.disabled = false;
      }
    });
    card.append(revoke);
  }
  return card;
}

async function loadTokens(reset = false) {
  const status = element("guest-tokens-status");
  const more = element("guest-tokens-more");
  const refresh = element("guest-tokens-refresh");
  more.disabled = true;
  refresh.disabled = true;
  status.textContent = "Loading tokens...";
  try {
    const query = !reset && tokenCursor ? `?before=${encodeURIComponent(tokenCursor)}` : "";
    const page = await dashboardRequest(`/tokens${query}`);
    const list = element("guest-tokens");
    if (reset) list.replaceChildren();
    for (const token of page.results) list.append(tokenCard(token));
    tokenCursor = page.next;
    more.hidden = !tokenCursor;
    status.textContent = list.children.length ? `${list.children.length} token(s) shown.` : "No API tokens yet.";
  } catch (error) {
    status.textContent = `Tokens unavailable: ${error.message}`;
  } finally {
    more.disabled = false;
    refresh.disabled = false;
  }
}

element("guest-pin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  const status = element("guest-pin-result");
  button.disabled = true;
  status.textContent = "Pinning content...";
  try {
    await dashboardRequest("/pins", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cid: element("guest-pin-cid").value.trim(), name: element("guest-pin-name").value }),
    });
    event.currentTarget.reset();
    status.textContent = "Pin request completed.";
    await Promise.all([loadPins(true), loadQuota()]);
  } catch (error) {
    showActionError(status, error);
  } finally {
    button.disabled = false;
  }
});

element("guest-upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  const status = element("guest-upload-result");
  button.disabled = true;
  status.textContent = "Uploading and pinning...";
  try {
    await dashboardRequest("/upload", { method: "POST", body: new FormData(event.currentTarget) });
    event.currentTarget.reset();
    status.textContent = "Upload and pin completed.";
    await Promise.all([loadPins(true), loadQuota()]);
  } catch (error) {
    showActionError(status, error);
  } finally {
    button.disabled = false;
  }
});

element("guest-token-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  const status = element("guest-token-result");
  const scopes = [...form.querySelectorAll('input[name="scope"]:checked')].map((input) => input.value);
  if (!scopes.length) {
    status.textContent = "Select at least one permission.";
    return;
  }
  button.disabled = true;
  status.textContent = "Creating token...";
  try {
    const token = await dashboardRequest("/tokens", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: element("guest-token-name").value, scopes }),
    });
    element("guest-token-value").value = token.token;
    element("guest-token-secret").hidden = false;
    status.textContent = "Token created. Copy it now; it will not be shown again.";
    form.reset();
    await loadTokens(true);
  } catch (error) {
    showActionError(status, error);
  } finally {
    button.disabled = false;
  }
});

element("guest-pins-more").addEventListener("click", () => loadPins());
element("guest-pins-refresh").addEventListener("click", () => loadPins(true));
element("guest-tokens-more").addEventListener("click", () => loadTokens());
element("guest-tokens-refresh").addEventListener("click", () => loadTokens(true));

async function initializeDashboard() {
  try {
    const config = await dashboardRequest("/config");
    gatewayOrigin = config.gatewayOrigin;
    element("guest-preview-note").textContent = gatewayOrigin ?
      "Previews open on a separate gateway. Only open content you trust." :
      "Preview links are unavailable until a separate gateway is configured.";
    element("guest-upload-limit").textContent = `Maximum file size: ${bytes(config.maxUploadBytes)}.`;
    await Promise.all([loadQuota(), loadPins(true), loadTokens(true)]);
  } catch (error) {
    element("guest-quota").textContent = `Artist dashboard unavailable: ${error.message}`;
    element("guest-pins-status").textContent = "Pins are unavailable.";
    element("guest-tokens-status").textContent = "Tokens are unavailable.";
    element("guest-upload-limit").textContent = "Upload limit unavailable.";
  }
}
initializeDashboard();
