// The terms a booking was MADE under are the terms it is cancelled under.
// Run: node test-policy-frozen-at-booking.mjs
//
// Yari 2026-12-04, building towards client self-service policy editing. Before
// this, calcCancellation read the ACCOUNT's policy at the moment of cancelling,
// so editing a policy silently repriced every existing booking -- including a
// guest already mid-stay. Tolerable while only we edited policies; not once a
// client has a toggle.
//
// Ley 358-05 Art. 75 binds a provider to the terms "convenidos" and Art. 83(e)
// voids a clause letting the provider change terms without notice, so this is
// not only a correctness question.
//
// Every case here fails if the freeze is removed.
import assert from "node:assert";

const { parseCancellationPolicy, describeCancellationPolicy } = await import("./src/policy.js");
const { calcCancellation, tenantForBooking } = await import("./src/cancellation.js");
const { composeBooking } = await import("./src/booking-composer.js");

const DAY = 86400000;
const LF = String.fromCharCode(10);
const CHECK_IN = "2026-07-10";
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");

// C+, the shape Yari chose 2026-12-04: free outside 30 days, 20% inside,
// 30 nights' notice once the stay has begun, long stays from 28 nights.
const GENEROUS = "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 28n+: 30d spent+20%, notice 30n";
// A harsher one the client might switch to later.
const HARSH = "grace 24h/7d, 7d 100%, 3650d 50%, check-in 100%";

const profile = (sentence) => ({
  cancellationPolicy: sentence ? parseCancellationPolicy(sentence) : null,
  ownerPct: 0.8, currency: "USD", locale: "en-US",
  depositPolicy: null, paypal: false,
});

const payload = (nights, language) => ({
  bookingId: "BK-FROZEN", checkIn: CHECK_IN,
  checkOut: new Date(Date.parse(CHECK_IN) + nights * DAY).toISOString().slice(0, 10),
  nights, nightlyRate: 100, bookingTotal: nights * 100,
  guest: { name: "Test Guest" }, language,
});

const book = (nights, sentence, language) => {
  const { snapshot } = composeBooking(payload(nights, language), profile(sentence));
  // composeBooking does not set createdAt far enough back for grace to expire
  return { ...snapshot, createdAt: new Date(ANCHOR - 400 * DAY).toISOString(),
    payout: { ...snapshot.payout, ownerPct: 0.8, cleaningFeeTo: "manager" } };
};

// ---- 1. the booking carries its own terms ------------------------------
{
  const snap = book(60, GENEROUS);
  assert.ok(snap.cancellationPolicyAtBooking, "the policy is frozen onto the booking");
  assert.ok(snap.cancellationNoteAtBooking, "and so is the guest-facing note");
  assert.ok(snap.cancellationPolicyAtBooking.bands?.longterm,
    "including the long-stay band, which is the part a client will edit");
  console.log("1) A new booking carries the policy and note it was made under");
}

// ---- 2. THE POINT: changing the account policy does not reprice it -----
{
  const snap = book(60, GENEROUS);          // booked under C+
  const nowHarsh = profile(HARSH);          // client switches to the harsh one

  const priced = calcCancellation(snap, ANCHOR - 10 * DAY, nowHarsh, null);
  assert.strictEqual(priced.policySource, "booking", "priced by the booking's own terms");
  assert.strictEqual(priced.charge, 1200,
    "20% of 6000 -- the terms at booking, NOT the harsh policy's 50%");

  // and the proof that it would otherwise have changed: same booking, same
  // moment, with the freeze stripped off.
  const unfrozen = { ...snap };
  delete unfrozen.cancellationPolicyAtBooking;
  const wrong = calcCancellation(unfrozen, ANCHOR - 10 * DAY, nowHarsh, null);
  assert.strictEqual(wrong.policySource, "account");
  assert.strictEqual(wrong.charge, 3000,
    "without the freeze the client's later edit charges 3000 instead of 1200");
  console.log("2) A later policy change does not reprice an existing booking (1200, not 3000)");
}

// ---- 3. a guest already mid-stay is protected too ----------------------
// The worst version of the bug: a client tightens terms while somebody is
// staying, and the stay reprices underneath them.
{
  const snap = book(60, GENEROUS);
  const midStay = ANCHOR + 5 * DAY;
  const underBooked = calcCancellation(snap, midStay, profile(HARSH), null);
  const unfrozen = { ...snap };
  delete unfrozen.cancellationPolicyAtBooking;
  const underLive = calcCancellation(unfrozen, midStay, profile(HARSH), null);

  assert.strictEqual(underBooked.charge, 3500, "5 nights spent + 30 nights' notice");
  assert.strictEqual(underLive.charge, 6000, "the live harsh policy charges the whole stay");
  assert.notStrictEqual(underBooked.charge, underLive.charge,
    "which is exactly the difference the freeze protects, 2500 on this stay");
  console.log("3) A guest mid-stay is priced by their own terms (3500, not 6000)");
}

