import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import QRCode from "qrcode";
import { createApp } from "../src/app.js";
import { donationOptions, loadZelleQr } from "../src/donations.js";

test("donation settings are optional and reject unsafe or malformed destinations", () => {
  assert.deepEqual(donationOptions(), { paypal: null, zelle: null, bitcoin: null, ethereum: null, arbitrum: null });
  const env = {
    PORTAL_DONATION_PAYPAL: "https://www.paypal.com/donate/?hosted_button_id=example",
    PORTAL_DONATION_ZELLE: "artist@example.test",
    PORTAL_DONATION_BITCOIN: `bc1q${"q".repeat(38)}`,
    PORTAL_DONATION_ETHEREUM: `0x${"b".repeat(40)}`,
    PORTAL_DONATION_ARBITRUM: `0x${"a".repeat(40)}`,
  };
  assert.deepEqual(donationOptions(env), {
    paypal: env.PORTAL_DONATION_PAYPAL, zelle: env.PORTAL_DONATION_ZELLE,
    bitcoin: env.PORTAL_DONATION_BITCOIN, ethereum: env.PORTAL_DONATION_ETHEREUM, arbitrum: env.PORTAL_DONATION_ARBITRUM,
  });
  for (const bad of [
    { PORTAL_DONATION_PAYPAL: "javascript:alert(1)" },
    { PORTAL_DONATION_PAYPAL: "https://paypal.com.evil.example/donate" },
    { PORTAL_DONATION_PAYPAL: "https://attacker@paypal.com/donate" },
    { PORTAL_DONATION_ZELLE: "<script>" },
    { PORTAL_DONATION_BITCOIN: "not-an-address" },
    { PORTAL_DONATION_ETHEREUM: "0x1234" },
    { PORTAL_DONATION_ARBITRUM: "0x1234" },
  ]) assert.throws(() => donationOptions(bad));
});

test("Zelle QR is opt-in and invalid or missing images stop startup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zelle-qr-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "qr.png");
  assert.equal(await loadZelleQr(), null);
  await assert.rejects(loadZelleQr("yes", path), /must be true or false/);
  await assert.rejects(loadZelleQr("true", path), { code: "ENOENT" });
  await writeFile(path, "not a PNG");
  await assert.rejects(loadZelleQr("true", path), /must be a PNG/);
  await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await assert.rejects(loadZelleQr("true", path), /must be a PNG/);
  const image = await QRCode.toBuffer("sample");
  await writeFile(path, image);
  assert.deepEqual(await loadZelleQr("true", path), image);
});

test("public donation page and options work without administrator access", async (t) => {
  const app = createApp({
    apiReadyUrl: "http://app:3000/health/ready", isDevelopment: true,
    donations: donationOptions({
      PORTAL_DONATION_ZELLE: "artist@example.test",
      PORTAL_DONATION_ETHEREUM: `0x${"b".repeat(40)}`,
      PORTAL_DONATION_ARBITRUM: `0x${"a".repeat(40)}`,
    }),
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await (await fetch(base)).text();
  assert.match(home, /href="\/donate\.html"/);
  const page = await (await fetch(`${base}/donate.html`)).text();
  assert.match(page, /Donations are entirely voluntary/);
  assert.match(page, /Bitcoin network only/);
  assert.match(page, /Ethereum mainnet only/);
  assert.match(page, /Arbitrum One network only/);
  const response = await fetch(`${base}/donation-options`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    paypal: null, zelle: "artist@example.test", bitcoin: null,
    ethereum: `0x${"b".repeat(40)}`, arbitrum: `0x${"a".repeat(40)}`, zelleQr: false,
  });
  assert.equal((await fetch(`${base}/donation-qr/bitcoin`)).status, 404);
  assert.equal((await fetch(`${base}/donation-qr/zelle`)).status, 404);
  const image = await fetch(`${base}/donation-qr/arbitrum`);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("cache-control"), "no-store");
  const expected = await QRCode.toBuffer(`0x${"a".repeat(40)}`, {
    type: "png", errorCorrectionLevel: "M", margin: 4, width: 320,
  });
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), expected);
  const ethereumQr = await fetch(`${base}/donation-qr/ethereum`);
  assert.equal(ethereumQr.status, 200);
  const ethereumExpected = await QRCode.toBuffer(`0x${"b".repeat(40)}`, {
    type: "png", errorCorrectionLevel: "M", margin: 4, width: 320,
  });
  assert.deepEqual(Buffer.from(await ethereumQr.arrayBuffer()), ethereumExpected);
});

