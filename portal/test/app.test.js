import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { createApp } from "../src/app.js";
import { createNodeMonitor, createStorageMonitor } from "../src/storage-monitor.js";

async function serve(t, fetchImpl, isDevelopment = false, options = {}) {
  const warnings = [];
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready",
    fetchImpl,
    isDevelopment,
    logger: { warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args) },
    ...options,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { base: `http://127.0.0.1:${server.address().port}`, warnings };
}

test("dashboard storage requires a session and hides upstream failures", async (t) => {
  let calls = 0;
  const { base, warnings } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    adminAuth: { session: async (token) => token === "valid" },
    authOrigin: "http://localhost:3000",
    storageMonitor: async () => { calls++; throw new Error("private diagnostic"); },
  });
  const anonymous = await fetch(`${base}/admin/storage`);
  assert.equal(anonymous.status, 401);
  assert.equal(calls, 0);
  const result = await fetch(`${base}/admin/storage`, { headers: { Cookie: "smitty_session=valid" } });
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { error: "Storage monitoring unavailable" });
  assert.equal(warnings.length, 1);
});

test("node monitoring requires an administrator session and hides upstream failures", async (t) => {
  let calls = 0;
  const { base, warnings } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    adminAuth: { session: async (token) => token === "valid" },
    authOrigin: "http://localhost:3000",
    nodeMonitor: async () => { calls++; throw new Error("private diagnostic"); },
  });
  assert.equal((await fetch(`${base}/admin/node`)).status, 401);
  assert.equal(calls, 0);
  const result = await fetch(`${base}/admin/node`, { headers: { Cookie: "smitty_session=valid" } });
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { error: "Node monitoring unavailable" });
  assert.equal(warnings.length, 1);
});

test("authenticated dashboard receives monitoring metrics without the server-side token", async (t) => {
  const token = "z".repeat(43);
  const metrics = {
    quotas: { admin: { usedBytes: 4, capacityBytes: 10 }, guests: { usedBytes: 0, capacityBytes: 5 } },
    repository: { sizeBytes: 6, storageTargetBytes: 20 },
    disks: {
      "kubo-volume": { totalBytes: 100, availableBytes: 25, usedPercent: 75 },
      "upload-filesystem": { totalBytes: 100, availableBytes: 50, usedPercent: 50 },
    },
  };
  const monitor = createStorageMonitor({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      return Response.json({ ...metrics, token: "not for the browser" });
    },
  });
  const { base } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    adminAuth: { session: async (value) => value === "valid" },
    authOrigin: "http://localhost:3000",
    storageMonitor: monitor,
  });
  const response = await fetch(`${base}/admin/storage`, { headers: { Cookie: "smitty_session=valid" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), metrics);
});

test("authenticated dashboard receives node metrics without the server-side token", async (t) => {
  const token = "z".repeat(43);
  const metrics = {
    node: {
      peerCount: 1, version: "0.43.2", startedAt: "2026-01-01T00:00:00.000Z",
      bandwidth: { totalInBytes: 4, totalOutBytes: 5, rateInBytesPerSecond: 1, rateOutBytesPerSecond: 2 },
    },
    pins: { pinned: 1, pinning: 0, deleting: 0, failedPending: 0, missingRoots: 0, extraRoots: 1 },
  };
  const nodeMonitor = createNodeMonitor({
    apiReadyUrl: "http://app:3000/health/ready", token,
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      return Response.json({ ...metrics, token: "not for the browser" });
    },
  });
  const { base } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    adminAuth: { session: async (value) => value === "valid" },
    authOrigin: "http://localhost:3000",
    nodeMonitor,
  });
  const response = await fetch(`${base}/admin/node`, { headers: { Cookie: "smitty_session=valid" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), metrics);
});

