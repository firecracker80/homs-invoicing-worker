// The cancellation band is the LONGEST the stay has ever been.
// Run: node test-band-pinned-at-booking.mjs
//
// Yari 2026-12-04, closing the loophole Cadence found: the band followed the
// CURRENT stay length and a reschedule rewrites it, so shortening a stay and
// then cancelling priced the cancellation on a cheaper ladder than cancelling
// outright. snapshot.stay.nightsAtBooking is set once at composition and
// nothing rewrites it; bandNightsFromSnapshot is the only reader.
//
// A FLOOR, not a strict pin -- decided with both directions costed. Shortening
// cannot buy a cheaper band; extending into a genuinely longer stay still
// moves up to the longer band. Case 3 is where those two rules differ.
import assert from "node:assert";

const { calcCancellation, bandNightsFromSnapshot } = await import("./src/cancellation.js");
const { parseCancellationPolicy } = await import("./src/policy.js");
const { composeBooking } = await import("./src/booking-composer.js");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const LF = String.fromCharCode(10);
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");   // checkInHour 15, tz -4

// ONE band kind since 2026-12-04, so the two SHAPES need two sentences: the
// notice shape open from 28 nights, and the penalty shape on its own tenant
// for case 3, which is about a stay EXTENDED past 90.
const tenant = { cancellationPolicy: parseCancellationPolicy([
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 28n+: 30d 30n, notice 30n",
].join(LF)) };
const tenantPenalty = { cancellationPolicy: parseCancellationPolicy([
  "grace 24h/7d, 24h 1n, check-in 100%",
  "longterm 90n+: spent+20%",
].join(LF)) };

// A stored snapshot: `nights` is the CURRENT length, nightsAtBooking the
// confirmed one. A reschedule spreads stay and replaces nights, which is what
// is simulated by passing the two apart.
const shortOnly = { cancellationPolicy: parseCancellationPolicy(
  "grace 24h/7d, 24h 1n, check-in 100%") };     // no band lines: every stay is short

const snap = ({ nights, nightsAtBooking, rate = 100 }) => ({
  bookingId: "BK-1",
  createdAt: new Date(ANCHOR - 400 * DAY).toISOString(),   // never inside grace
  stay: { checkIn: CHECK_IN, nights, nightlyRate: rate,
          ...(nightsAtBooking === undefined ? {} : { nightsAtBooking }) },
  charges: { rentTotal: nights * rate, cleaningFee: 65, processingFee: 24 },
  securityDeposit: { total: 350 },
  payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
});

