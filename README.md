# Smitty's IPFS portal

This repository contains the public website and the artist and administrator interfaces for Smitty's invitation-oriented IPFS pinning service. The separate [ipfs-node repository](https://github.com/dgsmith7/ipfs-node) contains the Kubo node, pinning API, gateway, and deployment configuration.

**Launch status:** the local preview is not a production deployment. Guest access and invitation delivery are disabled by default. Do not send real invitations or enable guest workflows until the security, SMTP, origin-isolation, backup/restore, and external monitoring checks are complete.

## Project layout and development

| Path | Purpose |
| --- | --- |
| `portal/public/` | Public HTML, browser scripts, and styles |
| `portal/private/` | Session-protected dashboard pages; the optional Zelle image is ignored by Git |
| `portal/src/` | Server, authentication, invitation, dashboard, and donation services |
| `portal/test/` | Unit and optional isolated MongoDB integration tests |
| `portal/Containerfile` | Portal image definition |
| `public/images/smittys.png` | Brand image used by the portal and image build |

Use Node.js 22 or newer. From this repository's root:

```sh
cd portal
npm ci
npm test
```

Tests requiring `TEST_MONGO_URI` are skipped when it is not configured. Use only an isolated local test database: integration tests create and delete temporary databases.

For local development, set `API_READY_URL` to the pinning API's readiness URL and run `npm run dev` from `portal/`. Development mode listens only on `127.0.0.1` and disables HTTPS upgrade headers. Production uses `npm start` behind HTTPS. The public node-info page shows the peer ID and API readiness, not proof of content replication.

To build the optional portal image from this repository's root, Docker BuildKit must be enabled:

```sh
docker build --build-context brand=./public/images \
  -f portal/Containerfile -t dgs-ipfs-portal:local ./portal
```

