// booking-composer.js (v2) — GHL payload + tenant profile → snapshot + PayPal purchase units.
// Deposit is passThrough — never in commission basis, never in payout split.
// The cleaning fee is not charged here any more (2026-09-16): GHL's native
// Additional Fees collect it for every tenant. charges.cleaningFee stays in
// the snapshot at 0 (or the amount GHL's own invoice line shows, recorded by
// the enrich path) so older bookings and the ledger keep one shape.
// The deposit follows the tenant's policy -- see policy.js.
import { calcSecurityDeposit, round2 } from "./deposit-engine.js";
import { depositConfigFor, processingFeePctFor, describeCancellationPolicy } from "./policy.js";

function nightsBetween(checkIn, checkOut) {
  return Math.round((new Date(checkOut) - new Date(checkIn)) / 86400000);
}

function composeBooking(payload, tenantProfile) {
  const nights = payload.nights ?? nightsBetween(payload.checkIn, payload.checkOut);
  const nightlyRate = payload.nightlyRate ?? round2(payload.bookingTotal / nights);
  const rentTotal = round2(nights * nightlyRate);
  const cleaningFee = 0;
  const deposit = calcSecurityDeposit(nights, nightlyRate, depositConfigFor(tenantProfile), cleaningFee);

  // Processing fee: guest-paid, applied to rent + deposit. Zero unless the
  // account takes PayPal -- see processingFeePctFor in policy.js.
  // Collected inside the RENT purchase unit so the DEP unit stays pure —
  // deposit refunds return 100% of the deposit; the fee is never refunded.
  const feePct = processingFeePctFor(tenantProfile);
  const processingFee = round2(feePct * (rentTotal + cleaningFee + deposit.totalDeposit));

  // Commission basis: rent only (gross — guest covers processing)
  const basis = rentTotal;
  const ownerAmt = round2(basis * tenantProfile.ownerPct);
  const managerAmt = round2(basis - ownerAmt);

  const rentUnit = {
    reference_id: `${payload.bookingId}-RENT`,
    invoice_id: `${payload.bookingId}-RENT`,
    amount: {
      currency_code: tenantProfile.currency || "USD",
      value: round2(rentTotal + cleaningFee + processingFee).toFixed(2),
      breakdown: { item_total: { currency_code: tenantProfile.currency || "USD", value: round2(rentTotal + cleaningFee + processingFee).toFixed(2) } }
    },
    items: [
      {
        name: `Estadía — ${nights} noche${nights === 1 ? "" : "s"}`,
        quantity: String(nights),
        unit_amount: { currency_code: tenantProfile.currency || "USD", value: nightlyRate.toFixed(2) }
      },
      ...(processingFee > 0 ? [{
        name: "Tarifa de procesamiento de pago",
        quantity: "1",
        unit_amount: { currency_code: tenantProfile.currency || "USD", value: processingFee.toFixed(2) }
      }] : [])
    ]
  };

  const depositUnit = deposit.totalDeposit > 0 ? {
    reference_id: `${payload.bookingId}-DEP`,
    invoice_id: `${payload.bookingId}-DEP`,
    amount: {
      currency_code: tenantProfile.currency || "USD",
      value: deposit.totalDeposit.toFixed(2),
      breakdown: { item_total: { currency_code: tenantProfile.currency || "USD", value: deposit.totalDeposit.toFixed(2) } }
    },
    items: deposit.blocks.map(b => ({
      name: deposit.blocks.length > 1
        ? `Depósito de seguridad (reembolsable) — bloque ${b.block}`
        : "Depósito de seguridad (reembolsable)",
      quantity: "1",
      unit_amount: { currency_code: tenantProfile.currency || "USD", value: b.amount.toFixed(2) }
    }))
  } : null;

  const snapshot = {
    bookingId: payload.bookingId,
    locationId: payload.locationId,
    parentBookingId: payload.parentBookingId || null,
    createdAt: new Date().toISOString(),
    // pass-throughs for the ledger's own mapping
    propertyCode: payload.propertyCode || null,
    // Set only when the guard rejected a propertyCode for being the guest name.
    ...(payload.propertyCodeRejected ? { propertyCodeRejected: payload.propertyCodeRejected } : {}),
    // Set only when a merge tag arrived unresolved, naming the fields. Absent
    // otherwise: a key present on every booking stops being a signal.
    ...(payload.unresolvedMergeTags?.length ? { unresolvedMergeTags: payload.unresolvedMergeTags } : {}),
    ghlBookingId: payload.ghlBookingId || null,
    ghlContactId: payload.ghlContactId || null,
    bookingSource: payload.bookingSource || "Direct",
    guests: {
      adults: payload.adults ?? null,
      children: payload.children ?? null,
      pets: payload.pets ?? null
    },
    guest: { ...payload.guest, language: payload.language || null },
    // nightsAtBooking is the stay length AS CONFIRMED, and nothing rewrites it.
    // `nights` is the current length: every reschedule replaces it, which is
    // correct for pricing (the rent follows the real dates) and wrong for the
    // cancellation band, because shortening a stay would move it to a cheaper
    // ladder. Shorten a 60-night stay to 20 and cancel, and the cancellation
    // priced as a short stay instead of a mid-term notice -- cheaper than
    // cancelling outright, which is a loophole, not a discount.
    // bandNightsFromSnapshot takes max(this, the current nights), so extending
    // into a longer band still moves up -- Yari's decision 2026-12-04, with
    // both directions costed. This field is the floor, not the answer.
    stay: {
      checkIn: payload.checkIn, checkOut: payload.checkOut, nights, nightlyRate,
      nightsAtBooking: nights,
    },
    // The cancellation terms AS CONFIRMED, and nothing rewrites them.
    //
    // Yari 2026-12-04, with self-service policy editing coming: until now the
    // cancellation was priced from whatever the ACCOUNT's policy said at the
    // moment of cancelling, so editing a policy silently repriced every
    // existing booking -- a guest already mid-stay included. That was tolerable
    // while only we edited policies and did it rarely. Once a client can toggle
    // their own terms it becomes routine, and it collides with Ley 358-05
    // Art. 75 (the provider is bound by the terms "convenidos") and Art. 83(e)
    // (a clause letting the provider change terms without notice is void).
    //
    // So the booking carries its own terms and cancellation.js prices from
    // these, falling back to the account's for bookings written before this
    // field existed. Same reasoning as nightsAtBooking directly above.
    //
    // Absent, not null, when the account has no policy: a key present on every
    // booking stops being a signal, and `undefined` here is what makes
    // cancellation.js fall back rather than price a booking at no terms.
    ...(tenantProfile?.cancellationPolicy ? {
      cancellationPolicyAtBooking: tenantProfile.cancellationPolicy,
      // The guest-facing words, frozen. If the wording is improved later, this
      // booking keeps what its guest was actually shown -- which is the thing
      // Art. 75 binds us to and Art. 82 reads in the guest's favour.
      cancellationNoteAtBooking: describeCancellationPolicy(
        tenantProfile.cancellationPolicy, payload.language || tenantProfile.locale || "en-US", nights,
        // The processing fee is retained in every tier, grace included, so the
        // note has to say so when the booking carries one.
        { hasProcessingFee: processingFee > 0 }),
    } : {}),
    charges: {
      rentTotal,
      cleaningFee,
      processingFee,
      feePct,
      grandTotal: round2(rentTotal + cleaningFee + processingFee + deposit.totalDeposit)
    },
    securityDeposit: {
      passThrough: true,
      total: deposit.totalDeposit,
      blocks: deposit.blocks,
      status: "pending_payment",
      refundedAmount: null,
      claimAmount: null,
      paypalCaptureId: null
    },
    payout: {
      basis,
      ownerPct: tenantProfile.ownerPct,
      owner: ownerAmt,
      manager: managerAmt,
      cleaningFeeTo: tenantProfile.cleaningFeeRecipient || "manager",
      // Per-property override first (a tenant with several owners/managers
      // across different properties), falling back to a tenant-wide name
      // (a tenant with just one of each). Both optional -- null just means
      // statements for this booking won't be name-filterable, not an error.
      ownerName: tenantProfile.propertyOwnerNames?.[payload.propertyCode] ?? tenantProfile.ownerName ?? null,
      managerName: tenantProfile.propertyManagerNames?.[payload.propertyCode] ?? tenantProfile.managerName ?? null,
      status: "pending"
    }
  };

  return { snapshot, purchaseUnits: [rentUnit, ...(depositUnit ? [depositUnit] : [])] };
}

export { composeBooking, nightsBetween };