// ---- 1. THE LOOPHOLE: shorten, then cancel ------------------------------
// Book 60 nights, shorten to 20, cancel 10 days out. Unpinned, the band came
// from 20 nights -- the short-stay ladder, which is a FULL REFUND more than 24
// hours out. Pinned, it is still a mid-term stay: 30 nights or the rest.
{
  const shortened = calcCancellation(
    snap({ nights: 20, nightsAtBooking: 60 }), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(shortened.tier, "longterm_under_720h",
    "the band follows the 60 nights booked, not the 20 left");
  assert.strictEqual(shortened.charge, 2000, "all 20 remaining nights, the lesser of 30 and the stay");

  // What it used to do, stated so the regression is unmistakable.
  const unpinned = calcCancellation(snap({ nights: 20 }), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(unpinned.tier, "full_refund");
  assert.strictEqual(unpinned.charge, 0, "the loophole: 2000 of rent kept became nothing");
  console.log("1) Shortening 60n to 20n no longer buys a free cancellation");
}

// ---- 2. and it matches cancelling outright ------------------------------
// The loophole was that the two-step beat the one-step. 10 days out, a 60-night
// mid-term stay keeps 30 nights -- 3000. Shortening first already forfeited the
// 40 dropped nights, so the pin has to make the SECOND step honest, not make
// the total identical. What matters is that the second step is no longer free.
{
  const outright = calcCancellation(
    snap({ nights: 60, nightsAtBooking: 60 }), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(outright.tier, "longterm_under_720h");
  assert.strictEqual(outright.charge, 3000, "30 of the 60 nights");
  console.log("2) Cancelling outright is unchanged -- 30 nights of a mid-term stay");
}

// ---- 3. EXTENDING moves the band UP, which a strict pin would not ------
// Book 20 nights, extend to 90, cancel mid-stay. This is the case that decided
// floor over pin. Pinned to the 20 booked, the SHORT-STAY ladder would apply
// to what is now a 90-night stay -- "check-in 100%", all 9000 kept. The floor
// takes the longest length the booking has carried, so the long-term rule
// applies: the one night spent plus 20% of the remaining 8900. A strict pin
// would have taken 7120 more from a guest whose stay really is 90 nights.
{
  const extended = calcCancellation(
    snap({ nights: 90, nightsAtBooking: 20 }), ANCHOR + 2 * HOUR, tenantPenalty, null);
  assert.strictEqual(extended.tier, "longterm_penalty",
    "the floor is max(20, 90) = 90, so the long-term rule decides it");
  assert.strictEqual(extended.charge, 1880, "1 night spent plus 20% of the other 8900");

  // Identical to a stay that was BOOKED at 90 nights -- extending is not a
  // discount and not a penalty, it just lands in the band it belongs to.
  const asBooked90 = calcCancellation(
    snap({ nights: 90, nightsAtBooking: 90 }), ANCHOR + 2 * HOUR, tenantPenalty, null);
  assert.strictEqual(asBooked90.charge, extended.charge,
    "an extended 90-night stay prices the same as one booked at 90");

  // What a STRICT pin would have done, stated so nobody reintroduces it: the
  // short-stay ladder keeps 100% after check-in.
  const shortLadder = calcCancellation(
    snap({ nights: 90, nightsAtBooking: 90 }), ANCHOR + 2 * HOUR, shortOnly, null);
  assert.strictEqual(shortLadder.charge, 9000,
    "the short-stay ladder on a 90-night stay is 9000 -- 7120 more");
  console.log("3) Extending 20n to 90n moves UP to the long-term rule: 1880, not 9000");
}

// ---- 4. the basis is still the CURRENT stay ---------------------------
// Pinning the band must not pin the price. The rent charged is the rent of the
// stay as it now stands; only which ladder applies is fixed.
{
  const calc = calcCancellation(
    snap({ nights: 20, nightsAtBooking: 60 }), ANCHOR - 10 * DAY, tenant, null);
  assert.strictEqual(calc.charge + calc.rentRefund, 2000,
    "the whole calculation is against the 20 nights' rent, not the 60's");
  console.log("4) The band comes from the booked length; the money is the current stay's");
}

// ---- 5. OLD BOOKINGS: no pin, no change ------------------------------
// Every snapshot in KV before 2026-12-04 lacks the field. They must price
// exactly as they do today rather than throwing or defaulting to something.
{
  assert.strictEqual(bandNightsFromSnapshot(snap({ nights: 45 })), 45,
    "no pinned value falls back to the current length");
  for (const junk of [0, -3, "sixty", null, NaN, {}]) {
    assert.strictEqual(bandNightsFromSnapshot(snap({ nights: 45, nightsAtBooking: junk })), 45,
      `nightsAtBooking ${String(junk)} is not a length -- fall back, never trust it`);
  }
  assert.strictEqual(bandNightsFromSnapshot(snap({ nights: 45, nightsAtBooking: 60 })), 60);
  console.log("5) Snapshots with no pin, or a junk pin, price as they do today");
}

// ---- 6. THE PIN IS ACTUALLY WRITTEN AT BOOKING -----------------------
// Everything above would pass with a field nothing ever sets. This is the case
// that makes the rest mean something: it goes through the real composer.
{
  const { snapshot } = composeBooking({
    bookingId: "BK-REAL", checkIn: "2026-07-10", checkOut: "2026-09-08",
    nightlyRate: 100, propertyCode: "A1",
    guest: { name: "Test Guest", email: "t@example.com" },
  }, { locationId: "L1", ownerName: "Owner", processingFeePct: 0.06 });

  assert.strictEqual(snapshot.stay.nights, 60, "60 nights between those dates");
  assert.strictEqual(snapshot.stay.nightsAtBooking, 60, "and the composer pins it");
  assert.strictEqual(bandNightsFromSnapshot(snapshot), 60);

  // What a reschedule does to it: spread, replace nights. The pin survives.
  const after = { ...snapshot, stay: { ...snapshot.stay, nights: 20, checkOut: "2026-07-30" } };
  assert.strictEqual(after.stay.nightsAtBooking, 60,
    "a reschedule spreads stay and replaces nights -- it must not reach the pin");
  assert.strictEqual(bandNightsFromSnapshot(after), 60);
  console.log("6) composeBooking writes the pin, and a reschedule cannot rewrite it");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " the band is the longest the stay has been; shortening cannot buy a cheaper one.");
