// An owner's own-words cancellation policy stops for the manager's figure.
// Run: node test-custom-policy-needs-manager.mjs
//
// THE MEASURED DEFECT (2026-12-08, on live source). An owner who wrote their
// cancellation terms in their own words got them accepted and silently
// discarded:
//
//   - parsed to tiers: [], checkedInChargePct: 0, grace: null, prose in
//     `unparsed` and never read again
//   - cancelling 1 day out, where the owner wrote "after that we keep half"
//     -> full_refund, chargePct 0
//   - cancelling MID-STAY, where the owner wrote "no refunds once the stay
//     begins" -> already_checked_in, chargePct 0. A stay in progress refunded
//     in full.
//   - the guest note read: "No cancellation terms are recorded for this
//     booking."
//
// Same hole as the absent-policy case on Luminara (12/04), but reachable by an
// owner doing exactly what "HOMS Doesn't Set Policy" invites them to do. That
// principle is also the fix: the Worker never has to UNDERSTAND a custom
// policy -- only store it, show it, and accept the manager's number.
import assert from "node:assert";

const { parseCancellationPolicy, nativeCancellationPolicy, describeCancellationPolicy } =
  await import("./src/policy.js");
const { cancellationTier, calcCancellation, managerChargePct } =
  await import("./src/cancellation.js");

const PROSE = "Cancel up to 30 days before arrival for a full refund. After that we keep "
  + "half. No refunds once the stay begins.";

const tenantWith = (text) => ({
  brandName: "Casa Prosa", currency: "USD", ownerPct: 0.85, checkInHour: 15, tzOffsetHours: -4,
  cancellationPolicy: parseCancellationPolicy(text),
});
const CUSTOM = tenantWith(PROSE);
const STRUCTURED = tenantWith("grace 24h/7d, 5d 1n+50%, check-in 100%");
const BLANK = tenantWith("");

const CHECK_IN = "2026-12-20";
const at = (hoursBeforeCheckIn) =>
  new Date(`${CHECK_IN}T00:00:00Z`).getTime() + (15 + 4) * 3600000 - hoursBeforeCheckIn * 3600000;
const stay = { nights: 5, nightlyRate: 200, rentBasis: 1000, bookedAtMs: at(24 * 60) };

// ---- 1. the three states are told apart, and STORED ------------------------
{
  assert.strictEqual(parseCancellationPolicy(PROSE).kind, "custom");
  assert.strictEqual(parseCancellationPolicy("").kind, "none");
  assert.strictEqual(parseCancellationPolicy("none").kind, "none");
  assert.strictEqual(parseCancellationPolicy("grace 24h/7d, 5d 50%").kind, "structured");
  // One bad clause among good ones is STILL structured -- it lands in
  // `unparsed` for somebody to see, which is the existing, correct behaviour.
  const mixed = parseCancellationPolicy("5d 50%, ask me about long stays");
  assert.strictEqual(mixed.kind, "structured");
  assert.strictEqual(mixed.unparsed.length, 1);
  console.log("1) none / custom / structured are distinguished and stamped at parse time");
}

// ---- 2. THE STAMP SURVIVES nativeCancellationPolicy ------------------------
//
// That function REBUILDS the policy from stored fields and drops anything it
// does not name -- the trap its own comment warns about for
// exceptionRefundsCleaning. A dropped kind would restore the silent refund.
{
  const rebuilt = nativeCancellationPolicy(CUSTOM);
  assert.strictEqual(rebuilt.kind, "custom");
  assert.strictEqual(rebuilt.customText, PROSE, "the owner's exact words survive the rebuild");
  assert.strictEqual(nativeCancellationPolicy(STRUCTURED).kind, "structured");

  // A tenant stored BEFORE the stamp existed: no kind, and no rules either.
  // That is the old silent case, and reading it as structured is what gave the
  // full refund -- so shape decides, and it decides conservatively.
  const legacyEmpty = nativeCancellationPolicy({ cancellationPolicy: { tiers: [] } });
  assert.strictEqual(legacyEmpty.kind, "none");
  console.log("2) kind and customText survive the policy rebuild; a pre-stamp empty reads as none");
}

