// A booking keeps the processing-fee RATE it was priced at.
// Run: node test-fee-rate-pinned-at-pricing.mjs
//
// policy.js has always advertised the pin: "snapshot.charges.feePct -- the rate
// pinned when the booking was priced. Always wins, so repricing an old booking
// never re-rates it at today's." processingFeePctFor does read it first.
//
// Nothing on the enrich path ever WROTE it. booking-composer.js did, and that
// is the paypal_url path; enrich is every live account. So the guarantee was
// documented, half-implemented, and false exactly where the money is -- change
// an account's processingFeePct and every unpaid booking re-rated at invoice
// time, under a rate its guest never agreed to.
//
// Found 2026-12-08 while deciding whether the fee rate could become a figure
// the account owner sets. It has to be pinned before it can be.
import assert from "node:assert";

const { repriceFromInvoice } = await import("./src/ghl-invoice.js");
const { processingFeePctFor } = await import("./src/policy.js");

const SIX = { processingFeePct: 0.06, currency: "USD" };
const THREE = { processingFeePct: 0.03, currency: "USD" };

// GHL's draft: a 10-night stay at 100, plus cleaning. Index 0 is the stay.
const items = () => ([
  { name: "Villa Verde", amount: 1000, qty: 1 },
  { name: "Cleaning Fee", amount: 65, qty: 1 },
]);
const snap = () => ({
  bookingId: "BK-PIN", stay: { nights: 10 }, charges: {}, securityDeposit: {},
});

// ---- 1. pricing an enrich booking pins the rate ------------------------
{
  const s = snap();
  repriceFromInvoice(s, SIX, items());
  assert.strictEqual(s.charges.feePct, 0.06, "the rate is recorded, not just the amount");
  assert.strictEqual(s.charges.processingFee, 63.9, "6% of 1065");
  console.log("1) Pricing an enrich booking pins charges.feePct");
}

// ---- 2. THE REGRESSION: the account's rate changes, the booking's does not ----
{
  const s = snap();
  repriceFromInvoice(s, SIX, items());        // priced at 6%
  repriceFromInvoice(s, THREE, items());      // account later moves to 3%

  assert.strictEqual(s.charges.feePct, 0.06, "still the rate it was priced at");
  assert.strictEqual(s.charges.processingFee, 63.9,
    "still 6% of 1065 -- not 31.95, which is what re-rating would have charged");
  console.log("2) Changing the account rate does not re-rate an existing booking");
}

// ---- 3. and WITHOUT the pin it did re-rate -- the behaviour being fixed ----
// Proves the test can fail: strip the pin and the same sequence moves the money.
{
  const s = snap();
  repriceFromInvoice(s, SIX, items());
  delete s.charges.feePct;                    // a booking priced before the fix
  repriceFromInvoice(s, THREE, items());
  assert.strictEqual(s.charges.processingFee, 31.95,
    "unpinned, the booking re-rates at today's 3% -- 31.95 where the guest was quoted 63.90");
  console.log("3) Without the pin the same sequence re-rates: 63.90 -> 31.95");
}

// ---- 4. the pin is what processingFeePctFor reads -----------------------
{
  assert.strictEqual(processingFeePctFor(THREE, { charges: { feePct: 0.06 } }), 0.06,
    "pinned rate beats the tenant's current one");
  assert.strictEqual(processingFeePctFor(THREE, { charges: {} }), 0.03,
    "no pin falls back to the account");
  assert.strictEqual(processingFeePctFor({}, { charges: {} }), 0,
    "and an unconfigured account charges nothing, which is the deliberate default");
  // 0 is a RATE, not an absence: an account that passes on nothing must not
  // fall through to the tenant's or to 6%.
  assert.strictEqual(processingFeePctFor(SIX, { charges: { feePct: 0 } }), 0,
    "a pinned 0 is honoured, not treated as unset");
  console.log("4) processingFeePctFor prefers the pin, and a pinned 0 is a real rate");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " a booking is charged the rate it was priced at, on the enrich path too.");
