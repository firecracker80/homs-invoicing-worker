// Two defects Cadence found in code already deployed, 2026-12-03.
// Run: node test-notice-position-and-exception.mjs
//
// A. A `spent` tier charges for nights at the START of the stay. On a
//    RESCHEDULE the basis is the dropped nights, at the END. Charging one
//    against the other bills the guest twice for nights they are keeping.
//
// B. A documented exception after check-in kept the cleaning fee for every
//    account, though this file's own header documented a full refund. Yari
//    2026-12-03: it is the client's call, stated in their policy sentence,
//    and UNSTATED keeps the fee -- today's behaviour -- but says so.
import assert from "node:assert";

const { cancellationTier, calcCancellation } = await import("./src/cancellation.js");
const { parseCancellationPolicy } = await import("./src/policy.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");   // checkInHour 15, tz -4
const LF = String.fromCharCode(10);
const LONG_AGO = ANCHOR - 400 * DAY;                     // never inside grace

// ONE band kind since 2026-12-04, so the two SHAPES need two sentences. The
// notice shape on a band open from 28 nights, and the penalty shape on its own
// tenant for the one case that exercises it.
const BANDS = [
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 28n+: 30d 30n, notice 30n",
].join(LF);
const banded = { cancellationPolicy: parseCancellationPolicy(BANDS) };
const PENALTY_BANDS = [
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 90n+: spent+20%",
].join(LF);
const penaltyBanded = { cancellationPolicy: parseCancellationPolicy(PENALTY_BANDS) };

// The shape src/reschedule.js builds: the DROPPED nights as the basis, the
// whole stay for the band, and how many nights the guest keeps.
const shorten = ({ stayNights, keptNights, hoursBeforeCheckIn, rate = 100, t = banded }) => {
  const dropped = stayNights - keptNights;
  return cancellationTier(CHECK_IN, ANCHOR - hoursBeforeCheckIn * HOUR, t, null, {
    nights: dropped, stayNights, keptNights,
    nightlyRate: rate, rentBasis: dropped * rate, bookedAtMs: LONG_AGO,
  });
};
const charge = (t, basis) => Math.round(t.chargePct * basis * 100) / 100;

// ---- A1. THE DEFECT: every dropped night was past what the guest owed -----
// 60n mid-term, 10 nights in, shortened to 40. Notice is 30 nights, so the
// guest owes through night 40 -- which they are keeping and paying for anyway.
// The dropped nights are 41-60. Not one of them is owed, so the drop is free.
// It charged all 20 of them: $2,000 of a $2,000 basis.
{
  const t = shorten({ stayNights: 60, keptNights: 40, hoursBeforeCheckIn: -10 * 24 });
  assert.strictEqual(t.tier, "longterm_notice");
  assert.strictEqual(t.chargePct, 0,
    "the guest owes through night 40 and is keeping 40 -- the dropped tail is free");
  assert.strictEqual(charge(t, 2000), 0);
  console.log("A1) Shortening 60n to 40n inside a 30-night notice costs nothing");
}

// ---- A2. and the charge is the OVERLAP, not nothing ----------------------
// A check that only ever returns zero is worth nothing. Same stay shortened to
// 20 instead: nights 21-40 ARE inside the notice, so 20 of the 40 dropped
// nights are owed. Half the basis, not none of it and not all of it.
{
  const t = shorten({ stayNights: 60, keptNights: 20, hoursBeforeCheckIn: -10 * 24 });
  assert.strictEqual(t.chargePct, 0.5, "20 of the 40 dropped nights fall inside the notice");
  assert.strictEqual(charge(t, 4000), 2000);
  console.log("A2) Shortening the same stay to 20n charges the 20 nights that ARE owed");
}

// ---- A3. and it still charges everything when everything is owed ---------
// 40 nights in, shortened to 10: the guest owes through night 60 (capped at
// the stay), and every dropped night 11-60 is inside it.
{
  const t = shorten({ stayNights: 60, keptNights: 10, hoursBeforeCheckIn: -40 * 24 });
  assert.strictEqual(t.chargePct, 1, "nights 11-60 are all owed, so the whole basis is kept");
  assert.strictEqual(charge(t, 5000), 5000);
  console.log("A3) When every dropped night is owed, the whole basis is still charged");
}

