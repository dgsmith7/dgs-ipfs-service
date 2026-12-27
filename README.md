# Smitty's IPFS Pinning Service and API

## New portal in development

The `portal/` directory contains the new public page, `/nodeinfo`, and API examples. It preserves Smitty's branding and publicly shows the node's peer ID and whether the new pinning API's readiness check succeeds. Administrator login, a read-only dashboard, and an invitation-request inbox are opt-in features under development; invitation approval, guest accounts, donations, and account-management actions are not yet implemented. The original application remains unchanged.

Run its tests from `portal/` with `npm test`. For local development, set `API_READY_URL` to the new API's readiness URL and run `npm run dev` from that directory. Development mode listens only on `127.0.0.1` and disables HTTPS upgrade headers so HTTP previews work in Safari. Use Node.js 22 or newer and install the portal's own dependencies with `npm ci`. Production should use `npm start` over HTTPS.

To build the optional portal image from this repository's root, Docker BuildKit must be enabled:

```sh
docker build --build-context brand=./public/images \
  -f portal/Containerfile -t dgs-ipfs-portal:local ./portal
```

The separate `ipfs-node` repository contains an opt-in Compose overlay for routing a distinct portal hostname to this image. Do not point the portal at the legacy Kubo RPC endpoint; it expects the new API's `/health/ready` endpoint and obtains the node's peer ID from `/health/node-info` on the same origin. If that API endpoint is not deployed or reachable, the page reports the identity as unavailable.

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

The dashboard checks API readiness and displays logical pin quotas, Kubo repository size and target, and physical capacity for the Kubo volume and upload filesystem. Quotas do not reserve disk space, the repository target is not a hard limit, and the dashboard does not replace independent alerts. Readings are fetched when the page loads or the refresh button is pressed; if monitoring fails, old readings are hidden.

Storage metrics require a separate, revocable API token with **only** the `admin:storage:read` scope. An existing admin-scoped API token can create one by posting `{"name":"portal monitor","scopes":["admin:storage:read"]}` to the API's `/tokens` endpoint. The token is returned only once. Store it privately as `PORTAL_MONITOR_TOKEN` in the protected Compose environment; never put the bootstrap token there or expose either token to the browser. Do not share Compose configuration output containing interpolated secrets. The portal sends this monitoring token server-to-server to the origin of `API_READY_URL`; the Compose overlay uses the internal app address. Only trust that address and its network. If the token is unset, invalid, revoked, or the API cannot provide all readings, the dashboard reports storage as unavailable. The auth overlay passes the token only to the portal; the public-only overlay does not.

### Invitation requests

The public request form collects a name, email, and message about the requester and their connection to the owner. Requests appear in the session-protected administrator inbox and remain there until the administrator deletes them; database backups may retain deleted copies. Deletion is permanent in the live inbox and also deletes any saved personal-message draft. The administrator can save or clear a draft message for a request; it is private and is not sent to anyone. Submitting, reviewing, or saving a draft does **not** approve a request or create an invitation or account, and there is no approval or rejection action yet.

An internal guest-provisioning client is under development but is not connected to a route or registration flow. The eventual caller must first verify administrator approval and persist a unique guest owner ID before contacting the API, then reuse that ID for retries after uncertain failures. The scoped provisioning token must remain server-side; it can create guest owners and must not be exposed in a browser. Do not configure production provisioning or send invitations until approval and registration are complete.

Guest registration and login routes and pages are under development and are exercised in local tests, but are **not enabled by the server**. The registration component reserves an approved, unexpired invitation for one password, retries owner provisioning using the same owner ID, and activates the portal account only after provisioning succeeds. It stores a password hash and removes the invitation token hash on activation. Guest email addresses are matched case-insensitively and must be unique. Guest sessions are separate from administrator sessions. Before enabling these routes, the approval workflow must create guest records securely and handle expired or interrupted registrations; deleting an intake request must not delete an active guest account. There is no invitation issuer, guest password recovery, pin-management dashboard, or guest API-token issuance yet.

The test-only guest endpoints use per-account login limits and per-client request limits that reset with the portal process. They must be deployed behind the trusted Caddy proxy with the correct client-IP configuration; they are not a substitute for upstream abuse protection. Guest holds and revocation of existing sessions after a future reactivation still need to be designed.

Request intake is disabled by default, including in the public-only overlay. To enable it later, administrator authentication must be enabled and `PORTAL_REQUESTS_ENABLED=true` must be set in the protected Compose environment. Supply `PORTAL_SMTP_HOST`, `PORTAL_SMTP_PORT`, `PORTAL_SMTP_SECURE` (`true` for implicit TLS, `false` for STARTTLS), `PORTAL_SMTP_USERNAME`, `PORTAL_SMTP_PASSWORD`, `PORTAL_SMTP_FROM`, and `PORTAL_NOTIFY_TO`. The last two must each be a single email address. TLS is required; incomplete configuration prevents startup rather than silently accepting requests without an alert. Store credentials securely and do not share interpolated Compose configuration.

