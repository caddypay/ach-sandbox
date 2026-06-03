# CaddyPay ACH Sandbox

A small FinGrid-style client for CaddyPay's ACH integration. It exercises the
endpoints a consumer (FinGrid) needs and **receives CaddyPay's outbound webhooks**
so we can confirm they fire for ACH payments.

Covers FinGrid's requirements for **ReliaFund** and **AcceptBlue** ACH:

| FinGrid asks | Sandbox uses |
|---|---|
| Create ACH | `POST /payments/charge` (unified canonical body) |
| Void ACH | `POST /payments/void` (`{id}`) |
| Check ACH status | `GET /payments/{id}` |
| Webhooks for ACH | passes its own `webhook_url`; logs every callback in the **Webhook inbox** |
| Sandbox + creds | points at the CaddyPay review app |

## What it does

- **Create** an ACH charge (pick driver, amount, payer, account/routing). Pre-fills
  sandbox test data per driver.
- **List** transactions with live status, CaddyPay payment id, and processor message.
- Per-row **Void** and **Refresh status**.
- **Webhook inbox** — every webhook CaddyPay sends is logged with event, status,
  signature header, and full payload, and correlated back to its transaction.

Single Express process, JSON-file store (`data/store.json`), no database.

## Run locally

```bash
cp .env.example .env      # set PUBLIC_BASE_URL (must be reachable by CaddyPay)
npm install
npm start                 # http://localhost:3000 — set CaddyPay URL + token in the UI
```

For webhooks to arrive locally, `PUBLIC_BASE_URL` must be a URL CaddyPay can reach
(a tunnel, or deploy on the lab — see below).

## Deploy on the lab (Traefik)

Same `gateway` network as the review apps, so CaddyPay → sandbox webhooks work.

```bash
# on the lab server, in this project dir:
cp .env.example .env      # set APP_DOMAIN, PUBLIC_BASE_URL
docker compose up -d --build
# UI + webhook endpoint at https://${APP_DOMAIN}
```

## Configuration (env)

| Var | Meaning |
|---|---|
| `PUBLIC_BASE_URL` | this sandbox's public URL; webhooks go to `${PUBLIC_BASE_URL}/webhook` |
| `APP_DOMAIN` / `COMPOSE_PROJECT_NAME` | Traefik host + project name |

> The CaddyPay API base URL + merchant access token are **not** env vars — each
> browser sets them in the connection panel; they live in that browser's
> localStorage and are sent per request (`Caddy-Url` / `Caddy-Token`). Nothing
> credential-related is stored on the server.

## Sandbox test data

- **ReliaFund** — routing `123456780`; accounts `000011229870`=Approved, `…871`=Notice,
  `…872`=Pending, `…873`=Declined, `…874`=Error.
- **AcceptBlue** — routing `490000018` (approved) / `490000034` (declined); amount must
  be **under $15** to approve (ACH returns `Submitted`).
