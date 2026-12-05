// Mid-term and long-term stays are priced by their own band.
// Run: node test-stay-length-bands.mjs
//
// Bands approved by Yari 2026-12-03: under 28 nights is a short stay, 28-89 is
// mid-term, 90+ is long term. The BANDS are policy; the THRESHOLDS are
// configuration -- they come from the client's own policy sentence and no
// number in src/ decides them, which is what these tests pin.
//
// Mid-term, in her words: 30+ days before check-in is a full refund; under 30
// days the guest pays the first 30 nights (or all of them if the stay is
// shorter) and the rest is refunded; after check-in they give 30 days' notice,
// pay through it, and the unused remainder is refunded.
//
// Long term is a penalty percentage set by each client with NO default in code:
// kept = the nights already spent, plus the penalty share of the rent not yet
// used, the same formula either side of check-in.
import assert from "node:assert";

const { cancellationTier, calcCancellation } = await import("./src/cancellation.js");
const { parseCancellationPolicy, bandFor } = await import("./src/policy.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");   // checkInHour 15, tz -4
const LF = String.fromCharCode(10);

// TWO sentences since 2026-12-04, because there is now ONE band kind.
//
// The mid-term kind was removed (Yari: DR law has no mid-term category, and
// the chosen shape uses a single long-stay rule). `longterm` still takes a
// closed range, so both SHAPES are still reachable and still tested -- the
// notice shape on a bounded band, and the penalty shape on an open-ended one.
// They can no longer share one sentence: two lines of the same kind means the
// first one wins, which case 2b pins.
const NOTICE_POLICY = [
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 28-89n: 30d 30n, notice 30n",
].join(LF);
const PENALTY_POLICY = [
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 90n+: spent+20%",
].join(LF);

const tenantNotice = { cancellationPolicy: parseCancellationPolicy(NOTICE_POLICY) };
const tenantPenalty = { cancellationPolicy: parseCancellationPolicy(PENALTY_POLICY) };

// Cancelled `hoursBeforeCheckIn` before check-in (negative = already in the
// stay), on a booking confirmed long enough ago to be outside the grace window.
const tierFor = (nights, hoursBeforeCheckIn, { rate = 100, t = tenantNotice } = {}) => {
  const nowMs = ANCHOR - hoursBeforeCheckIn * HOUR;
  return cancellationTier(CHECK_IN, nowMs, t, null, {
    nights, nightlyRate: rate, rentBasis: nights * rate,
    bookedAtMs: ANCHOR - 400 * DAY,
  });
};

// ---- 1. the policy sentence parses with nothing left over ------------------
{
  for (const [label, t] of [["notice", tenantNotice], ["penalty", tenantPenalty]]) {
    const p = t.cancellationPolicy;
    assert.deepStrictEqual(p.unparsed, [],
      `${label}: every clause has to be understood -- leftovers mean a rule that silently does nothing: ${JSON.stringify(p.unparsed)}`);
    // The short-stay ladder is untouched by the band line sitting beside it.
    assert.deepStrictEqual(p.tiers, [{ underHours: 24, nights: 1, remainderPct: 0 }]);
    assert.strictEqual(p.bands?.midterm, undefined, `${label}: there is no mid-term kind any more`);
  }
  const n = tenantNotice.cancellationPolicy.bands.longterm;
  assert.strictEqual(n.minNights, 28);
  assert.strictEqual(n.maxNights, 89, "a closed range is still expressible");
  assert.strictEqual(n.noticeNights, 30);
  const g = tenantPenalty.cancellationPolicy.bands.longterm;
  assert.strictEqual(g.minNights, 90);
  assert.strictEqual(g.maxNights, null, "90n+ is open-ended");
  assert.deepStrictEqual(g.penalty, { spent: true, remainderPct: 0.2 });
  console.log("1) Both band shapes parse, nothing unparsed, short-stay tiers intact");
}

// ---- 2. THE TRAP a band line exists to avoid ------------------------------
// The short-stay parser splits on commas. A band line left in place has its
// clauses scattered across the short-stay tiers AND STILL PARSES: before the
// band lines were pulled out first, "midterm 28-89n: 30d 30n" was read as a
// short-stay tier keeping EIGHTY-NINE nights inside 30 days.
{
  const tiers = tenantNotice.cancellationPolicy.tiers;
  assert.ok(!tiers.some((t) => t.nights === 89),
    "89 nights is the band's upper bound being misread as a nights-kept rule");
  assert.ok(!tiers.some((t) => t.underHours === 720),
    "and 30d is the band's own window, not a short-stay one");
  console.log("2) A band's own numbers never leak into the short-stay tiers");
}

