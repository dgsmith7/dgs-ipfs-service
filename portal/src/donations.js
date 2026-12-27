import { readFile } from "node:fs/promises";
import { validInvitationEmail } from "./invitation-requests.js";

export async function loadZelleQr(enabled = "false", path = new URL("../private/zelle-qr.png", import.meta.url)) {
  if (!["true", "false"].includes(enabled)) throw new Error("PORTAL_DONATION_ZELLE_QR_ENABLED must be true or false");
  if (enabled === "false") return null;
  const image = await readFile(path);
  if (image.length > 1024 * 1024 || image.length < 45 ||
      !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      image.readUInt32BE(8) !== 13 || image.toString("ascii", 12, 16) !== "IHDR" ||
      image.readUInt32BE(image.length - 12) !== 0 ||
      image.toString("ascii", image.length - 8, image.length - 4) !== "IEND") {
    throw new Error("Zelle QR image must be a PNG no larger than 1 MB");
  }
  return image;
}

export function donationOptions(env = {}) {
  const paypal = env.PORTAL_DONATION_PAYPAL?.trim() || null;
  const zelle = env.PORTAL_DONATION_ZELLE?.trim() || null;
  const bitcoin = env.PORTAL_DONATION_BITCOIN?.trim() || null;
  const ethereum = env.PORTAL_DONATION_ETHEREUM?.trim() || null;
  const arbitrum = env.PORTAL_DONATION_ARBITRUM?.trim() || null;

  if (paypal) {
    let url;
    try { url = new URL(paypal); }
    catch { throw new Error("PORTAL_DONATION_PAYPAL must be a valid HTTPS PayPal link"); }
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !(url.hostname === "paypal.me" || url.hostname === "paypal.com" || url.hostname.endsWith(".paypal.com")) ||
        url.pathname === "/") {
      throw new Error("PORTAL_DONATION_PAYPAL must be a valid HTTPS PayPal link");
    }
  }
  if (zelle && !validInvitationEmail(zelle) && !/^\+?[\d ()-]{7,30}$/.test(zelle)) {
    throw new Error("PORTAL_DONATION_ZELLE must be an email address or phone number");
  }
  if (bitcoin && !/^(?:bc1[ac-hj-np-z02-9]{11,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(bitcoin)) {
    throw new Error("PORTAL_DONATION_BITCOIN must look like a Bitcoin mainnet address");
  }
  if (ethereum && !/^0x[a-fA-F0-9]{40}$/.test(ethereum)) {
    throw new Error("PORTAL_DONATION_ETHEREUM must look like an Ethereum address");
  }
  if (arbitrum && !/^0x[a-fA-F0-9]{40}$/.test(arbitrum)) {
    throw new Error("PORTAL_DONATION_ARBITRUM must look like an Ethereum address");
  }
  return { paypal, zelle, bitcoin, ethereum, arbitrum };
}