// ---- A4. a long-term penalty: the 20% survives, the spent nights do not ---
// 120n, 40 nights in, 30 dropped. "spent+20%": the spent nights are 1-40, all
// inside the 90 the guest keeps, so none of the dropped pool is spent. What is
// left is the 20% of unused rent -- 600 of 3000, not the whole 3000.
{
  const t = shorten({ stayNights: 120, keptNights: 90, hoursBeforeCheckIn: -40 * 24, t: penaltyBanded });
  assert.strictEqual(t.tier, "longterm_penalty");
  assert.strictEqual(t.chargePct, 0.2);
  assert.strictEqual(charge(t, 3000), 600, "20% of the dropped rent, with no spent nights in it");
  console.log("A4) A long-term penalty keeps its 20% and drops the double-charged nights");
}

// ---- A5. before check-in is untouched ------------------------------------
// Nothing is spent yet, so there was never anything to double-charge. This
// answer was already right and has to stay exactly where it was.
{
  const t = shorten({ stayNights: 120, keptNights: 90, hoursBeforeCheckIn: 10 * 24, t: penaltyBanded });
  assert.strictEqual(t.chargePct, 0.2);
  assert.strictEqual(charge(t, 3000), 600);
  console.log("A5) Before check-in the long-term penalty is unchanged");
}

// ---- A6. WHOLE CANCELLATIONS ARE UNCHANGED -------------------------------
// The blast radius of this fix. A cancellation keeps no nights, so the whole
// stay IS the dropped tail and the overlap is the whole of it. 60n at 100, 10
// nights in: 10 spent + 30 notice = 40 nights of the 6000.
{
  const t = cancellationTier(CHECK_IN, ANCHOR + 10 * 24 * HOUR, banded, null, {
    nights: 60, nightlyRate: 100, rentBasis: 6000, bookedAtMs: LONG_AGO,
  });
  assert.strictEqual(t.tier, "longterm_notice");
  assert.strictEqual(charge(t, 6000), 4000, "a full cancellation prices exactly as it always did");
  console.log("A6) A whole cancellation is untouched -- no keptNights, no change");
}

// ---- A7. junk keptNights cannot make a drop free -------------------------
// It arrives from a form through reschedule.js. A string, a negative or a NaN
// must fall back to 0 (charge everything owed), never silently zero the charge.
{
  for (const junk of [undefined, null, "", "lots", NaN, -5, {}]) {
    const t = cancellationTier(CHECK_IN, ANCHOR + 10 * 24 * HOUR, banded, null, {
      nights: 60, stayNights: 60, keptNights: junk,
      nightlyRate: 100, rentBasis: 6000, bookedAtMs: LONG_AGO,
    });
    assert.strictEqual(charge(t, 6000), 4000, `keptNights ${String(junk)} must not move the charge in either direction`);
  }
  console.log("A7) Junk keptNights falls back to charging what is owed, never to zero");
}

// ---- the cleaning fee on a documented exception --------------------------

const snapshotFor = () => ({
  bookingId: "BK-1",
  createdAt: new Date(LONG_AGO).toISOString(),
  stay: { checkIn: CHECK_IN, nights: 3, nightlyRate: 100 },
  charges: { rentTotal: 300, cleaningFee: 65, processingFee: 24 },
  securityDeposit: { total: 350 },
  payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
});
const tenantSaying = (clause) => ({
  cancellationPolicy: parseCancellationPolicy(
    "grace 24h/7d, 24h 1n, check-in 100%" + (clause ? ", " + clause : "")),
});
const EXCEPTION = "full_refund";

// ---- B1. an exception BEFORE check-in refunds everything, as documented ---
{
  const calc = calcCancellation(snapshotFor(), ANCHOR - 30 * DAY, tenantSaying(null), EXCEPTION);
  assert.strictEqual(calc.tier, "exception_full_refund");
  assert.strictEqual(calc.cleaningRefund, 65);
  assert.strictEqual(calc.cleaningRule, "refunded_before_check_in");
  assert.strictEqual(calc.cleaningRuleDefaulted, undefined,
    "the clock settled it, so no default was needed");
  console.log("B1) An exception before check-in refunds the cleaning fee");
}

// ---- B2. after check-in, UNSTATED: kept, and SAID to be a default --------
// What every account does today, so nothing moves until a client opts in. The
// flag is the point: this defect was invisible because nothing reported that
// one answer had been hard-coded for everybody.
{
  const calc = calcCancellation(snapshotFor(), ANCHOR + 2 * HOUR, tenantSaying(null), EXCEPTION);
  assert.strictEqual(calc.tier, "exception_full_refund");
  assert.strictEqual(calc.cleaningRefund, 0, "the cleaner still has to be paid");
  assert.strictEqual(calc.cleaningRetained, 65);
  assert.strictEqual(calc.cleaningRule, "exception_keeps");
  assert.strictEqual(calc.cleaningRuleDefaulted, true, "and nobody chose this -- say so");
  assert.strictEqual(calc.totalRefund, 300 + 350, "rent and deposit go back, the fee does not");
  console.log("B2) After check-in with nothing stated the fee is kept AND flagged as a default");
}

