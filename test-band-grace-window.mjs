// A band may carry its own grace window, and a long stay gets the longer one.
// Run: node test-band-grace-window.mjs
//
// Yari 2026-12-04: "you can use a 48hrs grace period for 28+days, 24 hrs is
// kinda tight". A month-long booking is a bigger commitment than a weekend and
// deserves longer to undo.
//
// This file exists because src/cancellation.js ALREADY CLAIMED bands could do
// this -- "A band may still override it with its own grace line" -- while
// parseBandLine had no grace clause at all, so "grace 48h/7d" inside a band
// line landed in `unparsed` and the band silently kept the sentence's 24h.
// The comment was aspirational and nothing tested it. Case 1 is the guard.
import assert from "node:assert";

const { parseCancellationPolicy, describeCancellationPolicy } = await import("./src/policy.js");
const { calcCancellation } = await import("./src/cancellation.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const LF = String.fromCharCode(10);
const CHECK_IN = Date.parse("2026-07-10T19:00:00.000Z");

// The shape Yari chose (C+), with the 48h band grace.
const SENTENCE =
  "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 28n+: grace 48h/7d, 30d spent+20%, notice 30n";

// Booked 20 days before check-in, so the stay is INSIDE the band's 30-day
// window: once grace expires there is a real charge, which is what makes the
// grace boundary visible as money rather than as a tier name.
const BOOKED = CHECK_IN - 20 * DAY;
const snap = (nights) => ({
  bookingId: "BK-G", createdAt: new Date(BOOKED).toISOString(),
  stay: { checkIn: "2026-07-10", nights, nightlyRate: 100, nightsAtBooking: nights },
  charges: { rentTotal: nights * 100, cleaningFee: 65, processingFee: 24 },
  securityDeposit: { total: 350 }, payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
});

// ---- 1. the clause parses at all -- the bug this file was written for --
{
  const p = parseCancellationPolicy(SENTENCE);
  assert.deepStrictEqual(p.unparsed, [],
    "a grace clause inside a band line must PARSE, not land in unparsed");
  assert.strictEqual(p.bands.longterm.grace.withinHoursOfBooking, 48);
  assert.strictEqual(p.bands.longterm.grace.minHoursBeforeCheckIn, 168, "7 days, in hours");
  assert.strictEqual(p.grace.withinHoursOfBooking, 24, "and the sentence's own grace is untouched");
  console.log("1) A band's grace clause parses, and does not disturb the sentence's");
}

// ---- 2. THE MONEY: 28+ nights gets 48 hours ---------------------------
{
  const t = { cancellationPolicy: parseCancellationPolicy(SENTENCE) };
  const long = snap(60);   // $6000
  for (const h of [1, 24, 36, 47.9]) {
    const r = calcCancellation(long, BOOKED + h * HOUR, t, null);
    assert.strictEqual(r.tier, "grace_period", h + "h after booking is inside the 48h grace");
    assert.strictEqual(r.charge, 0, h + "h after booking is a full refund");
  }
  const after = calcCancellation(long, BOOKED + 49 * HOUR, t, null);
  assert.strictEqual(after.tier, "longterm_under_720h", "49h is outside it");
  assert.strictEqual(after.charge, 1200, "and the 20% rule applies: 1200 of 6000");
  console.log("2) A 60-night stay is free to cancel for 48 hours, then 1200");
}

// ---- 3. a SHORT stay still gets 24 hours, not 48 ----------------------
// The band grace must not leak onto stays the band does not cover.
{
  const t = { cancellationPolicy: parseCancellationPolicy(SENTENCE) };
  const short = snap(5);   // $500
  const inside = calcCancellation(short, BOOKED + 12 * HOUR, t, null);
  assert.strictEqual(inside.tier, "grace_period", "12h is inside the short stay's 24h");

  const outside = calcCancellation(short, BOOKED + 30 * HOUR, t, null);
  assert.notStrictEqual(outside.tier, "grace_period",
    "30h is PAST a short stay's grace -- the band's 48h must not leak onto it");
  console.log("3) A 5-night stay still gets 24 hours, not the band's 48");
}

// ---- 4. the exact boundary, both ways ---------------------------------
{
  const t = { cancellationPolicy: parseCancellationPolicy(SENTENCE) };
  const at = (nights, h) => calcCancellation(snap(nights), BOOKED + h * HOUR, t, null).tier;
  assert.strictEqual(at(60, 48), "grace_period", "48h exactly is still inside (<=)");
  assert.notStrictEqual(at(60, 48.1), "grace_period", "just past 48h is not");
  assert.strictEqual(at(5, 24), "grace_period", "24h exactly is still inside for a short stay");
  assert.notStrictEqual(at(5, 24.1), "grace_period", "just past 24h is not");
  assert.strictEqual(at(28, 47), "grace_period", "28 nights is the first night of the band");
  assert.notStrictEqual(at(27, 47), "grace_period", "27 is not, so it keeps the 24h window");
  console.log("4) The boundary holds at 48h/24h and at the 28-night threshold");
}

// ---- 5. a band with NO grace of its own inherits the sentence's -------
// This is what every band did before today, and it must not change.
{
  const noBandGrace = "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 28n+: 30d spent+20%, notice 30n";
  const p = parseCancellationPolicy(noBandGrace);
  assert.strictEqual(p.bands.longterm.grace, null, "the band states none");
  const t = { cancellationPolicy: p };
  assert.strictEqual(calcCancellation(snap(60), BOOKED + 12 * HOUR, t, null).tier, "grace_period",
    "and inherits the sentence's 24h");
  assert.notStrictEqual(calcCancellation(snap(60), BOOKED + 30 * HOUR, t, null).tier, "grace_period",
    "which expires at 24h, not 48");
  console.log("5) A band without its own grace still inherits the sentence's");
}

// ---- 6. the 7-day lead condition still applies to the band's grace ----
// 48 hours to change your mind, but only if you booked far enough ahead.
{
  const t = { cancellationPolicy: parseCancellationPolicy(SENTENCE) };
  const LATE = CHECK_IN - 3 * DAY;              // booked 3 days out
  const late = { ...snap(60), createdAt: new Date(LATE).toISOString() };
  const r = calcCancellation(late, LATE + 12 * HOUR, t, null);
  assert.notStrictEqual(r.tier, "grace_period",
    "booked inside 7 days of check-in, so no grace at all -- 48h does not override that");
  console.log("6) The 7-day booking-lead condition still gates the band's 48 hours");
}

// ---- 7. the guest note states the window that stay actually gets -------
{
  const p = parseCancellationPolicy(SENTENCE);
  const long = describeCancellationPolicy(p, "en-US", 60);
  const short = describeCancellationPolicy(p, "en-US", 5);
  assert.ok(long.includes("48 hours"), "a long stay is told 48: " + long);
  assert.ok(!long.includes("24 hours"), "and NOT told 24 as well");
  assert.ok(short.includes("24 hours"), "a short stay is told 24: " + short);
  assert.ok(!short.includes("48 hours"), "and not 48");

  const es = describeCancellationPolicy(p, "es-DO", 60);
  assert.ok(es.includes("48 horas"), "es-DO states it too: " + es);
  console.log("7) The note states 48 hours to a long stay and 24 to a short one");
}

// ---- 8. a malformed band grace is VISIBLE, not silent -----------------
// The failure mode this whole file came from: a clause nobody could see.
{
  const bad = parseCancellationPolicy(
    "grace 24h/7d, 5d 1n+50% | longterm 28n+: grace 48h, 30d spent+20%");
  const leaked = JSON.stringify(bad.bands?.longterm ?? {});
  assert.ok(bad.unparsed.length > 0 || (bad.bands?.longterm?.unparsed?.length ?? 0) > 0,
    "a half-written grace clause has to surface somewhere a human looks: " + leaked);
  assert.notStrictEqual(bad.bands?.longterm?.grace?.withinHoursOfBooking, 48,
    "and must not be honoured as a 48h window on half a clause");
  console.log("8) A malformed band grace surfaces instead of applying");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " 28+ night stays get 48 hours to change their mind; short stays keep 24.");
