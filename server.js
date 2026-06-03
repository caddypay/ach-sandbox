// CaddyPay ACH simulator — a small FinGrid-style client.
//
// Flow (per CaddyPay's documented session pattern):
//   1. POST /api/sessions/payment  -> session token + payment methods
//   2. Render the form with the <caddy-pay> web component (CaddyPay client,
//      loaded from {base}/assets/client.js); the customer fills bank details
//      in the CaddyPay-rendered form and pays.
//   3. CaddyPay pushes webhooks here so we can confirm they fire.
//
// CaddyPay base URL + merchant token are configurable at runtime in the UI.
// Single Express process, JSON-file store, no database.

import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.PORT || "3000", 10);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "store.json");

// ---- Store -----------------------------------------------------------------
let store = {
  config: {
    caddy_base_url: (process.env.CADDY_BASE_URL || "").replace(/\/$/, ""),
    caddy_token: process.env.CADDY_TOKEN || "",
  },
  transactions: [],
  webhooks: [],
  sessions: [],
};
function loadStore() {
  try {
    const loaded = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    store = { ...store, ...loaded, config: { ...store.config, ...(loaded.config || {}) } };
  } catch {
    /* keep defaults */
  }
}
function saveStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}
loadStore();

let counter = 0;
const ref = (p) => `${p}-${++counter}-${Math.random().toString(36).slice(2, 7)}`;

// Driver-keyed sandbox test data. The simulator never knows methods ahead of
// time and never recognizes them by id — it reads the method list from the
// server and keys everything on the `driver`. This maps a driver to its test
// routing/account so the UI can pre-fill and hint per driver.
const DRIVER_TEST_DATA = {
  relia_fund_ach: {
    routing: "123456780",
    account: "000011229870",
    note: "routing 123456780 · account 000011229870=Approved, …871=Notice, …872=Pending, …873=Declined, …874=Error",
  },
  accept_blue_ach: {
    routing: "490000018",
    account: "1234567890",
    note: "routing 490000018=approved / 490000034=declined · account = any number · amount must be UNDER $15",
  },
};

