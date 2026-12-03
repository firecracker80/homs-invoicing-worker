// Two rules Yari decided on 2026-12-03. Run: node test-grace-and-cleaning.mjs
//
// 1a. The grace period's LEAD TIME is measured at booking confirmation, not at
//     cancellation -- "within 24h of confirming, as long as check-in was 7+ days
//     away when confirmed". Both halves now run from the same moment.
//
// 2.  The cleaning fee is refunded in full before check-in and KEPT once the
//     guest has checked in, because the cleaner still has to be paid out of it.
//     Whose it is inherits payout.cleaningFeeTo -- no new default.
import assert from "node:assert";

const { cancellationTier, calcCancellation } = await import("./src/cancellation.js");
const { parseCancellationPolicy } = await import("./src/policy.js");

const HOUR = 3600000;
// checkInHour 15 and tzOffsetHours -4 are the defaults cancellationTier uses,
// so the check-in moment for 2026-07-10 is 19:00 UTC. Every time below is
// derived from that anchor rather than written out, so the arithmetic is
// visible instead of hidden in a literal.
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");

// "limited": full refund to 14 days, 50% from 7 to 14 days, nothing inside 7.
// Chosen deliberately -- inside 7 days it charges 100%, so grace applying or
// not is the difference between a full refund and losing everything. Under
// "moderate" both answers would be 0% and the test would prove nothing.
const tenant = { cancellationPolicy: parseCancellationPolicy(
  "grace 24h/7d, 7d 100%, 14d 50%, check-in 100%") };

const tierAt = (confirmedHoursBeforeCheckIn, hoursAfterConfirming) => {
  const bookedAtMs = ANCHOR - confirmedHoursBeforeCheckIn * HOUR;
  const nowMs = bookedAtMs + hoursAfterConfirming * HOUR;
  return cancellationTier(CHECK_IN, nowMs, tenant, null, {
    nights: 3, nightlyRate: 100, rentBasis: 300, bookedAtMs,
  });
};

// ---- 1. THE BUG: confirmed just over 7 days out, cancelled two hours later --
// Airbnb grants this: confirmed 7d 1h before check-in, cancelled inside 24h.
// The old code denied it, because by the time they cancelled only 6 days and 23
// hours remained. A window nobody would think to test, wrong for the life of
// the rule, and it failed against the guest.
{
  const t = tierAt(169, 2);
  assert.strictEqual(t.tier, "grace_period",
    `confirmed 7d1h out and cancelled 2h later is inside the grace period, got ${t.tier}`);
  assert.strictEqual(t.chargePct, 0, "which means a full refund");
  // What it used to do, stated so the regression is unmistakable: 167 hours
  // remain, which is inside the 7-day band, which charges 100%.
  assert.ok(t.hoursUntil < 168, "and it does so even though under 168h remain now");
  console.log("1) Confirmed 7d1h out, cancelled 2h later: full refund, not a 100% charge");
}

// ---- 2. the lead-time check still BITES ------------------------------------
// A check that cannot fail is worth nothing. Confirmed 6 days out is inside 24h
// of booking but was never 7 days clear of check-in, so grace must NOT apply.
{
  const t = tierAt(144, 1);
  assert.notStrictEqual(t.tier, "grace_period",
    "confirmed only 6 days before check-in was never 7 days clear -- no grace");
  assert.strictEqual(t.tier, "under_168h");
  assert.strictEqual(t.chargePct, 1, "inside 7 days this policy keeps everything");
  console.log("2) Confirmed 6 days out gets NO grace, however fast they cancel");
}

// ---- 3. the 24h half still bites too ---------------------------------------
{
  const t = tierAt(30 * 24, 25);
  assert.notStrictEqual(t.tier, "grace_period", "25 hours after confirming is past the window");
  assert.strictEqual(t.tier, "full_refund", "though 29 days out it is a full refund anyway");
  console.log("3) 25 hours after confirming is outside the grace window");
}

// ---- 4. the boundary is inclusive, on both halves --------------------------
{
  assert.strictEqual(tierAt(168, 24).tier, "grace_period",
    "confirmed exactly 7 days out and cancelled exactly 24h later is still inside");
  assert.strictEqual(tierAt(167.9, 1).tier, "under_168h",
    "a minute under 7 days of lead time at booking is outside");
  console.log("4) Exactly 7 days of lead and exactly 24h elapsed both still qualify");
}

// ---- 5. no confirmation time: denied, never assumed -----------------------
// Granting a full refund on a missing timestamp would make every
// un-timestamped booking free to cancel.
{
  const t = cancellationTier(CHECK_IN, ANCHOR - 167 * HOUR, tenant, null, {
    nights: 3, nightlyRate: 100, rentBasis: 300, bookedAtMs: NaN,
  });
  assert.notStrictEqual(t.tier, "grace_period", "no bookedAtMs means the rule cannot be evaluated");
  console.log("5) A booking with no confirmation time is denied grace, not granted it");
}

