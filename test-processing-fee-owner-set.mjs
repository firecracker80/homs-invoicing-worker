// The account sets its own processing-fee rate, and derivation becomes the fallback.
// Run: node test-processing-fee-owner-set.mjs
//
// Yari 2026-12-08, after testing whether GHL could charge the fee itself: it
// cannot on the path HOMS uses (the setting never reaches a calendar-sourced
// invoice), so the Worker keeps the math -- but the RATE stops being ours.
// Per "HOMS Doesn't Set Policy": a fee rate only changes the owner's own terms,
// so the owner owns it. Nothing here invents a rate; deriveProcessingFeePct
// already stood aside for an explicit value, so this just gives the owner a way
// to state one.
import assert from "node:assert";

const { buildTenantFromCustomValues } = await import("./src/provision.js");
const { deriveProcessingFeePct } = await import("./src/policy.js");

const cv = (name, key, value) => ({ name, fieldKey: `{{ custom_values.${key} }}`, value });
const base = [cv("WCancellation Policy", "wcancellation_policy", "moderate")];
const withFee = (v) => buildTenantFromCustomValues(
  [...base, cv("WProcessing Fee Pct", "wprocessing_fee_pct", v)], "pit", null).tenant;

// ---- 1. a percent is read as a percent ---------------------------------
{
  assert.strictEqual(withFee("6").processingFeePct, 0.06);
  assert.strictEqual(withFee("6%").processingFeePct, 0.06, "a typed % sign is tolerated");
  assert.strictEqual(withFee(" 6 ").processingFeePct, 0.06);
  console.log("1) 6 means 6%");
}

// ---- 2. THE TRAP pctToFraction would have walked into --------------------
// pctToFraction reads anything <= 1 as already-fractional. On an owner split
// (70, 80, 85) that never bites. Here it would, and against the guest: a client
// writing 1 meaning "one percent" would have been charged 100% of the booking.
{
  assert.strictEqual(withFee("1").processingFeePct, 0.01,
    "1 is one percent, NOT 100% -- the whole reason this has its own transform");
  assert.strictEqual(withFee("0.5").processingFeePct, 0.005,
    "half a percent, not half the booking");
  console.log("2) 1 is 1% and 0.5 is 0.5% -- not 100% and 50%");
}

// ---- 3. zero is an answer: the owner absorbs the gateway's cut -----------
{
  const t = withFee("0");
  assert.strictEqual(t.processingFeePct, 0);
  assert.strictEqual(deriveProcessingFeePct({ ...t, paypalClientId: "A" }, null), null,
    "a stated 0 stands: derivation must not quietly put the 6% back");
  console.log("3) A stated 0 is honoured and derivation stands aside");
}

// ---- 4. an unreadable rate falls back, never charges a guess -------------
{
  for (const bad of ["150", "-2", "abc", ""]) {
    const t = withFee(bad);
    assert.ok(t.processingFeePct == null,
      `"${bad}" leaves the rate unset rather than charging it (got ${t.processingFeePct})`);
    const derived = deriveProcessingFeePct({ ...t, paypalClientId: "A" }, null);
    assert.strictEqual(derived?.value, 0.06, `"${bad}" falls back to derivation`);
  }
  console.log("4) An unreadable or out-of-range rate falls back to derivation");
}

// ---- 5. a stated rate beats derivation, both directions ------------------
{
  const three = { ...withFee("3"), paypalClientId: "A" };
  assert.strictEqual(deriveProcessingFeePct(three, null), null,
    "the owner said 3%, so derivation does not overwrite it with 6%");

  const none = buildTenantFromCustomValues(base, "pit", null).tenant;
  assert.strictEqual(deriveProcessingFeePct({ ...none, paypalClientId: "A" }, null).value, 0.06,
    "no column, no custom value: provisioning behaves exactly as it did before");
  assert.strictEqual(deriveProcessingFeePct({ ...none }, null).value, 0,
    "and an account with no PayPal still passes on nothing");
  console.log("5) A stated rate wins; absent, provisioning is unchanged");
}

// ---- 6. an existing rate survives a re-run ------------------------------
{
  assert.strictEqual(deriveProcessingFeePct({ paypalClientId: "A" }, { processingFeePct: 0.02 }), null,
    "a rate already on the tenant is not overwritten by a re-provision");
  console.log("6) A rate already set survives re-provisioning");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " the owner states their own rate; HOMS derives one only when they have not.");