// ---- CaddyPay client -------------------------------------------------------
function baseUrl() {
  return (store.config.caddy_base_url || "").replace(/\/$/, "");
}
async function caddy(method, route, body) {
  const res = await fetch(`${baseUrl()}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${store.config.caddy_token}`,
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
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/config", (_req, res) => {
  res.json({
    caddy_base_url: store.config.caddy_base_url,
    token_set: Boolean(store.config.caddy_token),
    public_base_url: PUBLIC_BASE_URL,
    webhook_url: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/webhook` : "(PUBLIC_BASE_URL unset)",
    client_js: store.config.caddy_base_url ? `${baseUrl().replace(/\/api$/, "")}/assets/client.js` : null,
    test_data: DRIVER_TEST_DATA,
    configured: Boolean(store.config.caddy_base_url && store.config.caddy_token),
  });
});

app.post("/api/config", (req, res) => {
  const { caddy_base_url, caddy_token } = req.body || {};
  if (typeof caddy_base_url === "string") store.config.caddy_base_url = caddy_base_url.trim().replace(/\/$/, "");
  if (typeof caddy_token === "string" && caddy_token.trim()) store.config.caddy_token = caddy_token.trim();
  saveStore();
  res.json({ ok: true });
});

// List ACH payment methods (for the direct-payment path's method picker).
app.get("/api/methods", async (_req, res) => {
  const result = await caddy("GET", "/payment-methods");
  const list = (result.json && (result.json.data || result.json)) || [];
  const methods = (Array.isArray(list) ? list : [])
    .filter((m) => typeof m.driver === "string" && m.driver.endsWith("_ach"))
    .map((m) => ({ id: m.id, driver: m.driver, name: m.name }));
  res.json({ ok: result.ok, methods, test_data: DRIVER_TEST_DATA });
});

app.get("/api/transactions", (_req, res) => res.json(store.transactions));
app.get("/api/webhooks", (_req, res) => res.json(store.webhooks));
app.get("/api/sessions", (_req, res) => res.json(store.sessions));

// Create a payment session. Returns the full CaddyPay response so the front-end
// feeds it to the <caddy-pay> component, plus the base for loading client.js.
app.post("/api/session", async (req, res) => {
  const b = req.body || {};

  const dollars = Number(b.amount);
  if (!Number.isFinite(dollars) || dollars <= 0)
    return res.status(400).json({ error: "amount must be a positive number (dollars)" });
  const cents = Math.round(dollars * 100);

  const docRef = ref("INV");
  const simRef = ref("SIM");
  // No payment_method lock: the session returns every available method, and the
  // UI picks one from session.payment_methods (and shows its payment_fields).
  const sessionBody = {
    customer: {
      reference: b.customer_reference || ref("CUST"),
      firstname: b.firstname || "Jane",
      lastname: b.lastname || "Doe",
      email: b.email || "jane@example.com",
    },
    payable: [{ reference: docRef, type: "invoice", document_number: docRef, total: cents }],
    sandbox: true,
    is_embed: true,
    payment_form_settings: { payment_initiate: "self" },
    context: { sim_ref: simRef },
  };
  if (PUBLIC_BASE_URL) sessionBody.webhook_url = `${PUBLIC_BASE_URL}/webhook`;

  const result = await caddy("POST", "/sessions/payment?sandbox=true", sessionBody);
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.json });

  const data = (result.json && result.json.data) || {};
  store.sessions.unshift({
    sim_ref: simRef,
    session_id: data.id || null,
    amount_cents: cents,
    created_at: new Date().toISOString(),
  });
  if (store.sessions.length > 100) store.sessions.length = 100;
  saveStore();

  res.json({
    session: result.json, // full {data, payment_methods, customer, payables}
    client_js: `${baseUrl().replace(/\/api$/, "")}/assets/client.js`,
  });
});

// Direct payment — POST /payments/charge with raw bank fields (no session/form).
app.post("/api/charge", async (req, res) => {
  const b = req.body || {};
  if (!b.method_id) return res.status(400).json({ error: "method_id required" });
  const dollars = Number(b.amount);
  if (!Number.isFinite(dollars) || dollars <= 0)
    return res.status(400).json({ error: "amount must be a positive number (dollars)" });
  const cents = Math.round(dollars * 100);
  const docRef = ref("INV");

  const payment = {
    payer_name: b.payer_name || "Jane Doe",
    account_type: b.account_type || "checking",
    account_number: String(b.account_number || ""),
    routing_number: String(b.routing_number || ""),
  };
  if (b.sec_code) payment.sec_code = b.sec_code;

  const body = {
    payment_method: b.method_id,
    customer: {
      reference: b.customer_reference || ref("CUST"),
      firstname: b.firstname || "Jane",
      lastname: b.lastname || "Doe",
      email: b.email || "jane@example.com",
    },
    payable: [{ reference: docRef, type: "invoice", document_number: docRef, total: cents }],
    payment,
  };
  if (PUBLIC_BASE_URL) body.webhook_url = `${PUBLIC_BASE_URL}/webhook`;

  const result = await caddy("POST", "/payments/charge", body);
  const data = (result.json && result.json.data) || {};
  // Always record a row so failed charges (no webhook) still show.
  const tx = store.transactions.find((t) => data.id && t.payment_id === data.id) || {
    payment_id: data.id || null, events: [], created_at: new Date().toISOString(),
  };
  tx.driver = b.driver || data.payment_method?.driver || tx.driver;
  tx.amount_cents = cents;
  tx.status = data.status || (result.ok ? "unknown" : "failed");
  tx.reference_message = data.reference_message ||
    (result.json && result.json.error && (result.json.error.processor_message || result.json.error.message)) || tx.reference_message;
  if (!store.transactions.includes(tx)) store.transactions.unshift(tx);
  saveStore();
  res.json(result.json);
});

// Void a payment by CaddyPay payment id.
app.post("/api/void", async (req, res) => {
  const id = (req.body || {}).payment_id;
  if (!id) return res.status(400).json({ error: "payment_id required" });
  const result = await caddy("POST", "/payments/void", { id });
  upsertFromPayment(result.json, { action: "void" });
  res.json(result.json);
});

// Live status refresh (POST /payments/update triggers the gateway status check).
app.post("/api/status", async (req, res) => {
  const id = (req.body || {}).payment_id;
  if (!id) return res.status(400).json({ error: "payment_id required" });
  const result = await caddy("POST", "/payments/update", { id });
  upsertFromPayment(result.json, { action: "status" });
  res.json(result.json);
});

// Upsert a transaction row from a PaymentResource (from void/status responses).
function upsertFromPayment(json, meta = {}) {
  const p = (json && json.data) || json;
  if (!p || !p.id) return;
  let tx = store.transactions.find((t) => t.payment_id === p.id);
  if (!tx) {
    tx = { payment_id: p.id, events: [], created_at: new Date().toISOString() };
    store.transactions.unshift(tx);
  }
  tx.driver = p.payment_method?.driver || tx.driver;
  tx.amount_cents = typeof p.amount === "number" ? p.amount : tx.amount_cents;
  tx.status = p.status || tx.status;
  tx.label = p.label || tx.label;
  tx.detail = p.detail || tx.detail;
  tx.reference_message = p.reference_message || tx.reference_message;
  tx.is_voidable = p.is_voidable;
  tx.is_refundable = p.is_refundable;
  if (meta.action) tx.last_action = { kind: meta.action, at: new Date().toISOString() };
  saveStore();
}

// Receive CaddyPay webhooks; log them and upsert the related transaction.
app.post("/webhook", (req, res) => {
  const envelope = req.body || {};
  const data = envelope.data || {};
  const paymentId = data.id || null;

  store.webhooks.unshift({
    received_at: new Date().toISOString(),
    event: req.get("webhook-event") || envelope.event || "(no event)",
    payment_id: paymentId,
    signature: req.get("webhook-signature") || null,
    trigger: req.get("webhook-trigger") || null,
    body: envelope,
  });
  if (store.webhooks.length > 300) store.webhooks.length = 300;

  if (paymentId && data.status) {
    let tx = store.transactions.find((t) => t.payment_id === paymentId);
    if (!tx) {
      tx = { payment_id: paymentId, events: [], created_at: new Date().toISOString() };
      store.transactions.unshift(tx);
    }
    tx.driver = data.payment_method?.driver || tx.driver;
    tx.amount_cents = typeof data.amount === "number" ? data.amount : tx.amount_cents;
    tx.status = data.status;
    tx.label = data.label || tx.label;
    tx.detail = data.detail || tx.detail;
    tx.reference_message = data.reference_message || tx.reference_message;
    tx.events.unshift({ event: req.get("webhook-event") || envelope.event, status: data.status, at: new Date().toISOString() });
  }
  saveStore();
  res.status(200).json({ received: true });
});

app.get("/healthz", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`caddy-ach-simulator on :${PORT}`);
  console.log(`  CaddyPay:   ${store.config.caddy_base_url || "(unset — set in UI)"}`);
  console.log(`  Public URL: ${PUBLIC_BASE_URL || "(PUBLIC_BASE_URL unset)"}`);
});