// ---- 3. THE REGRESSION: no rate is computed, at any notice -----------------
{
  for (const [label, hours] of [["30 days out", 24 * 30], ["1 day out", 24], ["2 hours out", 2]]) {
    const r = cancellationTier(CHECK_IN, at(hours), CUSTOM, undefined, stay);
    assert.strictEqual(r.chargePct, null, `${label}: a custom policy has no computable rate`);
    assert.strictEqual(r.tier, "custom_policy");
    assert.strictEqual(r.needsManagerDecision, true);
    assert.strictEqual(r.policyText, PROSE);
  }
  console.log("3) No notice period produces a rate -- 30 days, 1 day and 2 hours all refuse");
}

// ---- 4. MID-STAY: the worst case, and the one that was silent -------------
{
  const r = cancellationTier(CHECK_IN, at(-48), CUSTOM, undefined, stay);
  assert.strictEqual(r.chargePct, null);
  assert.notStrictEqual(r.chargePct, 0,
    'before the fix this was already_checked_in at 0% -- a full refund on a stay in '
    + 'progress, against an owner who wrote "No refunds once the stay begins"');
  assert.strictEqual(r.tier, "custom_policy");
  console.log("4) Mid-stay refuses too -- it used to refund a stay in progress in full");
}

// ---- 5. chargePct is NULL, not 0, and the money path stops before using it --
//
// `null * rent` is 0 in JavaScript. A null that reached the arithmetic would
// compute a full refund and settle it -- the same defect one layer down, and
// harder to see. So calcCancellation must RETURN rather than multiply.
{
  const snapshot = {
    bookingId: "BK-PROSE", stay: { checkIn: CHECK_IN, nights: 5, nightlyRate: 200 },
    charges: { rentTotal: 1000, cleaningFee: 65, processingFee: 63.9 },
    securityDeposit: { total: 200 }, payout: { ownerPct: 0.85 },
    settled: true, createdAt: new Date(at(24 * 60)).toISOString(),
  };
  const calc = calcCancellation(snapshot, at(24), CUSTOM, undefined);
  assert.strictEqual(calc.needsManagerDecision, true);
  assert.strictEqual(calc.policyText, PROSE);
  // Not one money field is computed.
  for (const k of ["rentUnitRefund", "depositRefund", "charge", "ownerCharge", "managerCharge"]) {
    assert.strictEqual(calc[k], undefined, `${k} must not be computed without a rate`);
  }
  // The amounts it DOES carry are the inputs a manager needs to decide, read
  // straight off the booking -- not a proposed settlement.
  assert.strictEqual(calc.rentBasis, 1000);
  assert.strictEqual(calc.cleaning, 65);
  assert.strictEqual(calc.deposit, 200);
  assert.strictEqual(calc.processingFee, 63.9);
  console.log("5) calcCancellation returns a decision request and computes no money at all");
}

// ---- 6. the manager's figure resolves it ----------------------------------
{
  const r = cancellationTier(CHECK_IN, at(24), CUSTOM, "50%", stay);
  assert.strictEqual(r.chargePct, 0.5);
  assert.strictEqual(r.tier, "manager_priced");
  assert.strictEqual(r.manager, true);
  assert.ok(!r.needsManagerDecision);

  const snapshot = {
    bookingId: "BK-PROSE", stay: { checkIn: CHECK_IN, nights: 5, nightlyRate: 200 },
    charges: { rentTotal: 1000, cleaningFee: 65, processingFee: 63.9 },
    securityDeposit: { total: 200 }, payout: { ownerPct: 0.85 },
    settled: true, createdAt: new Date(at(24 * 60)).toISOString(),
  };
  const calc = calcCancellation(snapshot, at(24), CUSTOM, "50%");
  assert.ok(!calc.needsManagerDecision, "a figure was supplied, so it settles");
  assert.strictEqual(calc.tier, "manager_priced");
  assert.strictEqual(calc.chargePct, 0.5);
  console.log("6) A manager sending \"50%\" prices and settles the same booking");
}

