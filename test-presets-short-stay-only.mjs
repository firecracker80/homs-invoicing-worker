// Every policy preset prices SHORT stays only, and carries no stay-length band.
// Run: node test-presets-short-stay-only.mjs
//
// Replaces test-presets-carry-bands.mjs, whose premise was the opposite.
// Yari decided 2026-12-04, after Scout researched Dominican law: the only
// duration line in it is Ley 85-25 Art. 2(4), a 90-day tourist carve-out from
// the rent law. It is not a rental taxonomy -- DR law names no mid-term
// category and says nothing about 91-364 nights. The 28-89 and 90+ thresholds
// that shipped earlier the same day were US convention from the policy-change
// plan, approved on screen but never checked against DR law. Anything past 90
// nights is now the client's decision, on their own sentence.
//
// The band MECHANIC is deliberately still here and still tested (case 4). What
// was removed is the DEFAULT, not the capability.
import assert from "node:assert";

const { parseCancellationPolicy, bandFor, AIRBNB_POLICIES } = await import("./src/policy.js");
const { calcCancellation } = await import("./src/cancellation.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const LF = String.fromCharCode(10);
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");
const NAMES = ["flexible", "moderate", "limited", "firm", "strict"];

const snap = (nights) => ({
  bookingId: "BK-1",
  createdAt: new Date(ANCHOR - 400 * DAY).toISOString(),
  stay: { checkIn: CHECK_IN, nights, nightlyRate: 100, nightsAtBooking: nights },
  charges: { rentTotal: nights * 100, cleaningFee: 65, processingFee: 24 },
  securityDeposit: { total: 350 },
  payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
});

// ---- 1. no preset carries a band, at any stay length -------------------
{
  for (const name of NAMES) {
    const p = parseCancellationPolicy(name);
    assert.deepStrictEqual(p.unparsed, [], name + ": nothing in the sentence is unreadable");
    assert.ok(!p.bands || Object.keys(p.bands).length === 0,
      name + ": carries no bands");
    for (const n of [10, 27, 28, 45, 89, 90, 120, 365, 400]) {
      assert.strictEqual(bandFor(p, n), null,
        name + ": " + n + " nights selects no band, so the short ladder prices it");
    }
    assert.ok(!AIRBNB_POLICIES[name].includes("|"),
      name + ": the sentence has no band segment at all");
  }
  console.log("1) No preset carries a band at any stay length");
}

// ---- 2. the old trap: a band line read as a short-stay tier ------------
// Kept from the replaced file. When presets DID carry bands, the name was
// resolved after band extraction, so the comma-splitting short-stay parser
// read "midterm 28-89n: 30d 30n" as a tier keeping 89 NIGHTS inside 30 days.
// It parsed silently and would have refunded wrongly on every stay. If a band
// is ever put back into a preset, this is the guard that catches that bug.
{
  for (const name of NAMES) {
    for (const t of parseCancellationPolicy(name).tiers) {
      assert.ok((t.nights ?? 0) < 28,
        name + ": a tier keeping " + t.nights + " nights is a band line leaking into the ladder");
    }
  }
  console.log("2) No band line leaks into the short-stay tiers");
}

// ---- 3. a single-line sentence works, because GHL cannot store a newline
// Unchanged in substance: wcancellation_policy is a single-line field, so a
// band a client configures must be expressible with a pipe. Uses an explicit
// sentence, not a preset, precisely because no preset carries bands now.
{
  const piped = parseCancellationPolicy(
    "grace 24h/7d, 24h 1n, check-in 100% | midterm 28-89n: 30d 30n, notice 30n | longterm 90n+: spent+20%");
  const newlined = parseCancellationPolicy([
    "grace 24h/7d, 24h 1n, check-in 100%",
    "midterm 28-89n: 30d 30n, notice 30n",
    "longterm 90n+: spent+20%",
  ].join(LF));
  assert.deepStrictEqual(piped, newlined, "a pipe and a newline have to mean the same thing");
  for (const name of NAMES) {
    assert.ok(!AIRBNB_POLICIES[name].includes(LF),
      name + ": no preset may contain a newline, or it cannot be written to a custom value");
  }
  console.log("3) Pipe-separated and newline-separated sentences parse identically");
}

// ---- 4. THE CAPABILITY: a client's own band still works ----------------
// "Past 90 nights is the client's decision" is only true if they can express
// one. A preset name plus their own band line has to parse AND price.
{
  const own = parseCancellationPolicy("Moderate | longterm 90n+: spent+20%");
  assert.deepStrictEqual(own.unparsed, [], "the combined sentence is fully readable");
  assert.ok(own.bands.longterm, "the client's long-stay band is there");
  assert.strictEqual(own.bands.longterm.penalty.remainderPct, 0.2);
  assert.strictEqual(bandFor(own, 120)?.kind, "longterm", "and it selects at 120 nights");
  assert.strictEqual(bandFor(own, 10), null, "while short stays still use the ladder");

  // and it reaches the money
  const tenant = { cancellationPolicy: own };
  const r = calcCancellation(snap(400), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(r.tier, "longterm_penalty");
  assert.strictEqual(r.charge, 8000, "20% of a 40000 booking, by the client's own rule");
  console.log("4) A client's own band line parses, selects and prices");
}

// ---- 5. THE ACCIDENT, measured: what no band actually does -------------
// Removing the defaults does NOT leave a long stay unpriced. It drops it onto
// a ladder built for a week-long booking, and the answer is wrong in opposite
// directions depending on the preset. Pinned so any preset edit moves a number
// here visibly, and so nobody has to re-derive this to discuss it.
//
// 400 nights, 40000 of rent, cancelled 10 days before check-in:
{
  const EXPECTED = {
    flexible: 0,      // the ladder has no tier that far out at all
    moderate: 0,
    limited: 20000,   // 50% -- HARSHER than the 8000 the band charged
    firm: 20000,
    strict: 20000,    // and strict holds 50% out to 10 years (Art. 83 shape)
  };
  for (const name of NAMES) {
    const tenant = { cancellationPolicy: parseCancellationPolicy(name) };
    const r = calcCancellation(snap(400), ANCHOR - 10 * DAY, tenant, null);
    assert.strictEqual(r.charge, EXPECTED[name],
      name + ": a 400-night booking cancelled 10 days out keeps " + EXPECTED[name]);
  }

  // strict is the one that does it at ANY distance, which is the exposure.
  const strict = { cancellationPolicy: parseCancellationPolicy("strict") };
  for (const days of [10, 60, 200, 1000]) {
    const r = calcCancellation(snap(400), ANCHOR - days * DAY, strict, null);
    assert.strictEqual(r.charge, 20000,
      "strict keeps 50% of a 40000 booking cancelled " + days + " days out");
  }

  // while flexible refunds the same booking in full at any distance.
  const flex = { cancellationPolicy: parseCancellationPolicy("flexible") };
  for (const days of [10, 60, 200]) {
    const r = calcCancellation(snap(400), ANCHOR - days * DAY, flex, null);
    assert.strictEqual(r.charge, 0, "flexible refunds it all, " + days + " days out");
  }
  console.log("5) Measured: no band means the SHORT ladder prices long stays, 0 or 20000");
}

// ---- 6. and short stays price exactly as they always did ---------------
// The replaced file compared each preset against itself-without-bands, which
// is now the same string and would assert nothing. So the ladder is pinned to
// measured values instead: a 5-night stay, 500 of rent, every preset.
{
  const LADDER = {
    flexible: { "20d": 0, "10d": 0, "3d": 0,   "12h": 100, "after": 500 },
    moderate: { "20d": 0, "10d": 0, "3d": 300, "12h": 300, "after": 500 },
    limited:  { "20d": 0, "10d": 250, "3d": 500, "12h": 500, "after": 500 },
    firm:     { "20d": 250, "10d": 250, "3d": 500, "12h": 500, "after": 500 },
    strict:   { "20d": 250, "10d": 250, "3d": 500, "12h": 500, "after": 500 },
  };
  const AT = {
    "20d": ANCHOR - 20 * DAY, "10d": ANCHOR - 10 * DAY, "3d": ANCHOR - 3 * DAY,
    "12h": ANCHOR - 12 * HOUR, "after": ANCHOR + 2 * HOUR,
  };
  for (const name of NAMES) {
    const tenant = { cancellationPolicy: parseCancellationPolicy(name) };
    for (const [when, expected] of Object.entries(LADDER[name])) {
      const r = calcCancellation(snap(5), AT[when], tenant, null);
      assert.strictEqual(r.charge, expected,
        name + " at " + when + ": a 5-night stay keeps " + expected);
    }
    const p = parseCancellationPolicy(name);
    assert.strictEqual(p.checkedInChargePct, 1, name + ": check-in still charges in full");
    assert.deepStrictEqual(p.grace, { withinHoursOfBooking: 24, minHoursBeforeCheckIn: 168 },
      name + ": grace is unchanged");
  }
  console.log("6) Short stays price exactly as before, on every preset");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " presets price short stays only; the band mechanic stays reachable for a client who configures one.");