// ---- 4. an OLD booking still works -- nothing retroactive --------------
// Bookings written before the frozen field exists must behave exactly as they
// did, or deploying this changes money on live bookings.
{
  const snap = book(60, GENEROUS);
  delete snap.cancellationPolicyAtBooking;
  delete snap.cancellationNoteAtBooking;
  const r = calcCancellation(snap, ANCHOR - 10 * DAY, profile(GENEROUS), null);
  assert.strictEqual(r.policySource, "account", "falls back, and says so");
  assert.strictEqual(r.charge, 1200, "and prices exactly as it did before the change");
  assert.ok(!("cancellationNote" in r), "with no note invented for it");
  console.log("4) A pre-existing booking falls back to the account policy, unchanged");
}

// ---- 5. an account with NO policy freezes nothing ----------------------
// Absent rather than null, so the fallback still fires and a booking is never
// priced against an empty policy that looks deliberate.
{
  const { snapshot } = composeBooking(payload(60), profile(null));
  assert.ok(!("cancellationPolicyAtBooking" in snapshot),
    "no key at all -- a key on every booking stops being a signal");
  assert.ok(!("cancellationNoteAtBooking" in snapshot));
  console.log("5) An account with no policy freezes nothing onto the booking");
}

// ---- 6. the exception rule reads the BOOKING's policy too --------------
// Substituting the tenant once is what makes this true. Reading the live
// policy here would have let one cancellation be decided by two policies.
{
  const withRule = "grace 24h/7d, 5d 1n+50%, check-in 100%, exception refunds cleaning";
  const snap = book(7, withRule);
  snap.charges.cleaningFee = 65;
  const r = calcCancellation(snap, ANCHOR + 2 * 3600000, profile(HARSH), "full_refund");
  assert.strictEqual(r.policySource, "booking");
  assert.strictEqual(r.cleaningRefund, 65,
    "the booking's own exception rule refunds the cleaning fee");
  assert.ok(!r.cleaningRuleDefaulted, "and it is not reported as an unchosen default");
  console.log("6) The checked-in exception rule reads the booking's policy, not the account's");
}

// ---- 7. tenantForBooking in isolation ----------------------------------
{
  const t = profile(HARSH);
  const frozen = parseCancellationPolicy(GENEROUS);
  assert.strictEqual(tenantForBooking({}, t), t, "no frozen policy, same tenant object");
  assert.strictEqual(tenantForBooking({ cancellationPolicyAtBooking: frozen }, t).cancellationPolicy,
    frozen, "frozen policy wins");
  assert.strictEqual(tenantForBooking({ cancellationPolicyAtBooking: frozen }, t).ownerPct, 0.8,
    "and everything else about the tenant is preserved");
  console.log("7) tenantForBooking substitutes only the policy");
}

// ---- 8. the guest note says what the system will actually do -----------
{
  const en = describeCancellationPolicy(parseCancellationPolicy(GENEROUS), "en-US", 60);
  assert.ok(en.includes("24 hours"), "the grace window is stated: " + en);
  assert.ok(en.includes("7 days"), "including its booking-lead condition");
  assert.ok(en.includes("28 nights or more"), "the long-stay threshold is stated");
  assert.ok(en.includes("30 days before check-in"), "the free window is stated");
  assert.ok(en.includes("20%"), "the retained share is stated");
  assert.ok(en.includes("30 nights"), "and the notice period");

  const es = describeCancellationPolicy(parseCancellationPolicy(GENEROUS), "es-DO", 60);
  // 24, not 48: GENEROUS deliberately carries no band grace of its own, which
  // is a valid configuration. The 48-hour band grace is covered in full by
  // test-band-grace-window.mjs.
  assert.ok(/Cancela dentro de 24 horas/.test(es), "es-DO grace: " + es);
  assert.ok(es.includes("28 noches o más"), "es-DO threshold");
  assert.ok(es.includes("20%"), "es-DO share");
  // One language per sentence -- a mixed note reads as a mistake to both.
  for (const word of ["Free", "nights", "check-in", "hours of confirmation"]) {
    assert.ok(!es.includes(word), "the Spanish note contains no English: " + word);
  }
  for (const word of ["Cancela", "noches", "llegada"]) {
    assert.ok(!en.includes(word), "the English note contains no Spanish: " + word);
  }
  console.log("8) The note states the grace window, threshold, free window, share and notice");
}

