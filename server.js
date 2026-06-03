// CaddyPay ACH test harness — a small FinGrid-style client.
//
// It exercises CaddyPay's ACH endpoints (create / void / status) the way a
// consumer like FinGrid would, and receives CaddyPay's outbound webhooks so we
// can confirm they fire for ACH payments. Single Express process, JSON-file
// store, no database.

import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Config (env) ----------------------------------------------------------
const PORT = parseInt(process.env.PORT || "3000", 10);
const CADDY_BASE_URL = (process.env.CADDY_BASE_URL || "").replace(/\/$/, "");
const CADDY_TOKEN = process.env.CADDY_TOKEN || "";
// Public URL of THIS harness, used to tell CaddyPay where to send webhooks.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "store.json");

// Driver label -> CaddyPay payment-method id. Add/override via env.
const METHODS = [
  { driver: "relia_fund_ach", label: "ReliaFund ACH", id: process.env.METHOD_RELIA_FUND_ACH || "" },
  { driver: "accept_blue_ach", label: "AcceptBlue ACH", id: process.env.METHOD_ACCEPT_BLUE_ACH || "" },
].filter((m) => m.id);

// Per-driver sandbox test hints surfaced in the UI.
const TEST_HINTS = {
  relia_fund_ach: "Routing 123456780 · account 000011229870=Approved, …871=Notice, …872=Pending, …873=Declined, …874=Error",
  accept_blue_ach: "Routing 490000018 (approved) / 490000034 (declined) · amount must be UNDER $15 to approve",
};

// ---- Tiny JSON store -------------------------------------------------------
let store = { transactions: [], webhooks: [] };
function loadStore() {
  try {
    store = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (!store.transactions) store.transactions = [];
    if (!store.webhooks) store.webhooks = [];
  } catch {
    store = { transactions: [], webhooks: [] };
  }
}
function saveStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}
loadStore();

let counter = store.transactions.length;
function nextRef(prefix) {
  counter += 1;
  return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 7)}`;
}

// ---- CaddyPay client -------------------------------------------------------
async function caddy(method, route, body) {
  const res = await fetch(`${CADDY_BASE_URL}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${CADDY_TOKEN}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, httpStatus: res.status, json };
}

// ---- App -------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