test("dashboard renders fresh readings and hides them after a failed refresh", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const script = await (await fetch(`${base}/admin-dashboard.js`)).text();
  const elements = new Map([
    "storage-status", "storage-details", "refresh-storage", "admin-quota", "guest-quota",
    "repository-size", "volume-capacity", "upload-capacity",
    "node-status", "node-details", "refresh-node", "node-connection", "node-peers", "node-version", "node-uptime",
    "node-bandwidth", "node-traffic", "pin-completed", "pin-pending", "pin-failed", "pin-missing", "pin-extra",
    "admin-quota-meter", "guest-quota-meter", "repository-meter", "volume-meter", "upload-meter",
  ].map((id) => [id, { textContent: "", hidden: false, disabled: false, dataset: {} }]));
  for (const id of ["refresh-storage", "refresh-node"]) {
    elements.get(id).addEventListener = (_event, callback) => { elements.get(id).click = callback; };
  }
  let available = true;
  const metrics = {
    quotas: { admin: { usedBytes: 1e9, capacityBytes: 6e9 }, guests: { usedBytes: 4e6, capacityBytes: 2e9 } },
    repository: { sizeBytes: 1e9, storageTargetBytes: 10e9 },
    disks: {
      "kubo-volume": { usedPercent: 75, availableBytes: 5e9, totalBytes: 20e9 },
      "upload-filesystem": { usedPercent: 50, availableBytes: 10e9, totalBytes: 20e9 },
    },
  };
  const nodeMetrics = {
    node: {
      peerCount: 0, version: "0.43.2", startedAt: "2026-01-01T00:00:00.000Z",
      bandwidth: { totalInBytes: 100, totalOutBytes: 200, rateInBytesPerSecond: 1, rateOutBytesPerSecond: 2 },
    },
    pins: { pinned: 2, pinning: 1, deleting: 0, failedPending: 1, missingRoots: 0, extraRoots: 1 },
  };
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) },
    fetch: async (url) => available ? Response.json(url === "/admin/node" ? nodeMetrics : metrics) : new Response(null, { status: 503 }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.get("storage-details").hidden, false);
  assert.equal(elements.get("admin-quota").textContent, "1.00 GB used of 6.00 GB");
  assert.equal(elements.get("guest-quota").textContent, "4.00 MB used of 2.00 GB");
  assert.match(elements.get("volume-capacity").textContent, /^75% used/);
  assert.equal(elements.get("admin-quota-meter").value, 1 / 6);
  assert.equal(elements.get("volume-meter").value, 0.75);
  assert.equal(elements.get("upload-meter").value, 0.5);
  assert.equal(elements.get("node-details").hidden, false);
  assert.match(elements.get("node-connection").textContent, /no peers connected/);
  assert.match(elements.get("node-status").textContent, /Attention/);
  assert.equal(elements.get("node-status").dataset.state, "unavailable");
  assert.equal(elements.get("pin-failed").textContent, "1");
  metrics.quotas.admin.usedBytes = 7e9;
  metrics.repository.storageTargetBytes = 0;
  await elements.get("refresh-storage").click();
  assert.equal(elements.get("admin-quota-meter").value, 1);
  assert.match(elements.get("admin-quota").textContent, /7.00 GB used of 6.00 GB/);
  assert.equal(elements.get("repository-meter").hidden, true);
  available = false;
  await elements.get("refresh-storage").click();
  assert.equal(elements.get("storage-details").hidden, true);
  assert.match(elements.get("storage-status").textContent, /unavailable/);
  await elements.get("refresh-node").click();
  assert.equal(elements.get("node-details").hidden, true);
  assert.match(elements.get("node-status").textContent, /unavailable/);
});