// ---- 2b. a "midterm" line is no longer a band, and SAYS so --------------
// The mid-term kind was removed 2026-12-04. The thing that must not happen is
// it being silently ignored: an account whose sentence still says "midterm ..."
// has to surface, not quietly lose its long-stay rule and price a 60-night
// cancellation off the short-stay ladder.
{
  const legacy = parseCancellationPolicy([
    "grace 24h/7d, 24h 1n, check-in 100%",
    "midterm 28-89n: 30d 30n, notice 30n",
  ].join(LF));
  assert.strictEqual(legacy.bands?.midterm, undefined, "there is no such kind");
  assert.ok(!legacy.bands || Object.keys(legacy.bands).length === 0,
    "and no band was built from it at all");
  assert.ok(legacy.unparsed.length > 0,
    "and the line surfaces in unparsed instead of vanishing: " + JSON.stringify(legacy.unparsed));
  assert.strictEqual(bandFor(legacy, 60), null, "so 60 nights selects no band at all");
  console.log("2b) A legacy mid-term line surfaces in unparsed rather than vanishing");
}

// ---- 2c. two bands of the same kind: the first one wins -----------------
// There is one kind now, so a sentence cannot carry two bands. If somebody
// writes two anyway, the FIRST is kept -- which is the same precedence that
// lets an account override a preset. Pinned because the alternative (last one
// wins) would make a sentence's meaning depend on line order in a way nobody
// would expect.
{
  const two = parseCancellationPolicy([
    "grace 24h/7d, 24h 1n, check-in 100%",
    "longterm 28n+: notice 30n",
    "longterm 90n+: spent+20%",
  ].join(LF));
  assert.strictEqual(two.bands.longterm.minNights, 28, "the first band line wins");
  assert.strictEqual(two.bands.longterm.noticeNights, 30);
  assert.strictEqual(two.bands.longterm.penalty, null, "the second line's rule is not merged in");
  console.log("2c) Two band lines of one kind: the first wins, nothing merges");
}

// ---- 3. band selection, including both edges ------------------------------
{
  const p = tenantNotice.cancellationPolicy;
  assert.strictEqual(bandFor(p, 27), null, "27 nights is below the band");
  assert.strictEqual(bandFor(p, 28).kind, "longterm", "28 is the first night in it");
  assert.strictEqual(bandFor(p, 89).kind, "longterm", "89 is the last");
  assert.strictEqual(bandFor(p, 90), null, "90 is past a CLOSED band's top, so no band");
  const q = tenantPenalty.cancellationPolicy;
  assert.strictEqual(bandFor(q, 89), null, "89 is below an open band starting at 90");
  assert.strictEqual(bandFor(q, 90).kind, "longterm", "90 is its first night");
  assert.strictEqual(bandFor(q, 365).kind, "longterm", "and it never ends");
  console.log("3) Both edges of a closed band, and the open edge of an open one");
}

// ---- 4. a short stay is untouched by any of this -------------------------
// The whole change has to be invisible to the stays that make up almost all of
// them, and to every account with no bands configured.
{
  const t = tierFor(3, 12);
  assert.strictEqual(t.tier, "under_24h", "a 3-night stay still uses the short-stay ladder");
  const noBands = { cancellationPolicy: parseCancellationPolicy("grace 24h/7d, 24h 1n, check-in 100%") };
  const u = cancellationTier(CHECK_IN, ANCHOR - 12 * HOUR, noBands, null, {
    nights: 45, nightlyRate: 100, rentBasis: 4500, bookedAtMs: ANCHOR - 400 * DAY,
  });
  assert.strictEqual(u.tier, "under_24h",
    "a 45-night stay on an account with NO bands keeps today's behaviour exactly");
  console.log("4) Short stays, and accounts with no bands, behave as before");
}

// ---- 5. mid-term, 30+ days out: full refund -----------------------------
{
  const t = tierFor(45, 31 * 24);
  assert.strictEqual(t.tier, "full_refund");
  assert.strictEqual(t.chargePct, 0);
  console.log("5) Mid-term cancelled 31 days out is a full refund");
}

// ---- 6. mid-term, inside 30 days: the first 30 nights ------------------
// 45 nights at 100 = 4500. Keep 30 nights = 3000, refund 1500.
{
  const t = tierFor(45, 20 * 24);
  assert.strictEqual(t.tier, "longterm_under_720h");
  assert.strictEqual(round2(t.chargePct * 4500), 3000, "30 of the 45 nights are paid for");
  console.log("6) Mid-term inside 30 days keeps the first 30 nights");
}

// ---- 7. "or all of them, if fewer" --------------------------------------
// A 28-night stay cannot owe 30 nights. Capped at the stay, never over 100%.
{
  const t = tierFor(28, 10 * 24);
  assert.strictEqual(t.chargePct, 1,
    "a 28-night stay inside 30 days' notice owes all 28 nights, not 30");
  console.log("7) A stay shorter than the notice period owes all of it, never more");
}