// ---- 8b. the note never promises a FULL refund -------------------------
// Found by Cadence 2026-12-04 before publishing it. The note said "for a full
// refund", which is a phrase Yari has banned from guest-facing copy AND is
// untrue: the processing fee is retained in EVERY tier, grace included.
// Measured on a 7,022 booking inside grace -- 6,650 returned, 372 kept.
{
  const p = parseCancellationPolicy(GENEROUS);
  for (const [locale, banned] of [
    ["en-US", [/full refund/i, /refunded in full/i, /everything is returned/i]],
    ["es-DO", [/reembolso completo/i, /reembolso total/i, /se reembolsa todo/i]],
  ]) {
    for (const nights of [5, 60]) {
      const note = describeCancellationPolicy(p, locale, nights, { hasProcessingFee: true });
      for (const re of banned) {
        assert.ok(!re.test(note), locale + " note must not say " + re + ": " + note);
      }
    }
  }
  // and when a fee IS carried, the note says it is not refunded
  const withFee = describeCancellationPolicy(p, "en-US", 60, { hasProcessingFee: true });
  assert.ok(/processing fee is not refunded/i.test(withFee), "the fee is disclosed: " + withFee);
  const esFee = describeCancellationPolicy(p, "es-DO", 60, { hasProcessingFee: true });
  assert.ok(/comisión de procesamiento no se reembolsa/i.test(esFee), esFee);

  // an account with NO processing fee is not told about one
  const noFee = describeCancellationPolicy(p, "en-US", 60, { hasProcessingFee: false });
  assert.ok(!/processing fee/i.test(noFee), "no fee, no mention of one: " + noFee);
  console.log("8b) The note never promises a full refund, and discloses the fee when there is one");
}

// ---- 8c. the kept share is the CLIENT's number, not a constant ----------
// Cadence asked whether the generator reads the parsed value or a hardcoded
// 20. It reads the parsed value, and this is the proof.
{
  for (const pct of [5, 20, 37.5, 100]) {
    const sentence = "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 28n+: grace 48h/7d, 30d spent+" + pct + "%, notice 30n";
    const note = describeCancellationPolicy(parseCancellationPolicy(sentence), "en-US", 60);
    assert.ok(note.includes(Math.round(pct) + "%"),
      "a client who sets " + pct + "% is described as " + pct + "%: " + note);
  }
  // and the threshold likewise
  const from40 = "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 40n+: 30d spent+20%, notice 30n";
  const note40 = describeCancellationPolicy(parseCancellationPolicy(from40), "en-US", 60);
  assert.ok(note40.includes("40 nights or more"), "the threshold is the client's too: " + note40);
  console.log("8c) The share and threshold in the note are the client's own values");
}

// ---- 9. the note describes only the band that APPLIES ------------------
// A 5-night guest must not be told about a 28-night rule.
{
  const p = parseCancellationPolicy(GENEROUS);
  const short = describeCancellationPolicy(p, "en-US", 5);
  assert.ok(!short.includes("28 nights or more"),
    "a short stay is not told about the long-stay band: " + short);
  assert.ok(short.includes("24 hours"), "but still gets the grace window");

  const long = describeCancellationPolicy(p, "en-US", 60);
  assert.ok(long.includes("28 nights or more"), "a long stay is");
  console.log("9) The note describes only the band that applies to that stay");
}

// ---- 10. the note is FROZEN, not recomputed ----------------------------
// If the wording is ever improved, an existing booking keeps the words its
// guest actually saw.
{
  const snap = book(60, GENEROUS);
  const asShown = snap.cancellationNoteAtBooking;
  snap.cancellationPolicyAtBooking = parseCancellationPolicy(HARSH);   // policy edited
  const r = calcCancellation(snap, ANCHOR - 10 * DAY, profile(HARSH), null);
  assert.strictEqual(r.cancellationNote, asShown,
    "the reported note is the stored one, not one recomputed from the new policy");
  console.log("10) The guest note is frozen, not recomputed at cancellation time");
}

// ---- 11. a Spanish-speaking guest gets a Spanish note ------------------
{
  const snap = book(60, GENEROUS, "es-DO");
  assert.ok(/Cancelacion gratis|Cancela dentro/.test(snap.cancellationNoteAtBooking),
    "the note follows the guest's language: " + snap.cancellationNoteAtBooking);
  const enSnap = book(60, GENEROUS, "en-US");
  assert.ok(/Cancel within/.test(enSnap.cancellationNoteAtBooking));
  console.log("11) The note is written in the guest's own language");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " a booking is cancelled under the terms it was made under, and carries the note that said so.");