The [ipfs-node repository](https://github.com/dgsmith7/ipfs-node) contains opt-in Compose overlays and operational instructions. Use a portal hostname distinct from the API/gateway hostname. Do not point the portal at Kubo RPC: it expects the pinning API's `/health/ready` endpoint and obtains the node's peer ID from `/health/node-info` on that API origin. If the endpoint is unreachable, the page reports the identity as unavailable.

## Donations

The public `/donate.html` page offers optional PayPal, Zelle, BTC on Bitcoin, and ETH on Ethereum mainnet or Arbitrum One. Donations do not buy storage, invitations, or availability. Each option shows "Details coming soon" until configured. No payment information is included by default.

Set any of `PORTAL_DONATION_PAYPAL` (an HTTPS `paypal.me` or `paypal.com` link), `PORTAL_DONATION_ZELLE` (an email address or phone number), `PORTAL_DONATION_BITCOIN` (a Bitcoin mainnet address), `PORTAL_DONATION_ETHEREUM` (an Ethereum mainnet address), and `PORTAL_DONATION_ARBITRUM` (an Ethereum-format address for Arbitrum One) in the portal environment. A PayPal hosted button can use `https://www.paypal.com/donate/?hosted_button_id=BUTTON_ID`; the portal links to PayPal without embedding its JavaScript. The public portal Compose overlay forwards these optional settings. **Every configured value is public**, including the Zelle contact; never use secrets or private information you do not intend to publish. Invalid-looking settings prevent portal startup. Address-format checks do not verify checksums, ownership, or network: verify each destination and network independently before publishing. Cryptocurrency QR codes are generated locally and encode only the address; they do not select or enforce the network.

An optional Zelle QR image can be displayed without publishing a text contact. The QR itself may encode personal information such as the recipient's name and phone number; cropping the surrounding screenshot does not remove that information. Check the recipient and scan the code using the intended banking app before enabling it. An enrollment change may invalidate the QR.

The portal reads `portal/private/zelle-qr.png` only when `PORTAL_DONATION_ZELLE_QR_ENABLED=true`; a missing file or one without the expected PNG structure prevents startup. This check does not verify the recipient or whether the QR can be scanned. The file is ignored by Git and excluded from the Docker build. For the optional Compose deployment, place the cropped PNG on the host, set `PORTAL_DONATION_ZELLE_QR_FILE` to its absolute path in the protected environment, and add the `ipfs-node` repository's `docker-compose.portal-zelle.yml` overlay after `docker-compose.portal.yml`. That overlay mounts the file read-only and explicitly enables the QR. Ensure the container user can read the file. Do not mount the original screenshot. The file and its encoded information become publicly accessible when enabled.

## Administrator authentication and dashboard

An interactive `npm run setup-admin` command is under development. It enrolls an authenticator and generates single-use recovery codes for an admin record in a separate portal database. It requires the existing cluster's `MONGO_HOST`, `MONGO_USERNAME`, `MONGO_PASSWORD`, and optionally `MONGO_AUTH_SOURCE` and `MONGO_REPLICA_SET`; `PORTAL_MONGO_DB` defaults to `smittys_portal`. `PORTAL_AUTH_KEY` must be a securely stored base64-encoded random 32-byte key, separate from the database, backed up securely, and retained for future authentication. The command refuses noninteractive terminals and refuses to replace an existing administrator. Keep the authenticator QR code, setup key, password, and recovery codes private.

An opt-in `docker-compose.portal-auth.yml` overlay in the `ipfs-node` repository supplies the portal's database credentials and authentication configuration. It requires `PORTAL_AUTH_ORIGIN` to be the exact HTTPS portal origin and `PORTAL_AUTH_KEY` to be supplied securely. The normal portal overlay does not pass database credentials to the portal. The portal uses one MongoDB client for its lifetime; monitor cluster connections as this adds another client alongside the pinning API.

The initial admin-only login is at `/login.html` and the protected read-only dashboard is at `/admin`. It requires the admin password plus a fresh authenticator code or an unused recovery code. A recovery code is consumed once, even if a subsequent session write fails. The enrollment code itself cannot be reused to log in. Sessions expire after eight hours; the cookie is host-only, Secure, HttpOnly, and SameSite=Strict in production. Login and logout require the exact configured Origin. Across the whole administrator account, at most five login attempts, successful or not, are allowed in a 15-minute window; reaching the limit can temporarily lock out the administrator, including as a result of unwanted attempts.

### Private administrator recovery

The interactive `npm run recover-admin` command replaces the administrator's password, authenticator, and all backup codes together. It requires access to the portal database and the **existing** `PORTAL_AUTH_KEY`, but not the old password or a backup code; protect server and database access accordingly. It refuses to create or enable an account, verifies the existing key and the new authenticator code, and requires explicit confirmation. No credentials change if validation fails. It invalidates existing portal sessions and old backup codes, including sessions created by a login racing with recovery. Old session records may remain until their normal expiration. API tokens are not changed.

Before recovery, **stop all portal instances and use the updated portal image for both this command and the subsequent restart**. Older portal versions do not enforce session invalidation after recovery; never run them alongside or after it. Use a private interactive terminal with the same database configuration and authentication key as the portal. With the optional Compose overlays, the command can be run from the `ipfs-node` directory after the updated image is built and all portal instances are stopped:

```sh
docker compose -f docker-compose.yml -f docker-compose.portal.yml -f docker-compose.portal-auth.yml \
  run --rm --no-deps portal npm run recover-admin
```

Confirm the target portal database before continuing. Follow the prompts, scan the new authenticator QR code, and store the newly displayed backup codes securely. Wait for a fresh authenticator code before logging in. If the command's output is interrupted after the database change and the new codes are lost, run recovery again. Restore the existing authentication key from backup if it is lost; this command does not replace a missing or incorrect key. This procedure remains under development and must not be used on production yet.

The dashboard checks API readiness and displays logical pin quotas, Kubo repository size and target, and physical capacity for the Kubo volume and upload filesystem. A separate read-only node panel shows peer count, bandwidth, Kubo uptime and version, and pin-operation and recursive-root health. Pending failures are counted only while the recorded operation remains unresolved; earlier failures and failures before an intent is recorded are not included. Other recursive roots may be normal built-in or previously existing pins; do not remove them based on the count. A pin record does not verify every block, and comparisons can change during pin operations. IPFS cannot report a reliable global copy count; independent backup and replication are not monitored. Quotas do not reserve disk space, the repository target is not a hard limit, and the dashboard does not replace independent alerts. Readings are fetched when the page loads or the refresh button is pressed; if monitoring fails, old readings are hidden.

Storage and node metrics require a separate, revocable API token with **only** the `admin:storage:read` scope. An existing admin-scoped API token can create one by posting `{"name":"portal monitor","scopes":["admin:storage:read"]}` to the API's `/tokens` endpoint. The token is returned only once. Store it privately as `PORTAL_MONITOR_TOKEN` in the protected Compose environment; never put the bootstrap token there or expose either token to the browser. Do not share Compose configuration output containing interpolated secrets. The portal sends this monitoring token server-to-server to the origin of `API_READY_URL`; the Compose overlay uses the internal app address. Only trust that address and its network. If the token is unset, invalid, revoked, or the API cannot provide readings, the corresponding panel reports monitoring as unavailable. The auth overlay passes the token only to the portal; the public-only overlay does not.

## Invitation requests and artist accounts

The public request form collects a name, email, and message about the requester and their connection to the owner. Requests appear in the session-protected administrator inbox and remain there until the administrator deletes them; database backups may retain deleted copies. Deletion is permanent in the live inbox and also deletes any saved personal-message draft, but does not revoke an invitation or account. To preserve recovery, an approved request can be deleted only after its unused invitation is cancelled or its artist account is active. The administrator can save or clear a draft message for a request; it is private and is not sent to anyone. Submitting, reviewing, or saving a draft does **not** approve a request or create an invitation or account.

The administrator can explicitly approve a request and then separately confirm sending its invitation. Approval records a stable guest owner ID and a snapshot of the email address and saved personal message. The issuer creates one seven-day, single-use invitation and stores only the token's hash. The mailer sends a plain-text message with the registration token in the URL fragment. Approval and sending require an administrator session and the exact portal origin. Set `PORTAL_DELIVERY_ENABLED=true` only after the launch checks; it defaults to `false` and requires both `PORTAL_REQUESTS_ENABLED=true` and `PORTAL_GUESTS_ENABLED=true`, as well as administrator authentication and the SMTP and guest credentials described below. The authentication Compose overlay passes this setting to the portal.

The inbox shows whether a send was accepted by the mail server, failed before sending, or has an uncertain outcome. Mail-server acceptance does not prove delivery. A failed or interrupted send may have reached the recipient and is never automatically retried. After checking with the artist, an administrator can cancel an unused invitation; its link is invalidated and the artist must submit a new request for a new approval. Cancellation is blocked while a send is running. If cancellation itself is interrupted, refresh the inbox and retry it. Requests cannot be deleted while sending or cancellation is in progress. Run exactly one portal instance: the in-process guard against cancelling a live send is not shared across instances.

An expired, unused invitation is not extended or automatically replaced. The artist must submit a new request and receive a new explicit approval. When an invitation is issued for that new approval, an expired unused invitation for the same email no longer blocks it. An artist whose registration is interrupted can retry with the **same password** before expiry. After expiry, the administrator can cancel the incomplete registration, freeing the email for a new request. An API owner created during the interrupted attempt may remain and requires reconciliation; cancellation does not delete API owners or pins. Cancellation never removes an active account or its pins and is blocked while incomplete registration remains unexpired. If issuance is interrupted after the database write, the token may be lost; cancel the unused invitation before requesting a fresh approval.

An internal guest-provisioning client is used by the opt-in guest registration flow. It reuses the guest owner ID saved with the approval when retrying after uncertain failures. The scoped provisioning token must remain server-side; it can create guest owners and must not be exposed in a browser. Do not configure production provisioning or send invitations until approval and registration are complete.

Guest registration and login routes are disabled by default. Registration reserves an approved, unexpired invitation for one password, retries owner provisioning using the same owner ID, and activates the portal account only after provisioning succeeds. It stores a password hash and removes the invitation token hash on activation. Guest email addresses are matched case-insensitively and must be unique. Guest sessions are separate from administrator sessions. Deleting an intake request does not delete an active guest account. There is no guest password recovery yet.

The artist dashboard displays logical quota usage, pages through pins and tokens, pins a CID or one uploaded file, removes pins, and creates or revokes the guest's API tokens. A new token is displayed once. It uses a dedicated `guests:portal` API token **only on the server**, with the guest owner selected from the authenticated session; the browser never supplies the owner ID. A stolen portal token could act for all guests, so protect and independently revoke it. The API itself enforces individual quotas, the shared guest budget, and disk limits. Quotas do not reserve physical space.

Guest access is gated by `PORTAL_GUESTS_ENABLED`, default `false`, and requires administrator authentication plus separate `PORTAL_GUEST_PROVISION_TOKEN` (`guests:provision`), `PORTAL_GUEST_DASHBOARD_TOKEN` (`guests:portal`), and `PORTAL_GUEST_MANAGEMENT_TOKEN` (`guests:manage`) secrets. None should be the bootstrap or monitoring token. Only an active administrator can issue these API credentials. Keep them server-side and independently revocable; the dashboard and management tokens can act across all guests. `PORTAL_MAX_UPLOAD_BYTES` defaults to 100000000 and must match the API's configured maximum; uploads require a Content-Length and allow limited multipart overhead. Guest operations and invitation delivery remain under development; do not enable them in production yet.

The administrator dashboard lists registered artist accounts, individual logical usage and quotas, and lets the administrator change a guest quota or place an account on hold and restore it. A hold invalidates existing portal sessions, suspends API tokens without revoking them, and keeps the guest's pins. On restoration, the artist must sign in again and existing API tokens work again. Lowering a quota does not remove pins, even if usage is already above the new quota. Account quotas do not reserve space within the shared guest budget.

An access change coordinates two databases and may be interrupted. A **hold pending** warning means portal access is blocked but API access may still be active; a **restoration pending** warning means API access may already be active while portal access remains blocked. Retry that same action until it is confirmed. A portal/API state or revision mismatch requires investigation; do not assume the account is held. The API rejects delayed updates from an older transition. Requests already in progress when a hold begins can finish before the hold is confirmed.

Administrator quota, the combined guest budget, and disk stop thresholds remain configuration settings; they are not editable from the dashboard. Recovering a lost portal database or inconsistent access revisions requires administrative reconciliation before using the affected account controls.

Preview links are disabled unless `PORTAL_PREVIEW_ORIGIN` and `PORTAL_PUBLIC_API_ORIGIN` are configured. The preview origin must use HTTPS and a hostname distinct from both the portal and the **actual public API hostname**; point it to a separately configured gateway before enabling it. Executable HTML/JavaScript will run on that gateway's origin, not in the portal. The current API gateway hostname must not be reused for previews. Links use a new tab and `noopener noreferrer`; only open content you trust.

Guest endpoints use per-account login limits and per-client request limits that reset with the portal process. They must be deployed behind the trusted Caddy proxy with the correct client-IP configuration; they are not a substitute for upstream abuse protection.

Request intake is disabled by default, including in the public-only overlay. To enable it later, administrator authentication must be enabled and `PORTAL_REQUESTS_ENABLED=true` must be set in the protected Compose environment. Supply `PORTAL_SMTP_HOST`, `PORTAL_SMTP_PORT`, `PORTAL_SMTP_SECURE` (`true` for implicit TLS, `false` for STARTTLS), `PORTAL_SMTP_USERNAME`, `PORTAL_SMTP_PASSWORD`, `PORTAL_SMTP_FROM`, and `PORTAL_NOTIFY_TO`. The last two must each be a single email address. TLS is required; incomplete configuration prevents startup rather than silently accepting requests without an alert. Store credentials securely and do not share interpolated Compose configuration.

Each saved request queues a generic email without the requester's details. The portal attempts delivery immediately and retries pending alerts approximately once per minute. The inbox shows whether the mail server accepted an alert or an attempt failed; acceptance does not prove delivery, and interruptions can produce duplicate alerts. Check the inbox and external monitoring independently. If the database cannot confirm a submission, the form does not claim it was received.

Basic abuse controls allow at most three attempts per client and 30 total per hour, and intake stops at 500 retained requests until one is deleted. Limits are per running portal process and reset on restart; they are not a substitute for upstream abuse protection. Run exactly one portal instance. The Compose overlay relies on Caddy replacing the `X-Portal-Client-IP` header with the client's address: keep the portal off public ports and do not place an untrusted proxy in front of Caddy. Outside that topology, leave `PORTAL_REQUESTS_TRUST_PROXY` unset or `false` and configure a suitable trusted-proxy arrangement before enabling intake. Do not deploy this workflow until SMTP delivery, proxy behavior, backups, and security have been verified.

**Do not enroll a production administrator or enable this overlay until launch checks are complete.** The functionality has only been tested against isolated services; production SMTP delivery, origins, access controls, and backups/restores still require verification. Browser-based administrator recovery is not implemented. A backup code permits a session but does not itself replace a lost authenticator. Preserve the authentication key securely outside the database: losing it prevents use of the enrolled authenticator, and changing it does not automatically re-encrypt existing secrets.
