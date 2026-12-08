// A CHILD of a multi-listing booking keeps the rate it was priced at too.
// Run: node test-fee-rate-pinned-on-children.mjs
//
// test-fee-rate-pinned-at-pricing.mjs closed this on the single-listing path:
// repriceFromInvoice now writes snapshot.charges.feePct, so changing an
// account's processingFeePct no longer re-rates an unpaid booking.
//
// applyFees is the same code shape for the children of a bundled reservation
// and had the same hole -- it read the rate through processingFeePctFor and
// spent it, but never recorded it on the child. So every rebuild re-rated the
// child at today's figure.
//
// LATENT, NOT LIVE: multilisting is not enabled (Yari, 2026-12-02). Fixed
// anyway, because leaving the twin of a closed bug in the sibling path is
// exactly how it comes back.
import assert from "node:assert";

const { applyFees } = await import("./src/multi-listing.js");
const { processingFeePctFor } = await import("./src/policy.js");

const SIX = { processingFeePct: 0.06, currency: "USD", cleaningFeeTo: "manager" };
const THREE = { processingFeePct: 0.03, currency: "USD", cleaningFeeTo: "manager" };

// The real DEMO-HOMS numbers from the applyFees comment: 6% of (945 + 65) plus
// 6% of (880 + 65) is 117.30, the fee on the invoice to the cent.
const children = () => ([
  { charges: { rentTotal: 945 }, payout: { ownerPct: 0.85 }, securityDeposit: {} },
  { charges: { rentTotal: 880 }, payout: { ownerPct: 0.85 }, securityDeposit: {} },
]);
const cleaning = { perListing: [65, 65] };
const addOns = { perListing: [0, 0] };

// ---- 1. pricing the children pins each child's rate ------------------------
{
  const kids = children();
  applyFees(kids, cleaning, addOns, SIX);
  assert.strictEqual(kids[0].charges.feePct, 0.06, "the rate is recorded, not just the amount");
  assert.strictEqual(kids[1].charges.feePct, 0.06);
  assert.strictEqual(kids[0].charges.processingFee, 60.6, "6% of 1010");
  assert.strictEqual(kids[1].charges.processingFee, 56.7, "6% of 945");
  assert.strictEqual(
    Math.round((kids[0].charges.processingFee + kids[1].charges.processingFee) * 100) / 100,
    117.3, "the children still sum to the fee on the invoice the guest paid");
  console.log("1) Pricing a bundled reservation pins charges.feePct on every child");
}

// ---- 2. THE REGRESSION: the account's rate changes, the children's do not ---
{
  const kids = children();
  applyFees(kids, cleaning, addOns, SIX);     // priced at 6%
  applyFees(kids, cleaning, addOns, THREE);   // account later cut to 3%
  assert.strictEqual(kids[0].charges.feePct, 0.06, "the pin wins over the account's new rate");
  assert.strictEqual(kids[0].charges.processingFee, 60.6,
    "re-rating a child at 3% would charge a guest a rate they never agreed to");
  assert.strictEqual(processingFeePctFor(THREE, kids[0]), 0.06);
  console.log("2) A rate cut does not re-rate a child already priced");
}

// ---- 3. THE CHECK CAN FAIL: strip the pin and the drift comes back ---------
//
// Without this case the two above would pass on a build where applyFees never
// wrote feePct at all -- the second call would simply overwrite both numbers
// and nothing would say so.
{
  const kids = children();
  applyFees(kids, cleaning, addOns, SIX);
  delete kids[0].charges.feePct;               // simulate the pre-fix snapshot
  applyFees(kids, cleaning, addOns, THREE);
  assert.strictEqual(kids[0].charges.feePct, 0.03, "an unpinned child takes today's rate");
  assert.strictEqual(kids[0].charges.processingFee, 30.3, "and re-rates: 3% of 1010");
  assert.strictEqual(kids[1].charges.feePct, 0.06, "its pinned sibling is untouched");
  assert.strictEqual(kids[1].charges.processingFee, 56.7);
  console.log("3) Strip the pin and the drift returns -- so the pin is what prevents it");
}

// ---- 4. a child with nothing to attribute is left alone --------------------
//
// applyFees returns early when a child has neither cleaning nor add-ons, so it
// never pins a rate it did not spend.
{
  const kids = children();
  applyFees(kids, { perListing: [0, 65] }, addOns, SIX);
  assert.strictEqual(kids[0].charges.feePct, undefined,
    "no cleaning and no add-ons means applyFees never priced this child");
  assert.strictEqual(kids[1].charges.feePct, 0.06);
  console.log("4) A child with nothing to attribute is skipped, not pinned at a rate");
}

console.log("\nAll child fee-rate pin cases passed.");