// ---- 8. mid-term after check-in: pay through 30 days' notice -----------
// 60 nights at 100 = 6000. Ten nights in, notice today: 10 spent + 30 notice =
// 40 nights = 4000 kept, 2000 refunded.
{
  const t = tierFor(60, -10 * 24);
  assert.strictEqual(t.tier, "longterm_notice");
  assert.strictEqual(round2(t.chargePct * 6000), 4000,
    "10 nights spent plus 30 nights' notice is 40 of the 60 nights");
  console.log("8) Mid-term after check-in pays the nights spent plus the notice period");
}

// ---- 9. the notice period cannot exceed the stay ----------------------
// 40 nights in to a 60-night stay: 40 + 30 is past the end, so they owe all 60
// and the refund is zero -- not a charge for 70 nights.
{
  const t = tierFor(60, -40 * 24);
  assert.strictEqual(t.chargePct, 1, "capped at the stay that was actually sold");
  console.log("9) Nights spent plus notice is capped at the stay");
}

// ---- 10. the cleaning fee is kept after check-in HERE TOO -------------
// This is the one that would have gone wrong quietly. The cleaning rule was
// written as `tier === "already_checked_in"`, and a mid-term notice carries the
// tier `midterm_notice` -- so the string test would have refunded the cleaning
// fee on exactly the longest stays. It is keyed on the clock instead.
{
  const snapshot = {
    bookingId: "BK-MID", createdAt: "2026-01-01T00:00:00.000Z",
    stay: { checkIn: CHECK_IN, nights: 60, nightlyRate: 100 },
    charges: { rentTotal: 6000, cleaningFee: 120, processingFee: 0 },
    securityDeposit: { total: 500 },
    payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
  };
  const calc = calcCancellation(snapshot, ANCHOR + 10 * DAY, tenantNotice, null);
  assert.strictEqual(calc.tier, "longterm_notice");
  assert.strictEqual(calc.cleaningRefund, 0, "the guest occupied the property -- the clean still happens");
  assert.strictEqual(calc.cleaningRetained, 120);
  assert.strictEqual(calc.totalRefund, 2000 + 500, "unused nights plus the deposit, and no cleaning");
  console.log("10) A mid-term notice keeps the cleaning fee, like any other checked-in cancellation");
}

// ---- 11. long term before check-in: the penalty on the whole rent -----
// 120 nights at 100 = 12000. Nothing spent, so 20% of 12000 = 2400 kept.
{
  const t = tierFor(120, 60 * 24, { t: tenantPenalty });
  assert.strictEqual(t.tier, "longterm_penalty");
  assert.strictEqual(round2(t.chargePct * 12000), 2400, "20% of the rent not yet used");
  console.log("11) Long term before check-in keeps the penalty share of the whole rent");
}

// ---- 12. long term after check-in: SAME formula ----------------------
// 30 nights in: 3000 for the nights spent, plus 20% of the remaining 9000 =
// 1800, so 4800 kept and 7200 refunded.
{
  const t = tierFor(120, -30 * 24, { t: tenantPenalty });
  assert.strictEqual(t.tier, "longterm_penalty", "the same tier either side of check-in");
  assert.strictEqual(round2(t.chargePct * 12000), 4800,
    "3000 for the nights spent, plus 20% of the 9000 not yet used");
  console.log("12) Long term after check-in uses the same formula, with nights spent added");
}

// ---- 13. the long-term percentage has NO default in code -------------
// A client who has not set one must not have a rate invented for them. The
// band cannot price anything, so it falls through rather than charging zero --
// which would be a silent free cancellation on the longest bookings there are.
{
  const noPct = { cancellationPolicy: parseCancellationPolicy(
    ["grace 24h/7d, 24h 1n, check-in 100%", "longterm 90n+: notice 0n"].join(LF)) };
  const t = cancellationTier(CHECK_IN, ANCHOR - 60 * DAY, noPct, null, {
    nights: 120, nightlyRate: 100, rentBasis: 12000, bookedAtMs: ANCHOR - 400 * DAY,
  });
  assert.notStrictEqual(t.chargePct, undefined, "it still prices the cancellation");
  assert.ok(t.tier !== "longterm_penalty", "but not with a penalty nobody configured");
  console.log("13) No penalty configured means no invented rate");
}

// ---- 14. grace reaches a long stay ----------------------------------
// CONFIRMED by Yari 2026-12-03. This was a flagged assumption -- she had
// specified the bands but not whether grace survived into them -- and the
// answer is that it does. Kept pinned, because a decision somebody made is
// exactly the thing a later refactor should not quietly reverse.
{
  const bookedAtMs = ANCHOR - 200 * HOUR;
  const t = cancellationTier(CHECK_IN, bookedAtMs + 2 * HOUR, tenantPenalty, null, {
    nights: 120, nightlyRate: 100, rentBasis: 12000, bookedAtMs,
  });
  assert.strictEqual(t.tier, "grace_period",
    "a 120-night booking made by mistake is at least as worth undoing as a weekend");
  console.log("14) The grace period applies inside every band (confirmed, not assumed)");
}

