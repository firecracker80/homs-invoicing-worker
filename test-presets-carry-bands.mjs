// Every named policy preset carries the long-stay bands.
// Run: node test-presets-carry-bands.mjs
//
// Yari 2026-12-04. Until now no preset had a band line, so an account
// provisioned from one priced a 200-night stay exactly like a 3-night one and
// none of the band work was reachable by any account. DEMO-HOMS stores the
// bare name "moderate" in wcancellation_policy (read 2026-12-04), so the
// expansion in parseCancellationPolicy is what every preset account gets.
//
// This file exists because changing the preset sentences broke NO existing
// test. Nothing covered a long stay on a preset account, which is precisely
// the behaviour the change was for.
import assert from "node:assert";

const { parseCancellationPolicy, bandFor, AIRBNB_POLICIES } = await import("./src/policy.js");
const { calcCancellation } = await import("./src/cancellation.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const LF = String.fromCharCode(10);
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");
const NAMES = ["flexible", "moderate", "limited", "firm", "strict"];

// ---- 1. all five, both bands, nothing unreadable ------------------------
{
  for (const name of NAMES) {
    const p = parseCancellationPolicy(name);
    assert.deepStrictEqual(p.unparsed, [], `${name}: nothing in the sentence is unreadable`);
    assert.strictEqual(bandFor(p, 45)?.kind, "midterm", `${name}: 45 nights is mid-term`);
    assert.strictEqual(bandFor(p, 120)?.kind, "longterm", `${name}: 120 nights is long term`);
    assert.strictEqual(bandFor(p, 10), null, `${name}: 10 nights is still a short stay`);
    assert.strictEqual(bandFor(p, 28)?.kind, "midterm", `${name}: 28 is the first mid-term night`);
    assert.strictEqual(bandFor(p, 89)?.kind, "midterm", `${name}: 89 is the last`);
    assert.strictEqual(bandFor(p, 90)?.kind, "longterm", `${name}: 90 is the first long-term night`);
  }
  console.log("1) All five presets carry both bands, with the approved thresholds");
}

// ---- 2. THE TRAP that this change hit: a band read as a short-stay tier --
// The name is resolved AFTER the band lines are taken out, so the first pass
// only ever sees the word "moderate". Extracting bands from the expansion was
// missed at first, and the short-stay parser -- which splits on commas -- read
// "midterm 28-89n: 30d 30n" as a tier keeping 89 NIGHTS inside 30 days. It
// parsed, it raised nothing, and it would have refunded wrongly on every stay.
{
  for (const name of NAMES) {
    const p = parseCancellationPolicy(name);
    for (const t of p.tiers) {
      assert.ok((t.nights ?? 0) < 28,
        `${name}: a tier keeping ${t.nights} nights is a band line that leaked into the short-stay ladder`);
      // Deliberately NOT asserting anything about underHours: "firm" has a
      // real 30-day short-stay tier, which is also 720 hours, so that check
      // flagged a correct preset. The nights count is the leak's signature --
      // no short-stay tier keeps 28 nights or more. Case 6 is the exact guard.
    }
  }
  console.log("2) No band line leaks into the short-stay tiers");
}

// ---- 3. a single-line sentence works, because GHL cannot store a newline --
// The policy is stored in the GHL custom value wcancellation_policy, which is
// a single-line field. A band that needs a newline could never be configured.
{
  const piped = parseCancellationPolicy(
    "grace 24h/7d, 24h 1n, check-in 100% | midterm 28-89n: 30d 30n, notice 30n | longterm 90n+: spent+20%");
  const newlined = parseCancellationPolicy([
    "grace 24h/7d, 24h 1n, check-in 100%",
    "midterm 28-89n: 30d 30n, notice 30n",
    "longterm 90n+: spent+20%",
  ].join(LF));
  assert.deepStrictEqual(piped, newlined, "a pipe and a newline have to mean the same thing");
  assert.ok(!AIRBNB_POLICIES.moderate.includes(LF),
    "and no preset may contain a newline, or it cannot be written to a custom value");
  console.log("3) Pipe-separated and newline-separated sentences parse identically");
}

// ---- 4. a client's own band line beats the preset's --------------------
{
  const own = parseCancellationPolicy("Moderate | midterm 28-89n: 15d 10n");
  assert.strictEqual(own.bands.midterm.tiers[0].nights, 10, "the client's mid-term rule is used");
  assert.strictEqual(own.bands.midterm.tiers[0].underHours, 360, "15 days, not the preset's 30");
  assert.strictEqual(own.bands.longterm.penalty.remainderPct, 0.2,
    "and the preset's long-term rule is still there -- overriding one band is not dropping the other");
  console.log("4) A client's own band line wins; the preset's other band is kept");
}

// ---- 5. THE MONEY: a 45-night stay on a preset account ----------------
// The point of the change. Cancelled 10 days out: mid-term keeps min(30, stay)
// nights. Before the change this was the short-stay ladder -- under "moderate",
// 10 days out is outside every tier, so a FULL REFUND.
{
  const snap = (nights) => ({
    bookingId: "BK-1",
    createdAt: new Date(ANCHOR - 400 * DAY).toISOString(),
    stay: { checkIn: CHECK_IN, nights, nightlyRate: 100, nightsAtBooking: nights },
    charges: { rentTotal: nights * 100, cleaningFee: 65, processingFee: 24 },
    securityDeposit: { total: 350 },
    payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
  });
  const tenant = { cancellationPolicy: parseCancellationPolicy("moderate") };

  const mid = calcCancellation(snap(45), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(mid.tier, "midterm_under_720h");
  assert.strictEqual(mid.charge, 3000, "30 nights of the 45 kept, 10 days out");

  // What it did before: no bands, so "moderate" alone, 10 days out, full refund.
  const before = { cancellationPolicy: parseCancellationPolicy(
    "grace 24h/7d, 5d 1n+50%, check-in 100%") };
  const old = calcCancellation(snap(45), ANCHOR - 10 * DAY, before, null);
  assert.strictEqual(old.tier, "full_refund");
  assert.strictEqual(old.charge, 0, "the behaviour this change replaces: a 45-night stay cost nothing");
  console.log("5) A 45-night stay on a preset account now keeps 3000, not 0");
}

// ---- 6. and SHORT stays are untouched --------------------------------
// The whole short-stay ladder has to price exactly as it did. Every preset,
// every tier boundary, compared against the sentence WITHOUT the bands.
{
  for (const name of NAMES) {
    const withBands = parseCancellationPolicy(name);
    const bandless = parseCancellationPolicy(
      AIRBNB_POLICIES[name].split("|")[0].trim());
    assert.deepStrictEqual(withBands.tiers, bandless.tiers, `${name}: short-stay tiers unchanged`);
    assert.strictEqual(withBands.checkedInChargePct, bandless.checkedInChargePct,
      `${name}: the checked-in charge is unchanged`);
    assert.deepStrictEqual(withBands.grace, bandless.grace, `${name}: grace unchanged`);
  }
  console.log("6) Adding the bands changed nothing about short stays");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " every preset carries the long-stay bands, and short stays price as they always did.");