test("an enabled Zelle QR is available without a public text identifier", async (t) => {
  const image = await QRCode.toBuffer("sample");
  const app = createApp({ apiReadyUrl: "http://app:3000/health/ready", isDevelopment: true, zelleQr: image });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const options = await (await fetch(`${base}/donation-options`)).json();
  assert.equal(options.zelle, null);
  assert.equal(options.zelleQr, true);
  const response = await fetch(`${base}/donation-qr/zelle`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
});

test("donation page renders configured values as text and handles clipboard failure", async () => {
  const script = await readFile(new URL("../public/donate.js", import.meta.url), "utf8");
  function node() {
    return {
      textContent: "", hidden: false, events: {},
      addEventListener(name, callback) { this.events[name] = callback; },
    };
  }
  const names = ["donation-status", "donation-paypal", "donation-paypal-empty"];
  for (const method of ["zelle", "bitcoin", "ethereum", "arbitrum"]) {
    names.push(`donation-${method}`, `donation-${method}-empty`, `donation-${method}-details`,
      `donation-${method}-copy`, `donation-${method}-result`);
  }
  names.push("donation-zelle-qr", "donation-zelle-copyable", "donation-bitcoin-qr", "donation-ethereum-qr", "donation-arbitrum-qr");
  const elements = new Map(names.map((name) => [name, node()]));
  let copied;
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) },
    navigator: { clipboard: { async writeText(value) { copied = value; } } },
    fetch: async () => Response.json({
      paypal: "https://paypal.me/example", zelle: "artist@example.test",
      bitcoin: `bc1q${"q".repeat(38)}`, ethereum: `0x${"b".repeat(40)}`, arbitrum: null,
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.get("donation-paypal").href, "https://paypal.me/example");
  assert.equal(elements.get("donation-zelle").textContent, "artist@example.test");
  assert.equal(elements.get("donation-zelle-details").hidden, false);
  assert.equal(elements.get("donation-bitcoin-empty").hidden, true);
  assert.equal(elements.get("donation-bitcoin-qr").src, "/donation-qr/bitcoin");
  assert.equal(elements.get("donation-ethereum").textContent, `0x${"b".repeat(40)}`);
  assert.equal(elements.get("donation-ethereum-qr").src, "/donation-qr/ethereum");
  elements.get("donation-bitcoin-qr").events.error();
  assert.equal(elements.get("donation-bitcoin-qr").hidden, true);
  assert.match(elements.get("donation-bitcoin-result").textContent, /QR code unavailable/);
  await elements.get("donation-zelle-copy").events.click();
  assert.equal(copied, "artist@example.test");
  assert.match(elements.get("donation-zelle-result").textContent, /Copied/);

  const failElements = new Map(names.map((name) => [name, node()]));
  runInNewContext(script, {
    document: { getElementById: (id) => failElements.get(id) },
    navigator: {},
    fetch: async () => Response.json({ paypal: null, zelle: "artist@example.test", bitcoin: null, ethereum: null, arbitrum: null }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await failElements.get("donation-zelle-copy").events.click();
  assert.match(failElements.get("donation-zelle-result").textContent, /Select and copy/);
});

test("donation page displays a Zelle QR without requiring a text destination", async () => {
  const script = await readFile(new URL("../public/donate.js", import.meta.url), "utf8");
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      textContent: "", hidden: true, events: {},
      addEventListener(name, callback) { this.events[name] = callback; },
    });
    return elements.get(id);
  };
  runInNewContext(script, {
    document: { getElementById: element },
    navigator: {},
    fetch: async () => Response.json({ paypal: null, zelle: null, zelleQr: true, bitcoin: null, ethereum: null, arbitrum: null }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element("donation-zelle-details").hidden, false);
  assert.equal(element("donation-zelle-copyable").hidden, true);
  assert.equal(element("donation-zelle-qr").src, "/donation-qr/zelle");
  assert.equal(element("donation-zelle-qr").hidden, false);
  element("donation-zelle-qr").events.error();
  assert.equal(element("donation-zelle-qr").hidden, true);
  assert.match(element("donation-zelle-result").textContent, /unavailable/);
});