// ---- 15. THE RESCHEDULE DEFECT: the band follows the STAY, not the drop ----
// Found by Cadence 2026-12-03 in review, after this shipped. reschedule.js
// passes the DROPPED nights as `nights`, deliberately -- they are the pricing
// basis. But bandFor() read the same field, so the band was chosen by how much
// was dropped. Shortening a stay appeared to change how long the stay was.
//
// A 100-night booking shortened by 40, ten days out. 100 nights is long term
// (20% of the unused rent). 40 nights looks mid-term, which keeps the first 30
// of the 40 dropped nights -- 0.75 of the dropped rent instead of 0.20.
{
  const t = cancellationTier(CHECK_IN, ANCHOR - 10 * DAY, tenantPenalty, null, {
    nights: 40,            // dropped nights: the pricing basis
    stayNights: 100,       // the booking's own length: what picks the band
    nightlyRate: 100,
    rentBasis: 4000,       // lostRent
    bookedAtMs: ANCHOR - 400 * DAY,
  });
  assert.strictEqual(t.tier, "longterm_penalty",
    "a 100-night booking is long term however much of it is being dropped");
  assert.strictEqual(round2(t.chargePct * 4000), 800, "20% of the dropped rent, not 75% of it");
  assert.notStrictEqual(round2(t.chargePct * 4000), 3000,
    "3000 is what the mid-term band would have kept -- the old answer");
  console.log("15) Shortening a 100-night stay is priced long term, not mid-term");
}

// ---- 16. and the other direction: the band is not LOST --------------------
// A 60-night stay dropping 10 fell off the bands entirely, because 10 is under
// 28, and landed on the short-stay ladder -- which at ten days out is a FULL
// REFUND. A mid-term booking could be shortened for free.
{
  const t = cancellationTier(CHECK_IN, ANCHOR - 10 * DAY, tenantNotice, null, {
    nights: 10, stayNights: 60, nightlyRate: 100, rentBasis: 1000,
    bookedAtMs: ANCHOR - 400 * DAY,
  });
  assert.strictEqual(t.tier, "longterm_under_720h", "60 nights is mid-term, dropping 10 does not change that");
  assert.notStrictEqual(t.tier, "full_refund", "which is what it used to be -- free to shorten");
  // They still owe the first 30 nights of a mid-term stay, and all 10 dropped
  // nights sit inside that, so the whole dropped amount is kept.
  assert.strictEqual(t.chargePct, 1, "the dropped nights are all inside the 30 they owe");
  console.log("16) A mid-term stay keeps its band when shortened -- not a free reschedule");
}

// ---- 17. a plain cancellation is untouched by the new field --------------
// `stayNights` is absent on every cancellation, so it must resolve to exactly
// what it resolved to before, or the fix changes the path it was not meant to.
{
  const withOut = cancellationTier(CHECK_IN, ANCHOR - 10 * DAY, tenantPenalty, null, {
    nights: 100, nightlyRate: 100, rentBasis: 10000, bookedAtMs: ANCHOR - 400 * DAY,
  });
  const withSame = cancellationTier(CHECK_IN, ANCHOR - 10 * DAY, tenantPenalty, null, {
    nights: 100, stayNights: 100, nightlyRate: 100, rentBasis: 10000, bookedAtMs: ANCHOR - 400 * DAY,
  });
  assert.deepStrictEqual(withOut, withSame,
    "omitting stayNights is identical to passing the stay's own length");
  assert.strictEqual(withOut.tier, "longterm_penalty");
  console.log("17) Cancellations, which never send stayNights, are unchanged");
}

// ---- 18. a nonsense stayNights falls back rather than mispricing ---------
{
  for (const bad of [0, -5, NaN, null, undefined, "sixty"]) {
    const t = cancellationTier(CHECK_IN, ANCHOR - 10 * DAY, tenantPenalty, null, {
      nights: 100, stayNights: bad, nightlyRate: 100, rentBasis: 10000,
      bookedAtMs: ANCHOR - 400 * DAY,
    });
    assert.strictEqual(t.tier, "longterm_penalty",
      "an unusable stayNights falls back to nights instead of dropping the band");
  }
  console.log("18) An unusable stayNights falls back to the pricing nights");
}

function round2(n) { return Math.round(n * 100) / 100; }

console.log("\nPASS " + String.fromCharCode(8212) +
  " stay length picks the band, the thresholds come from the policy sentence, and no rate is invented.");