// ---- 7. the override forms, and the one that is REFUSED -------------------
{
  assert.strictEqual(managerChargePct("35%"), 0.35);
  assert.strictEqual(managerChargePct("0.35"), 0.35);
  assert.strictEqual(managerChargePct(".5"), 0.5);
  assert.strictEqual(managerChargePct("0"), 0);
  assert.strictEqual(managerChargePct("1"), 1);
  assert.strictEqual(managerChargePct("50,5%"), 0.505, "a comma decimal, as written in the DR");
  // A BARE 35 IS REFUSED: it reads as 35% or 3500% depending on who is
  // looking, and guessing wrong by a factor of a hundred keeps the whole
  // booking. Refused means it falls through to the policy, not to zero.
  assert.strictEqual(managerChargePct("35"), null);
  assert.strictEqual(managerChargePct("120%"), null, "more than the guest was ever charged");
  assert.strictEqual(managerChargePct("-10%"), null, "paying a guest to cancel");
  assert.strictEqual(managerChargePct("full_refund"), null, "that is the exception flag, handled first");
  assert.strictEqual(managerChargePct(""), null);
  assert.strictEqual(managerChargePct(undefined), null);
  // And a refused value does NOT quietly price at zero.
  const r = cancellationTier(CHECK_IN, at(24), CUSTOM, "35", stay);
  assert.strictEqual(r.chargePct, null);
  assert.strictEqual(r.needsManagerDecision, true);
  console.log("7) \"35%\" and 0.35 are accepted; a bare 35 is refused and does not price at zero");
}

// ---- 8. the exception flag still wins, and still means a full refund ------
{
  const r = cancellationTier(CHECK_IN, at(-48), CUSTOM, "full_refund", stay);
  assert.strictEqual(r.tier, "exception_full_refund");
  assert.strictEqual(r.chargePct, 0);
  console.log("8) A documented exception still overrides a custom policy");
}

// ---- 9. THE GUEST IS SHOWN THE OWNER'S TERMS -----------------------------
//
// The note used to read "No cancellation terms are recorded for this booking"
// while the owner's words sat unread in `unparsed`. Saying that over the top
// of terms the owner did write is the part that misleads a guest.
{
  const note = describeCancellationPolicy(nativeCancellationPolicy(CUSTOM), "en-US", 5);
  assert.strictEqual(note, PROSE, "verbatim -- a paraphrase of a refund term is a different term");
  assert.ok(!/no cancellation terms/i.test(note));

  // No translation either way: the owner's wording is the term.
  const es = describeCancellationPolicy(nativeCancellationPolicy(CUSTOM), "es-DO", 5);
  assert.strictEqual(es, PROSE);

  // The processing-fee sentence still rides along, since that is the Worker's
  // own rule and not the owner's.
  const withFee = describeCancellationPolicy(
    nativeCancellationPolicy(CUSTOM), "en-US", 5, { hasProcessingFee: true });
  assert.ok(withFee.startsWith(PROSE));
  assert.ok(withFee.length > PROSE.length, "the non-refundable fee is still stated");

  // A blank policy is a real instruction and still says so.
  const none = describeCancellationPolicy(nativeCancellationPolicy(BLANK), "en-US", 5);
  assert.ok(/no cancellation terms/i.test(none),
    "blank genuinely has no terms -- that message is correct there, and only there");
  console.log("9) A custom policy's note is the owner's own words, verbatim, in either locale");
}

// ---- 10. structured policies are untouched -------------------------------
{
  const r = cancellationTier(CHECK_IN, at(24), STRUCTURED, undefined, stay);
  assert.strictEqual(typeof r.chargePct, "number", "a priceable policy still prices");
  assert.ok(!r.needsManagerDecision);
  // Blank still means refund everything -- a deliberate instruction, not a gap.
  const blank = cancellationTier(CHECK_IN, at(24), BLANK, undefined, stay);
  assert.strictEqual(blank.chargePct, 0);
  assert.strictEqual(blank.tier, "full_refund");
  assert.ok(!blank.needsManagerDecision,
    "blank is an answer; turning it into a manager prompt would stall every account that means it");
  console.log("10) Structured policies price as before; blank still means refund everything");
}

console.log("\nAll custom-policy cases passed.");