test("public page uses the existing branding and a restrictive content security policy", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  const html = await page.text();
  assert.match(html, /invitation/);
  assert.doesNotMatch(html, /id="status"|Art &middot; IPFS &middot; Community|A small home for creative work/);
  assert.match(html, /IPFS content is public/);
  const image = await fetch(`${base}/brand/smittys.png`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${base}/status.js`)).status, 200);
  assert.match(html, /href="\/api\.html"/);
  assert.match(html, /href="\/nodeinfo"/);
  assert.match(html, /href="\/request-invitation\.html"/);
  assert.match(html, /href="\/guest-login\.html">Artist sign in/);
  assert.match(html, /href="\/login\.html">Administrator sign in/);
  const disabled = await fetch(`${base}/invitation-requests`, { method: "POST" });
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).code, "not_enabled");
});

test("artist and administrator dashboards show their logout control near the top", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    authOrigin: "http://localhost:3000",
    adminAuth: { session: async (token) => token === "valid" },
    guestAuth: { session: async (token) => token === "valid" ? { email: "artist@example.test" } : null },
    guestRegistration: async () => {},
  });
  for (const [path, cookie, id] of [
    ["/admin", "smitty_session=valid", "logout"],
    ["/guest", "smitty_guest_session=valid", "guest-logout"],
  ]) {
    const response = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`<h1>[^<]+</h1>\\s*<button id="${id}" type="button">Log out</button>`));
    assert.equal(html.split(`id="${id}"`).length - 1, 1);
    assert.match(html, new RegExp(`id="${id}-result" role="status"`));
  }
});

test("artist and administrator logout return home only after a successful request", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  for (const [scriptPath, buttonId, resultId, logoutPath] of [
    ["/logout.js", "logout", "logout-result", "/auth/logout"],
    ["/guest-account.js", "guest-logout", "guest-logout-result", "/guest/logout"],
  ]) {
    const script = await (await fetch(`${base}${scriptPath}`)).text();
    const button = { addEventListener(_event, listener) { this.click = listener; } };
    const result = { textContent: "" };
    const account = { textContent: "" };
    const elements = new Map([[buttonId, button], [resultId, result], ["guest-account-status", account]]);
    let destination;
    let successful = false;
    runInNewContext(script, {
      document: { getElementById: (id) => elements.get(id) },
      location: { assign: (value) => { destination = value; } },
      fetch: async (url, options) => {
        if (url === "/guest/me") return Response.json({ email: "artist@example.test" });
        assert.equal(url, logoutPath);
        assert.equal(options.method, "POST");
        return new Response(null, { status: successful ? 200 : 503 });
      },
    });
    await button.click({ currentTarget: button });
    assert.equal(destination, undefined);
    assert.equal(button.disabled, false);
    assert.match(result.textContent, /sign out/i);
    successful = true;
    await button.click({ currentTarget: button });
    assert.equal(destination, "/");
  }
});

test("invitation form submits the requested context and reports a saved request", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const page = await (await fetch(`${base}/request-invitation.html`)).text();
  assert.match(page, /Who are you, how might we know each other, and how might we help one another/);
  const script = await (await fetch(`${base}/request-invitation.js`)).text();
  const button = { disabled: false };
  const form = {
    addEventListener(_name, listener) { this.submit = listener; },
    querySelector() { return button; },
    reset() { this.resetCalled = true; },
  };
  const elements = new Map([
    ["invitation-request", form], ["request-result", { textContent: "" }],
    ["request-name", { value: "Artist" }], ["request-email", { value: "artist@example.test" }],
    ["request-context", { value: "We met through art." }], ["request-website", { value: "" }],
  ]);
  let submitted;
  let responseStatus = "received";
  let httpStatus = 201;
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) },
    fetch: async (url, options) => {
      submitted = { url, body: JSON.parse(options.body) };
      return Response.json({ status: responseStatus, code: responseStatus }, { status: httpStatus });
    },
  });
  await form.submit({ preventDefault() {}, currentTarget: form });
  assert.equal(submitted.url, "/invitation-requests");
  assert.equal(submitted.body.context, "We met through art.");
  assert.equal(form.resetCalled, true);
  assert.match(elements.get("request-result").textContent, /saved for review/);
  assert.equal(button.disabled, false);
  form.resetCalled = false;
  responseStatus = "unexpected";
  await form.submit({ preventDefault() {}, currentTarget: form });
  assert.equal(form.resetCalled, false);
  assert.match(elements.get("request-result").textContent, /could not confirm/);
  responseStatus = "not_enabled";
  httpStatus = 503;
  await form.submit({ preventDefault() {}, currentTarget: form });
  assert.match(elements.get("request-result").textContent, /not enabled/);
});

test("invitation inbox renders untrusted messages as text and confirms deletion", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const script = await (await fetch(`${base}/admin-invitations.js`)).text();
  function element() {
    return {
      children: [], textContent: "", disabled: false,
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(_name, listener) { this.click = listener; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const status = element();
  const list = element();
  const refresh = element();
  const elements = new Map([["invitation-status", status], ["invitation-list", list], ["refresh-invitations", refresh]]);
  let removed = false;
  let savedDraft;
  let confirmResult = false;
  const message = "<img src=x onerror=alert(1)>";
  runInNewContext(script, {
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => element(),
      createTextNode: (text) => ({ textContent: text }),
    },
    confirm: () => confirmResult,
    fetch: async (url, options = {}) => {
      if (options.method === "DELETE") { removed = true; return new Response(null, { status: 204 }); }
      if (options.method === "PUT") {
        savedDraft = { url, body: JSON.parse(options.body) };
        return new Response(null, { status: 204 });
      }
      return Response.json({ requests: removed ? [] : [{
        id: "0123456789abcdef01234567", name: "Artist", email: "artist@example.test",
        context: message, draftMessage: message, created: "2026-01-01T00:00:00Z", notification: "pending",
      }] });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(list.children.length, 1);
  const card = list.children[0];
  assert.equal(card.children[3].children[1].textContent, message);
  assert.equal("innerHTML" in card.children[3], false);
  assert.equal(card.children[6].value, message);
  card.children[6].value = "A personal welcome";
  card.children[6].click();
  refresh.click();
  assert.equal(list.children[0], card);
  await card.children[7].click();
  assert.equal(savedDraft.url, "/admin/invitation-requests/0123456789abcdef01234567/draft");
  assert.equal(savedDraft.body.message, "A personal welcome");
  assert.match(card.children[8].textContent, /No invitation has been sent/);
  confirmResult = true;
  await card.children.at(-1).click();
  assert.equal(removed, true);
  assert.equal(list.children.length, 0);
  assert.equal(status.textContent, "No invitation requests.");
});

test("invitation inbox requires separate approval and send confirmations", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const script = await (await fetch(`${base}/admin-invitations.js`)).text();
  function element() {
    return {
      children: [], textContent: "", disabled: false,
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(_name, listener) { this.click = listener; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const elements = new Map([
    ["invitation-status", element()], ["invitation-list", element()], ["refresh-invitations", element()],
  ]);
  const calls = [];
  let confirmed = false;
  runInNewContext(script, {
    document: {
      getElementById: (id) => elements.get(id), createElement: () => element(),
      createTextNode: (text) => ({ textContent: text }),
    },
    confirm: () => confirmed,
    fetch: async (url, options = {}) => {
      if (options.method) {
        calls.push({ url, options });
        return options.method === "PUT" || url.endsWith("/approve") ?
          new Response(null, { status: 204 }) : Response.json({ status: "accepted" });
      }
      return Response.json({ deliveryEnabled: true, requests: [{
        id: "0123456789abcdef01234567", name: "Artist", email: "artist@example.test",
        context: "Hello", draftMessage: "Welcome", created: "2026-01-01T00:00:00Z", notification: "sent",
        approval: null,
      }] });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const card = elements.get("invitation-list").children[0];
  const draft = card.children[6];
  const approve = card.children[10];
  const send = card.children[11];
  await approve.click();
  assert.equal(calls.length, 0);
  draft.value = "Unsaved change";
  confirmed = true;
  await approve.click();
  assert.equal(calls.length, 0);
  assert.match(card.children[8].textContent, /Save your message/);
  await card.children[7].click();
  await approve.click();
  assert.equal(calls[1].url, "/admin/invitation-requests/0123456789abcdef01234567/approve");
  assert.deepEqual(JSON.parse(calls[1].options.body), { email: "artist@example.test", message: "Unsaved change" });
  assert.equal(send.hidden, false);
  assert.equal(calls.length, 2);
  confirmed = false;
  await send.click();
  assert.equal(calls.length, 2);
  confirmed = true;
  await send.click();
  assert.equal(calls[2].url, "/admin/invitation-requests/0123456789abcdef01234567/send");
  assert.match(card.children[9].textContent, /not guaranteed/);
});

test("invitation delivery cannot be enabled without guest access and remains disabled by default", async (t) => {
  assert.throws(() => createApp({
    apiReadyUrl: "http://app:3000/health/ready", authOrigin: "http://localhost:3000",
    adminAuth: {}, invitationRequests: {}, invitationDelivery: { send() {}, cancel() {} },
  }), /requires administrator access, request intake, guest access, and the artist dashboard/);
  let approved = false;
  const { base } = await serve(t, async () => Response.json({ status: "ready" }), true, {
    adminAuth: { session: async (token) => token === "valid" }, authOrigin: "http://localhost:3000",
    invitationRequests: { async approve() { approved = true; }, async list() { return []; } },
  });
  const headers = { Cookie: "smitty_session=valid", Origin: "http://localhost:3000", "Content-Type": "application/json" };
  const result = await fetch(`${base}/admin/invitation-requests/0123456789abcdef01234567/approve`, {
    method: "POST", headers, body: JSON.stringify({ email: "artist@example.test", message: "" }),
  });
  assert.equal(result.status, 503);
  assert.equal(approved, false);
  const inbox = await fetch(`${base}/admin/invitation-requests`, { headers });
  assert.equal((await inbox.json()).deliveryEnabled, false);
});

test("invitation cancellation requires confirmation and reports the result", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const script = await (await fetch(`${base}/admin-invitations.js`)).text();
  function element() {
    return {
      children: [], textContent: "", disabled: false,
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(_name, listener) { this.click = listener; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const elements = new Map([
    ["invitation-status", element()], ["invitation-list", element()], ["refresh-invitations", element()],
  ]);
  let confirmed = false;
  let cancelled = false;
  runInNewContext(script, {
    document: {
      getElementById: (id) => elements.get(id), createElement: () => element(),
      createTextNode: (text) => ({ textContent: text }),
    },
    confirm: () => confirmed,
    fetch: async (url, options = {}) => {
      if (options.method === "POST") {
        assert.match(url, /\/cancel$/);
        cancelled = true;
        return Response.json({ status: "cancelled" });
      }
      return Response.json({ deliveryEnabled: true, requests: [{
        id: "0123456789abcdef01234567", name: "Artist", email: "artist@example.test",
        context: "Hello", draftMessage: "", created: "2026-01-01T00:00:00Z", notification: "sent",
        approval: { deliveryStatus: "uncertain" },
      }] });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const card = elements.get("invitation-list").children[0];
  const cancel = card.children.find((child) => child.textContent === "Cancel invitation");
  await cancel.click();
  assert.equal(cancelled, false);
  confirmed = true;
  await cancel.click();
  assert.equal(cancelled, true);
  assert.equal(cancel.hidden, true);
  assert.match(card.children[9].textContent, /new request/);
});

test("node info page presents identity and bounded status without private metrics", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const page = await fetch(`${base}/nodeinfo`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Node identity/);
  assert.match(html, /id="status"/);
  assert.match(html, /Does not verify content or independent copies/);
  assert.match(html, /href="\/donate\.html">Support Smitty's/);
  assert.doesNotMatch(html, /bandwidth|disk space/i);
  assert.equal((await fetch(`${base}/nodeinfo.js`)).status, 200);
  const examples = await (await fetch(`${base}/api.html`)).text();
  assert.match(examples, /href="\/donate\.html">Support Smitty's/);
  assert.match(examples, /create an API token/);
});

test("status indicator reports online and unavailable states", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const script = await (await fetch(`${base}/status.js`)).text();
  for (const [response, expectedState, expectedText] of [
    [Response.json({ status: "ready" }), "ready", "Pinning service online"],
    [Response.json({ status: "unavailable" }, { status: 503 }), "unavailable", "Pinning service unavailable"],
  ]) {
    const status = { textContent: "", dataset: {} };
    runInNewContext(script, {
      document: { getElementById: () => status },
      fetch: async () => response,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(status.dataset.state, expectedState);
    assert.equal(status.textContent, expectedText);
  }
});

test("node identity is minimal and concurrent lookups are shared", async (t) => {
  const peerId = `12D3KooW${"a".repeat(44)}`;
  let calls = 0;
  const { base } = await serve(t, async (url, options) => {
    calls++;
    assert.equal(url.href, "http://app:3000/health/node-info");
    assert.equal(options.redirect, "error");
    await new Promise((resolve) => setTimeout(resolve, 40));
    return Response.json({ peerId, addresses: ["private"] });
  });
  const responses = await Promise.all([fetch(`${base}/node-identity`), fetch(`${base}/node-identity`)]);
  assert.equal(calls, 1);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { peerId });
  }
  await fetch(`${base}/node-identity`);
  assert.equal(calls, 1);
});

test("node identity failures do not expose upstream details", async (t) => {
  for (const reply of [
    () => new Response("private diagnostics", { status: 503 }),
    () => Response.json({ peerId: "<script>", private: "secret" }),
    () => { throw new Error("private connection detail"); },
  ]) {
    await t.test("reports unavailable", async (t) => {
      const { base, warnings } = await serve(t, async () => reply());
      const result = await fetch(`${base}/node-identity`);
      assert.equal(result.status, 503);
      assert.deepEqual(await result.json(), { error: "Node identity unavailable" });
      assert.equal(warnings.length, 1);
    });
  }
});

test("local preview serves its stylesheet without requesting HTTPS upgrades", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }), true);
  const page = await fetch(base);
  assert.doesNotMatch(page.headers.get("content-security-policy"), /upgrade-insecure-requests/);
  assert.equal(page.headers.get("strict-transport-security"), null);
  const stylesheet = await fetch(`${base}/style.css`);
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get("content-type"), /^text\/css/);
  assert.match(await stylesheet.text(), /#e6b300/);
});

test("production retains HTTPS security headers", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const page = await fetch(base);
  assert.match(page.headers.get("content-security-policy"), /upgrade-insecure-requests/);
  assert.match(page.headers.get("strict-transport-security"), /max-age=/);
});

test("documented Node.js example sends a bearer-authenticated pin request", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const page = await fetch(`${base}/api.html`);
  assert.equal(page.status, 200);
  const html = await page.text();
  const example = html.match(/<code id="node-example">([\s\S]*?)<\/code>/)?.[1];
  assert.ok(example);
  let captured;
  const context = {
    process: { env: { IPFS_API_URL: "https://example.test", IPFS_API_TOKEN: "test-token" } },
    fetch: async (url, options) => {
      captured = { url, options };
      return Response.json({ status: "pinned" }, { status: 202 });
    },
    console: { log() {} },
  };
  await runInNewContext(`(async () => { ${example} })()`, context);
  assert.equal(captured.url, "https://example.test/pins");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers.Authorization, "Bearer test-token");
  assert.deepEqual(JSON.parse(captured.options.body), { cid: "CID_TO_PIN", name: "my-art" });
});

test("documented Node.js upload and management examples send the intended requests", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const html = await (await fetch(`${base}/api.html`)).text();
  const upload = html.match(/<code id="node-upload-example">([\s\S]*?)<\/code>/)?.[1];
  const manage = html.match(/<code id="node-manage-example">([\s\S]*?)<\/code>/)?.[1];
  assert.ok(upload);
  assert.ok(manage);
  const calls = [];
  const context = {
    process: { env: { IPFS_API_URL: "https://example.test", IPFS_API_TOKEN: "test-token" } },
    FormData,
    openAsBlob: async (path, options) => {
      assert.equal(path, "art.html");
      assert.equal(options.type, "text/html");
      return new Blob(["art"], options);
    },
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({ status: "ok" });
    },
    console: { log() {} },
  };
  await runInNewContext(`(async () => { ${upload.replace('import { openAsBlob } from "node:fs";', "")} })()`, context);
  await runInNewContext(`(async () => { ${manage} })()`, context);
  assert.deepEqual(calls.map(({ url, options }) => [url, options.method]), [
    ["https://example.test/pins", "POST"],
    ["https://example.test/pins", "GET"],
    ["https://example.test/pins/REQUEST_ID", "GET"],
    ["https://example.test/pins/REQUEST_ID", "DELETE"],
  ]);
  for (const { options } of calls) assert.equal(options.headers.Authorization, "Bearer test-token");
  assert.equal(calls[0].options.body.get("file").name, "art.html");
  assert.equal(await calls[0].options.body.get("file").text(), "art");
  assert.equal(calls[0].options.body.get("name"), "my-art");
  assert.equal(Object.keys(calls[0].options.headers).length, 1);
});

test("documented directory example uploads relative paths with a bearer token", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const html = await (await fetch(`${base}/api.html`)).text();
  const example = html.match(/<code id="node-directory-example">([\s\S]*?)<\/code>/)?.[1];
  assert.ok(example);
  let captured;
  await runInNewContext(`(async () => { ${example.replace('import { openAsBlob } from "node:fs";', "")} })()`, {
    process: { env: { IPFS_API_URL: "https://example.test", IPFS_API_TOKEN: "test-token" } },
    FormData,
    openAsBlob: async (path) => new Blob([path]),
    fetch: async (url, options) => {
      captured = { url, options };
      return Response.json({ status: "pinned" }, { status: 202 });
    },
    console: { log() {} },
  });
  assert.equal(captured.url, "https://example.test/pins/directory");
  assert.equal(captured.options.headers.Authorization, "Bearer test-token");
  assert.deepEqual(captured.options.body.getAll("files").map((file) => file.name), ["1.json", "7.json", "sub%2Fother.json"]);
  assert.equal(captured.options.body.get("name"), "collection-metadata");
});

test("language buttons switch examples independently and preserve a no-script fallback", async (t) => {
  const { base } = await serve(t, async () => Response.json({ status: "ready" }));
  const html = await (await fetch(`${base}/api.html`)).text();
  const script = await (await fetch(`${base}/examples.js`)).text();
  const groups = [...html.matchAll(/<div class="code-examples">([\s\S]*?)<\/pre>\s*<\/div>/g)];
  assert.equal(groups.length, 4);
  const panels = new Map();
  const selectors = groups.map((match) => {
    assert.match(match[1], /class="language-selector"[^>]* hidden/);
    for (const [, id] of match[1].matchAll(/<pre id="([^"]+)">/g)) panels.set(id, { hidden: false });
    const buttons = [...match[1].matchAll(/<button[^>]*aria-controls="([^"]+)"[^>]*>/g)].map(([, id]) => ({
      id,
      getAttribute(name) { assert.equal(name, "aria-controls"); return this.id; },
      setAttribute(name, value) { assert.equal(name, "aria-pressed"); this.pressed = value; },
      addEventListener(name, callback) { assert.equal(name, "click"); this.click = callback; },
    }));
    assert.equal(buttons.length, 3);
    const selector = { hidden: true, querySelectorAll: () => buttons };
    return { buttons, selector, querySelector: () => selector };
  });
  runInNewContext(script, {
    document: {
      querySelectorAll: () => selectors,
      getElementById: (id) => panels.get(id),
    },
  });
  for (const { buttons, selector } of selectors) {
    assert.equal(selector.hidden, false);
    assert.equal(buttons[0].pressed, "true");
    assert.equal(panels.get(buttons[0].id).hidden, false);
    assert.equal(panels.get(buttons[1].id).hidden, true);
    assert.equal(panels.get(buttons[2].id).hidden, true);
  }
  selectors[0].buttons[1].click();
  assert.equal(selectors[0].buttons[1].pressed, "true");
  assert.equal(panels.get("cid-curl").hidden, true);
  assert.equal(panels.get("cid-node").hidden, false);
  assert.equal(panels.get("upload-curl").hidden, false);
  selectors[0].buttons[2].click();
  assert.equal(selectors[0].buttons[2].pressed, "true");
  assert.equal(panels.get("cid-node").hidden, true);
  assert.equal(panels.get("cid-python").hidden, false);
});

test("readiness responses are minimal, cached and shared between concurrent requests", async (t) => {
  let calls = 0;
  const { base } = await serve(t, async (_url, options) => {
    calls++;
    assert.equal(options.redirect, "error");
    await new Promise((resolve) => setTimeout(resolve, 40));
    return Response.json({ status: "ready", secret: "not for visitors" });
  });
  const responses = await Promise.all([fetch(`${base}/status`), fetch(`${base}/status`)]);
  assert.equal(calls, 1);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "ready" });
  }
  await fetch(`${base}/status`);
  assert.equal(calls, 1);
});

test("unhealthy, invalid and unreachable upstreams are reported without internal details", async (t) => {
  for (const response of [
    () => new Response("private diagnostics", { status: 503 }),
    () => Response.json({ status: "not-ready", secret: "private" }),
    () => new Response("not JSON"),
    () => { throw new Error("private connection detail"); },
  ]) {
    await t.test("reports unavailable", async (t) => {
      const { base, warnings } = await serve(t, async () => response());
      const result = await fetch(`${base}/status`);
      assert.equal(result.status, 503);
      assert.deepEqual(await result.json(), { status: "unavailable" });
      assert.equal(warnings.length, 1);
    });
  }
});

test("readiness URL cannot contain credentials or use another protocol", () => {
  assert.throws(() => createApp({ apiReadyUrl: "file:///etc/passwd" }), /HTTP/);
  assert.throws(() => createApp({ apiReadyUrl: "https://user:pass@example.com/" }), /without credentials/);
});