// ---- 6. RESCHEDULE gets the same rule ------------------------------------
// reschedule.js calls cancellationTier itself, with the dropped nights as the
// basis, so a change to the grace rule changes reschedule behaviour too. Same
// shape it builds (src/reschedule.js), to prove the fix reaches that path
// rather than only the cancellation one.
{
  const bookedAtMs = ANCHOR - 169 * HOUR;
  const t = cancellationTier(CHECK_IN, bookedAtMs + 2 * HOUR, tenant, null, {
    nights: 2,              // droppedNights, not the whole stay
    nightlyRate: 100,
    rentBasis: 200,         // lostRent
    bookedAtMs,
  });
  assert.strictEqual(t.tier, "grace_period",
    "shortening a stay inside the grace period costs the guest nothing");
  assert.strictEqual(t.chargePct, 0, "so the reschedule admin fee is zero");
  console.log("6) The reschedule shortening path gets the same grace rule");
}

// ---- the cleaning fee ------------------------------------------------------

const snapshotFor = (checkIn, { cleaningFeeTo = "manager" } = {}) => ({
  bookingId: "BK-1",
  createdAt: "2026-01-01T00:00:00.000Z",   // long before check-in: never in grace
  stay: { checkIn, nights: 3, nightlyRate: 100 },
  charges: { rentTotal: 300, cleaningFee: 65, processingFee: 24 },
  securityDeposit: { total: 350 },
  payout: { ownerPct: 0.8, cleaningFeeTo },
});

// ---- 7. before check-in: refunded in full, as it always was ---------------
{
  const calc = calcCancellation(snapshotFor(CHECK_IN), ANCHOR - 30 * 24 * HOUR, tenant, null);
  assert.strictEqual(calc.tier, "full_refund");
  assert.strictEqual(calc.cleaningRefund, 65);
  assert.strictEqual(calc.cleaningRetained, 0);
  assert.strictEqual(calc.cleaningRetainedTo, undefined,
    "nobody is keeping it, so nobody is named as keeping it");
  assert.strictEqual(calc.totalRefund, 300 + 65 + 350);
  console.log("7) Before check-in the cleaning fee is refunded in full");
}

// ---- 8. THE CHANGE: once checked in, it is kept --------------------------
// The property was occupied, so the clean still has to happen and still has to
// be paid for. Refunding it handed back the money that pays for it.
{
  const calc = calcCancellation(snapshotFor(CHECK_IN), ANCHOR + 2 * HOUR, tenant, null);
  assert.strictEqual(calc.tier, "already_checked_in");
  assert.strictEqual(calc.cleaningRefund, 0, "not refunded once the guest has checked in");
  assert.strictEqual(calc.cleaningRetained, 65);
  assert.strictEqual(calc.totalRefund, 350,
    "only the deposit goes back: rent is kept at 100%, cleaning is kept, the fee is never refunded");
  assert.strictEqual(calc.totalRetained, 300 + 24 + 65,
    "and the retained total now includes the cleaning fee");
  console.log("8) Once checked in the cleaning fee is kept, and lands in totalRetained");
}

// ---- 9. whose it is inherits cleaningFeeTo, with no new default -----------
{
  const toManager = calcCancellation(snapshotFor(CHECK_IN), ANCHOR + 2 * HOUR, tenant, null);
  assert.strictEqual(toManager.cleaningRetainedTo, "manager",
    "the usual case: the manager pays the cleaner");

  const toOwner = calcCancellation(
    snapshotFor(CHECK_IN, { cleaningFeeTo: "owner" }), ANCHOR + 2 * HOUR, tenant, null);
  assert.strictEqual(toOwner.cleaningRetainedTo, "owner",
    "an account whose agreement says the owner earns it keeps that attribution");
  console.log("9) The kept fee follows cleaningFeeTo -- this calculation invents no default");
}

// ---- 10. it does NOT ride on the rent split ------------------------------
// payoutSplit divides the retained RENT by ownerPct. The cleaning fee is not
// rent and does not follow that percentage, so folding it in would pay 80% of
// the cleaner's money to the owner.
{
  const calc = calcCancellation(snapshotFor(CHECK_IN), ANCHOR + 2 * HOUR, tenant, null);
  assert.strictEqual(calc.payoutSplit.owner, 240, "80% of the 300 rent, and nothing else");
  assert.strictEqual(calc.payoutSplit.manager, 60);
  assert.strictEqual(calc.payoutSplit.owner + calc.payoutSplit.manager, calc.charge,
    "the split still accounts for exactly the retained rent");
  console.log("10) The kept cleaning fee stays out of the rent split");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " grace is measured from confirmation on both halves, and a checked-in guest's cleaning fee is kept.");