Each saved request queues a generic email without the requester's details. The portal attempts delivery immediately and retries pending alerts approximately once per minute. The inbox shows whether the mail server accepted an alert or an attempt failed; acceptance does not prove delivery, and interruptions can produce duplicate alerts. Check the inbox and external monitoring independently. If the database cannot confirm a submission, the form does not claim it was received.

Basic abuse controls allow at most three attempts per client and 30 total per hour, and intake stops at 500 retained requests until one is deleted. Limits are per running portal process and reset on restart; they are not a substitute for upstream abuse protection. Run exactly one portal instance. The Compose overlay relies on Caddy replacing the `X-Portal-Client-IP` header with the client's address: keep the portal off public ports and do not place an untrusted proxy in front of Caddy. Outside that topology, leave `PORTAL_REQUESTS_TRUST_PROXY` unset or `false` and configure a suitable trusted-proxy arrangement before enabling intake. Do not deploy this workflow until SMTP delivery, proxy behavior, backups, and security have been verified.

**Do not enroll a production administrator or enable this overlay yet.** The functionality has only been tested against isolated services. Backups and restore must be verified before deployment; browser-based recovery, guest invitations, and dashboard management actions are not implemented. A backup code permits a session but does not itself replace a lost authenticator. Preserve the authentication key securely outside the database: losing it prevents use of the enrolled authenticator, and changing it does not automatically re-encrypt existing secrets.

## Overview

This application provides a web portal for interacting with an IPFS node. Users can pin and unpin files, view their usage statistics, and manage their account through a secure authentication system with JWT. Administrators have additional control over user profiles and allowed users. It is built with Node.js, Express, MongoDB, and EJS for server-side rendering.

At this time I am offering the service to friends and students for free, with an option for donations to help cover costs. I manage an invite-list to control access to the service, and memory limits for pinning so the node is not abused.

Writing this service, along with standing up and configuring the node, then building and configuring the reverse-proxy authentication server for it, has been a magnificent project and amazing learning experience.

## Features

- User sign-up, login, and JWT-based authentication.
- Pin files to an IPFS node and track storage usage.
- View detailed profile and node statistics.
- Admin dashboard for managing user accounts and allowed users.
- API endpoints secured with API key authentication.

## Prerequisites

- A running IPFS node is required. The app makes API calls to the IPFS node; you may need to adjust the API endpoint URLs in the code (located in `/utils/util.js`) depending on your IPFS node's configuration.
- Node.js (v14 or above) and npm installed.
- MongoDB instance (local or cloud) for storing user and profile data.
- Environment variables (e.g., via a `.env` file) for configuration:
  - `MONGO_URI` – MongoDB connection string.
  - `JWT_SECRET` and `JWT_REFRESH_SECRET` – secrets for token generation.
  - `IPFS_TOKEN` – token for authenticating with your IPFS node.
  - Other variables for email and external configurations.

## Installation

1. Clone the repository:
   ```bash
   git clone <repository-url>
   ```
2. Navigate to the project directory:
   ```bash
   cd /Users/dgsmith7/Documents/Computation/Code repos/dgs-ipfs-service
   ```
3. Install the dependencies:
   ```bash
   npm install
   ```
4. Create a `.env` file in the root directory and add your configuration tokens and endpoints. For example:
   ```
   MONGO_URI=mongodb://localhost:27017/your-db
   JWT_SECRET=your_jwt_secret
   JWT_REFRESH_SECRET=your_jwt_refresh_secret
   IPFS_TOKEN=your_ipfs_token
   NODE_ENV=development
   PORT=3000
   SMITTYS_EMAIL=your_email@example.com
   ```

## Running the App

1. Ensure your IPFS node is running and accessible.
2. Start your MongoDB instance, if not already running.
3. Run the application:
   ```bash
   npm start
   ```
4. Open your web browser and navigate to `http://localhost:3000` to see the login page.

## Additional Notes

- **IPFS Node Configuration:**  
  The application interacts with the IPFS node via HTTP API calls located in `/utils/util.js`. If your IPFS node runs on a different host or port than expected, update the API endpoint URLs accordingly.
- **API Endpoints:**  
  Details about available API endpoints (e.g., for pinning/unpinning files) are available in the API docs view of the app and the `/public/js/apidocsdata.js` file.
- **Security & Environment:**  
  The `NODE_ENV` variable is used to configure production settings (like secure cookies). Be sure to set it to `production` in your production environment.
- **Development and Testing:**  
  The app is configured with basic logging and error handling. Check the logs (stored in MongoDB via winston-mongodb) if you encounter issues.

Enjoy using the service!