// Config for the UI (no secrets).
app.get("/api/config", (_req, res) => {
  res.json({
    caddy_base_url: CADDY_BASE_URL,
    public_base_url: PUBLIC_BASE_URL,
    webhook_url: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/webhook` : "(PUBLIC_BASE_URL unset)",
    methods: METHODS,
    test_hints: TEST_HINTS,
    configured: Boolean(CADDY_BASE_URL && CADDY_TOKEN && METHODS.length),
  });
});

app.get("/api/transactions", (_req, res) => res.json(store.transactions));
app.get("/api/webhooks", (_req, res) => res.json(store.webhooks));

// Create an ACH charge.
app.post("/api/charge", async (req, res) => {
  const b = req.body || {};
  const method = METHODS.find((m) => m.driver === b.driver);
  if (!method) return res.status(400).json({ error: `Unknown driver: ${b.driver}` });

  const dollars = Number(b.amount);
  if (!Number.isFinite(dollars) || dollars <= 0)
    return res.status(400).json({ error: "amount must be a positive number (dollars)" });
  const cents = Math.round(dollars * 100);

  const docRef = nextRef("INV");
  const payment = {
    payer_name: b.payer_name || "Jane Doe",
    account_type: b.account_type || "checking",
    account_number: String(b.account_number || ""),
    routing_number: String(b.routing_number || ""),
  };
  if (b.sec_code) payment.sec_code = b.sec_code;
  if (b.client_ip) payment.client_ip = b.client_ip;

  const chargeBody = {
    payment_method: method.id,
    customer: {
      reference: b.customer_reference || nextRef("CUST"),
      firstname: b.firstname || "Jane",
      lastname: b.lastname || "Doe",
      email: b.email || "jane@example.com",
    },
    payable: [{ reference: docRef, type: "invoice", document_number: docRef, total: cents }],
    payment,
  };
  if (PUBLIC_BASE_URL) chargeBody.webhook_url = `${PUBLIC_BASE_URL}/webhook`;

  const result = await caddy("POST", "/payments/charge", chargeBody);
  const data = result.json && result.json.data ? result.json.data : result.json;

  const tx = {
    local_id: nextRef("TX"),
    driver: method.driver,
    driver_label: method.label,
    amount_cents: cents,
    payment_id: data && data.id ? data.id : null,
    status: data && data.status ? data.status : result.ok ? "unknown" : "request_failed",
    reference_message: data && data.reference_message ? data.reference_message : null,
    reference_id: data && data.reference_id ? data.reference_id : null,
    error: result.json && result.json.error ? result.json.error : (result.ok ? null : result.json),
    http_status: result.httpStatus,
    request: chargeBody,
    response: result.json,
    created_at: new Date().toISOString(),
    events: [],
  };
  store.transactions.unshift(tx);
  saveStore();
  res.json(tx);
});

// Void an existing payment.
app.post("/api/void", async (req, res) => {
  const tx = store.transactions.find((t) => t.local_id === (req.body || {}).local_id);
  if (!tx) return res.status(404).json({ error: "transaction not found" });
  if (!tx.payment_id) return res.status(400).json({ error: "transaction has no CaddyPay payment_id" });

  const result = await caddy("POST", "/payments/void", { id: tx.payment_id });
  const data = result.json && result.json.data ? result.json.data : result.json;
  tx.last_action = { kind: "void", at: new Date().toISOString(), http_status: result.httpStatus, response: result.json };
  if (data && data.status) tx.status = data.status;
  if (result.json && result.json.error) tx.last_action.error = result.json.error;
  saveStore();
  res.json(tx);
});

// Refresh status from CaddyPay (GET /payments/{id}).
app.post("/api/status", async (req, res) => {
  const tx = store.transactions.find((t) => t.local_id === (req.body || {}).local_id);
  if (!tx) return res.status(404).json({ error: "transaction not found" });
  if (!tx.payment_id) return res.status(400).json({ error: "transaction has no CaddyPay payment_id" });

  const result = await caddy("GET", `/payments/${tx.payment_id}`);
  const data = result.json && result.json.data ? result.json.data : result.json;
  tx.last_action = { kind: "status", at: new Date().toISOString(), http_status: result.httpStatus, response: result.json };
  if (data && data.status) tx.status = data.status;
  if (data && data.reference_message) tx.reference_message = data.reference_message;
  saveStore();
  res.json(tx);
});

// Receive CaddyPay webhooks. Logs everything and correlates to a transaction.
app.post("/webhook", (req, res) => {
  const envelope = req.body || {};
  const data = envelope.data || {};
  const paymentId = data.id || null;

  const record = {
    received_at: new Date().toISOString(),
    event: envelope.event || "(no event field)",
    payment_id: paymentId,
    signature: req.get("x-caddy-signature") || req.get("x-signature") || req.get("signature") || null,
    headers: {
      "content-type": req.get("content-type") || null,
      "user-agent": req.get("user-agent") || null,
      "x-caddy-signature": req.get("x-caddy-signature") || null,
      "x-signature": req.get("x-signature") || null,
    },
    body: envelope,
  };
  store.webhooks.unshift(record);
  if (store.webhooks.length > 200) store.webhooks.length = 200;

  if (paymentId) {
    const tx = store.transactions.find((t) => t.payment_id === paymentId);
    if (tx) {
      tx.events.unshift({ event: record.event, status: data.status || null, at: record.received_at });
      if (data.status) tx.status = data.status;
    }
  }
  saveStore();
  res.status(200).json({ received: true });
});

app.get("/healthz", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`caddy-ach-harness listening on :${PORT}`);
  console.log(`  CaddyPay:   ${CADDY_BASE_URL || "(CADDY_BASE_URL unset)"}`);
  console.log(`  Public URL: ${PUBLIC_BASE_URL || "(PUBLIC_BASE_URL unset)"}`);
  console.log(`  Methods:    ${METHODS.map((m) => `${m.driver}=${m.id}`).join(", ") || "(none)"}`);
});
