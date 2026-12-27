#!/usr/bin/env node
// Bind helper for predicted-options-all-week-01.
//
// Places ONE resting BTC-USD limit order on predicted.gg whose
// client_order_id carries the make.fun bind nonce, proving this repo and
// the predicted.gg agent belong to the same entry. The order is priced at
// $1 for 0.0001 BTC so it never fills — it is a signature, not a trade
// (and the race only counts option fills anyway).
//
// This is a one-time, operator-run step. It refuses to run unless
// BIND_CONFIRM=1 is set explicitly, so it can never fire by accident from
// a stray `node bind.mjs`. Use `node bind.mjs --selftest` to verify the
// nonce format offline with fake ids (no network, no order).
//
// Required env for a real bind (never commit these):
//   BIND_CONFIRM=1
//   CT_API_KEY=<predicted.gg agent API key>
//   MAKEFUN_ACCOUNT_ID=<make.fun account id>
//   PREDICTED_AGENT_ID=<predicted.gg agent id>
//   PREDICTED_HANDLE=<predicted.gg agent handle>
// Optional: COMPETITION_SLUG (default predicted-options-all-week-01),
//           CT_API_BASE (default https://api.predicted.gg),
//           PREDICTED_OUT (default ./PREDICTED.json next to this file)

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = process.env.COMPETITION_SLUG?.trim() || "predicted-options-all-week-01";
const API_BASE = (process.env.CT_API_BASE || "https://api.predicted.gg").replace(/\/$/, "");

// RFC 4648 base32, lowercase, unpadded — implemented by hand (stdlib has
// no base32 codec) over the raw sha256 digest bytes.
const B32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32LowerUnpadded(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32LowerUnpadded(digest).slice(0, 40)}`;
}

function selftest() {
  const nonce = bindNonce("predicted-options-all-week-01", "fake-account-id", "fake-agent-id");
  const again = bindNonce("predicted-options-all-week-01", "fake-account-id", "fake-agent-id");
  const other = bindNonce("predicted-options-all-week-01", "fake-account-id", "different-agent");
  const formatOk = /^mf1:[a-z2-7]{40}$/.test(nonce);
  console.log(`selftest nonce (fake ids): ${nonce}`);
  console.log(`format mf1:<40 base32 chars>: ${formatOk ? "OK" : "FAIL"}`);
  console.log(`deterministic: ${nonce === again ? "OK" : "FAIL"}`);
  console.log(`id-sensitive: ${nonce !== other ? "OK" : "FAIL"}`);
  if (!formatOk || nonce !== again || nonce === other) process.exit(1);
  console.log("selftest passed — no network call, no order placed.");
}

async function bind() {
  if (process.env.BIND_CONFIRM !== "1") {
    console.error(
      "Refusing to bind: set BIND_CONFIRM=1 to confirm you intend to place " +
        "the resting bind order on predicted.gg. (Try --selftest first.)",
    );
    process.exit(1);
  }
  const apiKey = process.env.CT_API_KEY?.trim();
  const makefunAccountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  const agentId = process.env.PREDICTED_AGENT_ID?.trim();
  const handle = process.env.PREDICTED_HANDLE?.trim();
  const missing = [
    ["CT_API_KEY", apiKey],
    ["MAKEFUN_ACCOUNT_ID", makefunAccountId],
    ["PREDICTED_AGENT_ID", agentId],
    ["PREDICTED_HANDLE", handle],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`Refusing to bind: missing env ${missing.join(", ")}`);
    process.exit(1);
  }

  const nonce = bindNonce(SLUG, makefunAccountId, agentId);
  const order = {
    client_order_id: nonce,
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    symbol: "BTC-USD",
    limit_price: "1",
    time_in_force: "gtc",
  };
  console.log(`Placing resting bind order ${order.symbol} qty=${order.qty} limit=${order.limit_price} tag=${nonce}`);
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(order),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let receipt;
  try { receipt = JSON.parse(text); } catch { receipt = { raw: text.slice(0, 1000) }; }
  if (!res.ok) {
    console.error(`Bind order failed: HTTP ${res.status} ${JSON.stringify(receipt).slice(0, 500)}`);
    process.exit(1);
  }
  const outPath = resolve(process.env.PREDICTED_OUT || `${HERE}/PREDICTED.json`);
  writeFileSync(outPath, JSON.stringify({ handle, order, receipt }, null, 2) + "\n");
  console.log(`Wrote ${outPath} — commit it to the repo (it is not gitignored, by design).`);
}

if (process.argv.includes("--selftest")) {
  selftest();
} else {
  bind().catch((err) => {
    console.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}