// ---- B3. a client who says to refund it, gets it refunded ----------------
{
  const calc = calcCancellation(
    snapshotFor(), ANCHOR + 2 * HOUR, tenantSaying("exception refunds cleaning"), EXCEPTION);
  assert.strictEqual(calc.cleaningRefund, 65, "their policy says so");
  assert.strictEqual(calc.cleaningRetained, 0);
  assert.strictEqual(calc.cleaningRule, "exception_refunds_client_rule");
  assert.strictEqual(calc.cleaningRuleDefaulted, undefined, "a choice was made, so it is not a default");
  assert.strictEqual(calc.cleaningRetainedTo, undefined, "nobody keeps it, so nobody is named");
  assert.strictEqual(calc.totalRefund, 300 + 65 + 350);
  console.log("B3) A client whose policy refunds the fee on an exception gets it refunded");
}

// ---- B4. a client who says to keep it is not flagged as a default --------
// Same NUMBER as B2 and a different meaning. If the flag rode on the amount
// instead of on who decided, this case and B2 would be indistinguishable.
{
  const calc = calcCancellation(
    snapshotFor(), ANCHOR + 2 * HOUR, tenantSaying("exceptions keep the cleaning fee"), EXCEPTION);
  assert.strictEqual(calc.cleaningRefund, 0);
  assert.strictEqual(calc.cleaningRule, "exception_keeps");
  assert.strictEqual(calc.cleaningRuleDefaulted, undefined, "they chose it -- it is not a fallback");
  console.log("B4) Stating 'keep' gives B2's number with none of B2's uncertainty");
}

// ---- B5. THE LEAK: it must not reach an ordinary cancellation ------------
// A client who opts into refunding the fee on an EXCEPTION has not opted into
// refunding it on every late cancellation. That would hand back the cleaner's
// money on a stay that was occupied.
{
  const calc = calcCancellation(
    snapshotFor(), ANCHOR + 2 * HOUR, tenantSaying("exception refunds cleaning"), null);
  assert.strictEqual(calc.tier, "already_checked_in", "no override: an ordinary cancellation");
  assert.strictEqual(calc.cleaningRefund, 0, "the exception rule does not reach it");
  assert.strictEqual(calc.cleaningRetained, 65);
  assert.strictEqual(calc.cleaningRule, "kept_after_check_in");
  console.log("B5) The exception rule does not leak into ordinary cancellations");
}

// ---- B6. a legacy tenant has nowhere to state it, so it defaults ---------
// isLegacyPolicy tenants are not read through nativeCancellationPolicy at all.
// They must land on the safe answer and be reported, not throw or refund.
{
  const legacy = { depositPolicy: "tiered_legacy", deposit: { rule: "tiered" } };
  const calc = calcCancellation(snapshotFor(), ANCHOR + 2 * HOUR, legacy, EXCEPTION);
  assert.strictEqual(calc.cleaningRefund, 0);
  assert.strictEqual(calc.cleaningRuleDefaulted, true);
  console.log("B6) A legacy tenant cannot state the rule, so it keeps the fee and says so");
}

// ---- B7. the clause has to survive nativeCancellationPolicy -------------
// It REBUILDS the policy field by field. Parsing the clause was not enough:
// the first version of this change parsed it correctly and dropped it here, so
// every case above passed its parse and none of them reached the money.
{
  const { nativeCancellationPolicy } = await import("./src/policy.js");
  assert.strictEqual(
    nativeCancellationPolicy(tenantSaying("exception refunds cleaning")).exceptionRefundsCleaning,
    true, "a parsed clause has to come out the other side of the rebuild");
  assert.strictEqual(
    nativeCancellationPolicy(tenantSaying("exceptions keep cleaning")).exceptionRefundsCleaning,
    false, "including the false one -- dropping it would read as unstated");
  assert.strictEqual(
    "exceptionRefundsCleaning" in nativeCancellationPolicy(tenantSaying(null)),
    false, "and unstated stays absent, not false");
  console.log("B7) The clause survives the policy rebuild -- in all three states");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " a notice charges only the dropped nights it covers, and the exception fee rule is the client's.");
