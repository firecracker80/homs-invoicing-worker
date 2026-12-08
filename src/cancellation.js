// cancellation.js — cancellation engine + post-checkout deposit refunds.
// Admin-triggered (no guest-facing link exists for rental calendars):
//   POST /cancel          { bookingId, override?, reason? }   header: X-Admin-Secret
//   POST /deposit/refund  { bookingId, claimAmount?, reason? } header: X-Admin-Secret
//
// Rent retained on cancellation depends on the tenant (policy.js, 2026-09-16):
//   default            → the tenant's own cancellationPolicy; none = full refund
//   "tiered_legacy"    → Luminara's ladder below, unchanged
//
// Legacy policy (confirmed 2026-07-18, already-checked-in tier added 2026-08-07):
//   Charge basis: RENT ONLY. Tiers by time before check-in (3PM local, configurable):
//     already checked in → 100% (common practice: those nights can't be resold)
//     < 24 hrs           → 50%
//     24 hrs – 5 days    → 30%
//     > 5 days           → 20%
//   Deposit: always 100% refunded on cancellation. Cleaning: 100% refunded.
//   Processing fee: non-refundable. Cancellation charge splits per profile (85/15).
//   override: "full_refund" → documented exceptions (refund rent+cleaning+deposit; fee still retained).
//   The same tier ladder (cancellationTier, below) is reused by reschedule.js:
//   shortening a paid stay is treated as a partial cancellation of the dropped
//   nights, charged at the same rate a full cancellation would be at that
//   notice period.

import { isMultiListingParent } from "./multi-listing.js";
import { voidInvoice } from "./ghl-invoice.js";
import { earnedAddOns } from "./ledger.js";
import { writeAndSyncRows, recordGhlSync } from "./ledger.js";
import { updateObjectRecord } from "./ghl.js";
import { isLegacyPolicy, nativeCancellationPolicy, bandFor } from "./policy.js";

const round2 = n => Math.round(n * 100) / 100;
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function resolveSecret(tenant, env, nameKey, inlineKey) {
  if (tenant[nameKey] && env[tenant[nameKey]]) return env[tenant[nameKey]];
  return tenant[inlineKey];
}

function adminAuthorized(request, env, tenant) {
  const given = request.headers?.get?.("X-Admin-Secret") || "";
  const expected = tenant.adminSecret || env.ADMIN_SECRET;
  return expected && given === expected;
}

export { adminAuthorized };

// Marks a ledger row whose refund has to be issued by hand -- a GHL-invoice
// booking has no gateway capture to refund against. Greppable on purpose: this
// is the list of refunds someone still owes a guest.
export const MANUAL_REFUND_REF = "manual_refund_pending";

// Read by a person in a notification, so it says what to pay rather than which
// branch of the code produced it.
const MANUAL_REFUND_LABELS = {
  rent_refund_needed_manual: "Rent",
  deposit_refund_needed_manual: "Deposit",
};
export const MANUAL_SUFFIX = " — refund to be issued manually";

// ---- tier math ----
// Shared by /cancel (whole booking) and reschedule.js (partial cancellation
// of dropped nights). checkInDateStr is "YYYY-MM-DD" -- the CURRENT check-in
// on record, not a prospective new one.
// A nights tier ("keep one night, plus half of what is left") cannot be stated
// as a percentage until the stay is known: one night of a ten-night booking is
// 10%, of a one-night booking it is the whole thing. This converts such a tier
// into the fraction the rest of the engine already works in, so /cancel and
// reschedule.js keep their existing arithmetic unchanged.
//
// stay: { nights, nightlyRate, rentBasis, bookedAtMs }. rentBasis is what the
// charge is taken from -- the whole rent on /cancel, only the dropped nights
// on a shortened stay.
// How many nights of the stay the guest has already had, at the moment they
// cancelled. Zero before check-in.
//
// Counts the night IN PROGRESS, so two hours after check-in is one night, not
// zero. They are occupying it, it cannot be resold, and "each night they stay"
// is how every policy in this file words it. Capped at the stay, so a
// cancellation recorded late can never charge for more nights than were sold.
// Which length decides the BAND, as opposed to the money.
//
// `stay.nights` carries two different meanings depending on the caller, and
// that is what made the bug below possible. A cancellation passes the whole
// stay. A RESCHEDULE passes the DROPPED nights, deliberately -- the dropped
// nights are the pricing basis, because the nights being kept are still being
// paid for in full (src/reschedule.js).
//
// Band selection must never use the dropped nights. Found by Cadence
// 2026-12-03: a 100-night stay shortened by 40 nights was priced as MID-TERM,
// because bandFor() saw 40, while cancelling that same stay outright is LONG
// TERM. A 60-night stay dropping 10 fell off the bands entirely onto the
// short-stay ladder. The stay's length is a fact about the booking; it does not
// change because somebody shortened it.
//
// So the caller now says which is which: `stayNights` is the booking's own
// length, `nights` stays the pricing basis. A cancellation sends only `nights`
// and resolves to the same value it always did, so nothing it does changes.
// Which length picks the cancellation band, read from a stored snapshot.
//
// Exported and used by BOTH callers -- calcCancellation here and the shortening
// path in reschedule.js -- on purpose. The fallback below is a judgement about
// old data, and two copies of it are free to disagree the first time either is
// touched. One copy cannot.
//
// A FLOOR, not a pin. Yari 2026-12-04, with both directions in front of her.
//
// The band is the LONGEST the stay has ever been. Shortening can never move it
// to a cheaper ladder, which is the loophole; extending into a genuinely longer
// stay still moves it up, which a strict pin would not do:
//
//   Booked 20 nights, extended to 90, cancelled after check-in. Pinned to 20
//   it keeps the SHORT-STAY ladder -- "check-in 100%" -- and charges 9000.
//   The long-term rule on the same dates charges 1880 (one night spent plus
//   20% of the rest). A strict pin would take 7120 more off a guest whose stay
//   really is 90 nights, on exactly the kind of stay DR tenancy law may cover.
//
// So: max of the two. Not "the most expensive band" -- a longer band can be
// cheaper after check-in, and that is fine. It is "the longest commitment this
// booking has ever carried", which is the thing the band is meant to describe.
//
// Bookings confirmed before 2026-12-04 have no nightsAtBooking in KV, and
// there is nowhere to recover it from: the reschedule history records the dates
// a stay moved to, and the earliest `from` is not the booked length if the
// stay was ever rescheduled before this field existed. With no floor they fall
// back to the current length, exactly what they do today -- this starts
// applying to bookings taken from here on, and nothing reprices retroactively.
export function bandNightsFromSnapshot(snapshot) {
  const current = Number(snapshot?.stay?.nights);
  const booked = Number(snapshot?.stay?.nightsAtBooking);
  const valid = (n) => Number.isFinite(n) && n > 0;
  if (!valid(booked)) return current;
  return valid(current) ? Math.max(booked, current) : booked;
}

function bandNightsOf(stay) {
  const declared = Number(stay?.stayNights);
  return Number.isFinite(declared) && declared > 0 ? declared : Number(stay?.nights);
}

function elapsedNights(hoursUntil, totalNights) {
  if (!(hoursUntil < 0)) return 0;
  const total = Number(totalNights);
  const spent = Math.ceil(-hoursUntil / 24);
  return Number.isFinite(total) && total > 0 ? Math.min(spent, total) : spent;
}

function pctForTier(tier, stay, hoursUntil = 0) {
  if (typeof tier.chargePct === "number") return tier.chargePct;
  const nightlyRate = Number(stay?.nightlyRate);
  const basis = Number(stay?.rentBasis);
  if (!Number.isFinite(nightlyRate) || nightlyRate <= 0 || !Number.isFinite(basis) || basis <= 0) {
    // Nothing to measure the nights against. Inventing a share of someone's
    // real money is worse than charging nothing, so this refunds in full and
    // leaves a line in the logs saying why.
    console.error("Nights-based cancellation tier with no usable stay; treating as full refund");
    return 0;
  }
  // A fixed count ("keep 1 night"), or the nights already spent, or both --
  // "spent + 30" is the mid-term notice period: pay through the notice from
  // the day it was given.
  // WHERE the charged nights sit in the stay, not just how many there are.
  //
  // Found by Cadence 2026-12-03, in the fix for her first defect. A `spent`
  // tier (a mid-term notice, a long-term penalty) charges for nights the guest
  // has ALREADY USED plus any notice. Those nights are at the START of the
  // stay. On a RESCHEDULE the basis is the DROPPED nights, which are at the
  // END. Charging the start against the end double-charges the guest for
  // nights they are still paying for in the shortened stay.
  //
  //   60n mid-term, 10 nights in, shortened to 40: the guest owes through
  //   night 40 (10 spent + 30 notice). The dropped nights are 41-60, every one
  //   of them past what is owed, so the drop costs nothing. It charged all 20.
  //   Shortened to 20 instead, nights 21-40 ARE owed: 20 of the 40 dropped.
  //
  // So the overlap is what counts: how much of "owed through night N" falls
  // inside the dropped tail. keptNights is 0 for a cancellation, where the
  // whole stay is the dropped tail and this reduces to what it always was.
  //
  // Only `spent` tiers are position-aware, and that is now a decision, not an
  // omission. The before-check-in tiers keep the nights they charge out of the
  // dropped pool -- shorten a 60-night stay to 50 inside the 30-day window and
  // all 10 dropped nights are forfeit, because the tier keeps 30 and charges
  // them against the 10. CONFIRMED by Yari 2026-12-03 when the alternative was
  // put to her (charge what a cancellation would: 30 of 60 is 50%, so 5 nights
  // of the 10). Kept as it is, and consistent with the short-stay "1n" tier,
  // which does the same. Do not "fix" this to match reschedule.js's comment.
  const stayNights = bandNightsOf(stay);
  const keptNights = Math.max(0, Number(stay?.keptNights) || 0);   // a negative would ADD nights
  const nights = tier.spent
    ? Math.max(0, Math.min(
        elapsedNights(hoursUntil, stayNights) + (Number(tier.plusNights) || 0),
        Number.isFinite(stayNights) && stayNights > 0 ? stayNights : Infinity,
      ) - keptNights)
    : (Number(tier.nights) || 0);
  const kept = Math.min(nights * nightlyRate, basis);
  const remainder = basis - kept;
  return Math.min(round2(kept + remainder * (tier.remainderPct || 0)) / basis, 1);
}

// The grace period: cancel within N hours of BOOKING and the guest is made
// whole, as long as check-in was still far enough off WHEN THEY BOOKED. It
// outranks every tier, which is the point -- it exists for the booking made by
// mistake.
//
// BOTH halves are measured from the moment of confirmation (Yari, 2026-12-03),
// which is how Airbnb states it: "up to 24 hours after confirmation, as long as
// the booking was confirmed at least 7 days before check-in".
//
// Until 2026-12-03 the second half was measured from the CANCELLATION moment,
// and the difference is not hypothetical: a booking confirmed 7 days and 1 hour
// before check-in, cancelled two hours later, is inside Airbnb's grace and was
// outside ours -- because by then only 6 days 23 hours remained. It failed
// against the guest, in a window nobody would think to test (bookings confirmed
// between 7 and 8 days out), and it was wrong for the whole life of the rule.
function withinGrace(policy, stay, nowMs, anchorMs) {
  const g = policy.grace;
  if (!g) return false;
  const bookedAt = Number(stay?.bookedAtMs);
  // No confirmation time means the rule cannot be evaluated at all. Denied
  // rather than assumed: granting a full refund on a missing timestamp would
  // make every un-timestamped booking free to cancel.
  if (!Number.isFinite(bookedAt)) return false;
  const sinceBooking = (nowMs - bookedAt) / 3600000;
  // The lead time the GUEST had when they confirmed, not what is left now.
  const leadHoursAtBooking = (anchorMs - bookedAt) / 3600000;
  return sinceBooking >= 0
    && sinceBooking <= g.withinHoursOfBooking
    && leadHoursAtBooking >= g.minHoursBeforeCheckIn;
}

// A stay long enough to fall in a mid-term or long-term band is priced by that
// band instead of the short-stay tiers (bands approved by Yari 2026-12-03).
//
// The thresholds live in the client's own policy sentence, never here: 28 and 90
// are what she approved, but an account is free to state different ones and no
// number in this file decides it. An account with no bands configured never
// reaches this function at all, so nothing changes for a short-stay account.
function bandTier(band, policy, stay, nowMs, hoursUntil, anchorMs) {
  const at = round2(hoursUntil);
  // The grace period carries into every band. CONFIRMED by Yari 2026-12-03,
  // after she was asked directly: she had specified the bands but not this, and
  // the code had kept it as a flagged assumption until she answered.
  //
  // So a month-long or year-long booking made by mistake can still be undone
  // within 24h of confirming, on the same terms as a weekend.
  //
  // A band CAN override it with its own grace line, and as of 2026-12-04 that
  // is actually implemented -- this comment used to claim it while the parser
  // dropped any band grace clause into `unparsed`. Yari, 2026-12-04: 48 hours
  // for stays of 28+ nights, because "24 hrs is kinda tight" on a commitment
  // that size. A band with no grace of its own still inherits the sentence's.
  const graceHere = band?.grace ? { ...policy, grace: band.grace } : policy;
  if (withinGrace(graceHere, stay, nowMs, anchorMs)) return { tier: "grace_period", chargePct: 0, hoursUntil: at };

  // Long term: a penalty percentage, and ONE formula either side of check-in.
  // Kept = the nights already spent, plus the penalty share of the rent not yet
  // used. Before check-in the nights spent are zero, so it collapses to
  // "penalty% of the whole rent" without needing a second rule -- which is what
  // Yari means by the same formula before and after.
  //
  // The percentage is set by each client and has NO default here. A band with
  // no penalty configured is a band that cannot price anything, so it falls
  // through to the short-stay tiers rather than inventing a rate.
  if (band.penalty) {
    return { tier: `${band.kind}_penalty`, chargePct: pctForTier(band.penalty, stay, hoursUntil), hoursUntil: at };
  }

  if (hoursUntil < 0) {
    // Mid-term, already checked in: the guest gives notice and pays through it.
    // Kept = nights spent + the notice nights, capped at the stay.
    if (band.noticeNights != null) {
      const notice = { spent: true, plusNights: band.noticeNights, remainderPct: 0 };
      return { tier: `${band.kind}_notice`, chargePct: pctForTier(notice, stay, hoursUntil), hoursUntil: at };
    }
    // No notice rule configured: the band's own checked-in share if it states
    // one, else the policy's. Never a guess.
    const share = band.checkedInChargePct != null ? band.checkedInChargePct : policy.checkedInChargePct;
    return { tier: "already_checked_in", chargePct: share, hoursUntil: at };
  }

  // Before check-in: the band's own notice windows. Mid-term's "30d 30n" keeps
  // 30 nights inside 30 days, capped at the stay by pctForTier, which is
  // Yari's "pays the first 30 nights, or all of them if fewer".
  const hit = band.tiers.find((t) => hoursUntil < t.underHours);
  return hit
    ? { tier: `${band.kind}_under_${hit.underHours}h`, chargePct: pctForTier(hit, stay, hoursUntil), hoursUntil: at }
    : { tier: "full_refund", chargePct: 0, hoursUntil: at };
}

// A charge share supplied by a person, in the two forms a person writes it.
// Returns null for anything else, including a bare number, which is ambiguous
// by a factor of a hundred. Out-of-range is refused too: a negative share pays
// the guest to cancel, and above 1 keeps more than they were ever charged.
export function managerChargePct(override) {
  if (override === null || override === undefined) return null;
  const raw = String(override).trim();
  if (!raw) return null;
  const asPct = raw.match(/^(\d+(?:[.,]\d+)?)\s*%$/);
  if (asPct) {
    const n = Number(asPct[1].replace(",", ".")) / 100;
    return n >= 0 && n <= 1 ? Math.round(n * 10000) / 10000 : null;
  }
  const asFraction = raw.match(/^0?[.,]\d+$/) ? Number(raw.replace(",", ".")) : null;
  if (asFraction != null && asFraction >= 0 && asFraction <= 1) return asFraction;
  if (raw === "0" || raw === "1") return Number(raw);
  return null;
}

export function cancellationTier(checkInDateStr, nowMs, tenant, override, stay) {
  const checkInHour = tenant.checkInHour ?? 15;              // 3 PM
  const tzOffsetHours = tenant.tzOffsetHours ?? -4;          // AST
  const anchor = new Date(`${checkInDateStr}T00:00:00Z`).getTime()
    + (checkInHour - tzOffsetHours) * 3600000;               // check-in moment in UTC ms
  const hoursUntil = (anchor - nowMs) / 3600000;

  // Accept any affirmative form of the exception flag (form dropdowns send
  // human values: "Sí", "Yes", "true", checkbox "on", or the literal "full_refund")
  const isException = ["full_refund", "yes", "si", "sí", "true", "1", "on", "excepcion", "excepción"]
    .includes(String(override || "").trim().toLowerCase());

  if (isException) return { tier: "exception_full_refund", chargePct: 0, hoursUntil: round2(hoursUntil) };

  // THE MANAGER'S NUMBER (2026-12-08). An override may now carry a charge
  // share instead of only "refund it all", which is what makes a custom
  // policy actionable: the Worker cannot price the owner's prose, so the
  // manager reads the terms and supplies the figure.
  //
  // Two accepted forms and no more. "35%" is a percentage; 0.35 is a fraction.
  // A BARE 35 IS REFUSED on purpose -- it reads as either 35% or 3500%
  // depending on who is looking, and guessing wrong by a factor of a hundred
  // is a cancellation that keeps the whole booking. Refused means it falls
  // through to the policy below, never that it is silently treated as zero.
  const managerPct = managerChargePct(override);
  if (managerPct != null) {
    return { tier: "manager_priced", chargePct: managerPct, hoursUntil: round2(hoursUntil), manager: true };
  }

  // Default tenants: their own policy, guest-friendly unless they set tiers.
  if (!isLegacyPolicy(tenant)) {
    const policy = nativeCancellationPolicy(tenant);
    // Priced by stay length first, when the account states bands for it. A
    // band with no usable rule (no penalty, no tiers, no notice) falls through
    // to the short-stay tiers rather than pricing at zero.
    const band = bandFor(policy, bandNightsOf(stay));
    if (band && (band.penalty || band.tiers.length || band.noticeNights != null)) {
      return bandTier(band, policy, stay, nowMs, hoursUntil, anchor);
    }

    // A CUSTOM POLICY HAS NO COMPUTABLE RATE, and must not fall through to the
    // ladder below. Measured 2026-12-08: it did, and an empty ladder returns
    // full_refund at any notice -- mid-stay too, where the owner had written
    // "no refunds once the stay begins". The guest was then told no terms
    // were recorded.
    //
    // chargePct is NULL, not 0. Zero is a priced answer meaning "charge
    // nothing", and that is the bug. Null means the Worker has no number, and
    // calcCancellation refuses to settle on it rather than multiplying by it
    // -- null * rent is 0, so a null that reached the arithmetic would
    // reproduce the exact defect one layer down.
    //
    // Per HOMS Doesn't Set Policy: the Worker stores and shows the owner's
    // terms and never authors them. The manager reads them and sends the
    // figure back as an override ("35%"), which is handled above.
    if (policy.kind === "custom") {
      return {
        tier: "custom_policy", chargePct: null, hoursUntil: round2(hoursUntil),
        needsManagerDecision: true, policyText: policy.customText ?? null,
      };
    }
    if (withinGrace(policy, stay, nowMs, anchor)) return { tier: "grace_period", chargePct: 0, hoursUntil: round2(hoursUntil) };
    if (hoursUntil < 0) return { tier: "already_checked_in", chargePct: policy.checkedInChargePct, hoursUntil: round2(hoursUntil) };
    const hit = policy.tiers.find(t => hoursUntil < t.underHours);
    return hit
      ? { tier: `under_${hit.underHours}h`, chargePct: pctForTier(hit, stay, hoursUntil), hoursUntil: round2(hoursUntil) }
      : { tier: "full_refund", chargePct: 0, hoursUntil: round2(hoursUntil) };
  }

  // "tiered_legacy" (Luminara) -- unchanged.
  let chargePct, tier;
  // hoursUntil < 0 means the check-in moment has already passed -- the guest
  // is mid-stay (or a no-show past arrival). Common practice: those nights
  // aren't resellable on that notice, so nothing is refunded on them.
  if (hoursUntil < 0)        { chargePct = 1.00; tier = "already_checked_in"; }
  else if (hoursUntil < 24)  { chargePct = 0.50; tier = "under_24h"; }
  else if (hoursUntil < 120) { chargePct = 0.30; tier = "24h_to_5d"; }
  else                       { chargePct = 0.20; tier = "over_5d"; }

  return { tier, chargePct, hoursUntil: round2(hoursUntil) };
}

/**
 * The tenant a cancellation must be priced against: the terms the booking was
 * MADE under, not whatever the account says today.
 *
 * Yari 2026-12-04. booking-composer.js freezes `cancellationPolicyAtBooking`
 * onto every new booking. A booking written before that field existed has
 * none, and falls back to the account's current policy -- which is exactly
 * what it has always done, so nothing retroactively changes for old bookings.
 *
 * Substituted ONCE, here, so every rule downstream reads the same policy: the
 * tier ladder, the band, the grace window AND the checked-in exception rule.
 * Doing it at the cancellationTier call alone would have left the cleaning-fee
 * exception reading the account's live policy while the money read the
 * booking's -- two policies deciding one cancellation.
 */
export function tenantForBooking(snapshot, tenant) {
  const frozen = snapshot?.cancellationPolicyAtBooking;
  if (!frozen) return tenant;
  return { ...tenant, cancellationPolicy: frozen };
}

// The owner's own words, off the terms the BOOKING was made under -- not
// whatever the account says today. Same substitution tenantForBooking makes,
// for the same reason: a guest is owed the policy they agreed to.
function policyTextOf(booked) {
  const p = nativeCancellationPolicy(booked);
  return p.kind === "custom" ? (p.customText ?? null) : null;
}

// Exported for reschedule.js, which refuses on the same grounds when
// shortening drops nights. One helper rather than exporting tenantForBooking
// and nativeCancellationPolicy separately, so there is a single place that
// knows a custom policy's text comes off the BOOKING's terms, not the
// account's current ones.
export function customPolicyTextFor(snapshot, tenant) {
  return policyTextOf(tenantForBooking(snapshot, tenant));
}

export function calcCancellation(snapshot, nowMs, tenant, override) {
  // The pet fee rides with the rent: part of the rent price, so charged and
  // refunded at whatever share of it the tier keeps. It used to sit outside
  // the calculation entirely, so a cancelled booking refunded the guest their
  // rent and kept their pet fee without crediting anyone with it.
  //
  // Feeding it through rentBasis rather than as a separate term is what makes
  // the nights tiers stay right: "one night plus half the rest" now counts the
  // pet fee as part of the rest, which is what being part of the price means.
  const rent = round2(snapshot.charges.rentTotal + earnedAddOns(snapshot));

  // The booking's own terms govern it. See tenantForBooking above.
  const booked = tenantForBooking(snapshot, tenant);
  const policySource = snapshot?.cancellationPolicyAtBooking ? "booking" : "account";

  const { tier, chargePct, hoursUntil } = cancellationTier(snapshot.stay.checkIn, nowMs, booked, override, {
    nights: snapshot.stay?.nights,
    // The band comes from the length booked, the basis from the length now.
    // Without this a cancellation read the CURRENT nights, so the shortening
    // loophole closed on the reschedule path stayed open on this one.
    stayNights: bandNightsFromSnapshot(snapshot),
    nightlyRate: snapshot.stay?.nightlyRate,
    rentBasis: rent,
    bookedAtMs: Date.parse(snapshot.createdAt ?? ""),
  });

  // STOP BEFORE THE ARITHMETIC, not inside it.
  //
  // chargePct is null only for a custom policy the Worker cannot price. Every
  // line below multiplies by it, and `null * rent` is 0 in JavaScript -- so
  // letting a null through here would compute a full refund and settle it,
  // which is the exact defect the null exists to stop, one layer down and
  // harder to see.
  //
  // Returns a decision request, not a calculation. handleCancel turns this
  // into a 409 and commits nothing: the booking stays as it was, so the
  // manager can read the owner's terms and re-send with the figure.
  if (chargePct == null) {
    return {
      needsManagerDecision: true,
      tier,
      hoursUntil,
      policySource,
      policyText: policyTextOf(booked),
      rentBasis: rent,
      cleaning: snapshot.charges.cleaningFee,
      deposit: snapshot.securityDeposit.total,
      processingFee: snapshot.charges.processingFee ?? 0,
    };
  }

  const cleaning = snapshot.charges.cleaningFee;
  const deposit = snapshot.securityDeposit.total;
  const fee = snapshot.charges.processingFee ?? 0;

  const charge = round2(rent * chargePct);
  const rentRefund = round2(rent - charge);
  const ownerPct = snapshot.payout.ownerPct;
  const ownerCharge = round2(charge * ownerPct);
  const managerCharge = round2(charge - ownerCharge);

  // The cleaning fee is refunded in full before check-in and KEPT once the
  // guest has checked in (Yari, 2026-12-03): the property was occupied, so the
  // cleaner still has to be paid out of it. Until then it was refunded in every
  // tier, including after check-in, which handed back the money that pays for
  // the clean that still has to happen.
  //
  // WHOSE it is once kept: it inherits payout.cleaningFeeTo, exactly as the
  // settlement path does (ledger.js, cancellation.js's own refund rows). No new
  // default here, because that attribution is the client's own owner/manager
  // agreement and not something this calculation gets to decide -- usually the
  // manager, because the manager pays the cleaner.
  //
  // Deliberately NOT folded into payoutSplit: that splits the retained RENT by
  // ownerPct, and the cleaning fee is not rent and does not follow that
  // percentage. Reported as its own figure so whoever pays it out can see both.
  // Keyed on the CLOCK, not the tier name. `already_checked_in` is only one of
  // the tiers that mean the guest has arrived -- a mid-term notice period and a
  // long-term penalty both happen after check-in under their own tier names, and
  // testing the string would have quietly refunded the cleaning fee on exactly
  // the longest stays.
  const checkedIn = hoursUntil < 0;

  // A DOCUMENTED EXCEPTION after check-in is the one case the clock does not
  // settle, and it is the client's call, not this calculation's.
  //
  // Yari, 2026-12-03: "exceptions after check-in cleaning fee we will leave it
  // up to the client." Found by Cadence: this file's own header documents
  // override "full_refund" as refunding rent + cleaning + deposit, but the
  // checked-in rule kept the fee regardless -- one answer hard-coded for every
  // client, in the single place a client is deliberately making an exception.
  //
  // Stated in their policy sentence as "exception refunds cleaning" or
  // "exception keeps cleaning". UNSTATED keeps it: the property was occupied
  // and the cleaner still has to be paid, and it is what every account does
  // today, so nothing moves until a client opts in. The default is REPORTED,
  // not silent -- `cleaningRuleDefaulted` says nobody chose, which is exactly
  // what made this defect invisible in the first place.
  const isException = tier === "exception_full_refund";
  const stated = isLegacyPolicy(booked)
    ? null
    : (nativeCancellationPolicy(booked)?.exceptionRefundsCleaning ?? null);
  const exceptionRefundsCleaning = isException && checkedIn && stated === true;

  const cleaningRefund = !checkedIn || exceptionRefundsCleaning ? cleaning : 0;
  const cleaningRetained = round2(cleaning - cleaningRefund);
  const cleaningRetainedTo = snapshot.payout.cleaningFeeTo === "owner" ? "owner" : "manager";

  return {
    tier, chargePct, hoursUntil: round2(hoursUntil),
    // Which terms priced this: the booking's own, or the account's current
    // ones because the booking predates the frozen field. Reported rather than
    // assumed -- "account" on a recent booking means the freeze did not happen.
    policySource,
    // The words the guest was shown when they booked, when the booking has
    // them. Carried through so a refund explanation quotes the booking's own
    // terms instead of today's.
    ...(snapshot?.cancellationNoteAtBooking ? { cancellationNote: snapshot.cancellationNoteAtBooking } : {}),
    charge, rentRefund,
    cleaningRefund,
    cleaningRetained,
    // Which rule decided the cleaning fee, and whether anybody actually chose it.
    cleaningRule: !checkedIn
      ? "refunded_before_check_in"
      : isException
        ? (exceptionRefundsCleaning ? "exception_refunds_client_rule" : "exception_keeps")
        : "kept_after_check_in",
    ...(isException && checkedIn && stated === null ? { cleaningRuleDefaulted: true } : {}),
    // Named only when there is something to attribute, so a reader is never
    // told who gets a fee that nobody is keeping.
    ...(cleaningRetained > 0 ? { cleaningRetainedTo } : {}),
    depositRefund: deposit,
    feeRetained: fee,
    rentUnitRefund: round2(rentRefund + cleaningRefund),   // refunded against the RENT capture
    totalRefund: round2(rentRefund + cleaningRefund + deposit),
    totalRetained: round2(charge + fee + cleaningRetained),
    payoutSplit: { owner: ownerCharge, manager: managerCharge }
  };
}

// ---- refunds ----
//
// The Worker issues none. It works out what is owed and records it; a person
// pays it. That has been the behaviour on every live account since they all
// moved to enrich -- a GHL-invoice booking has no capture of ours to refund
// against -- and the PayPal refund calls were removed on 2026-10-16 once the
// last path that could reach them went with the checkout.
//
// MANUAL_REFUND_REF on a ledger row is the greppable list of what somebody
// still owes a guest, and manualRefundRequired on the notification is how they
// find out. Neither is new; they are simply the only route now.

// ---- shared helpers ----
async function loadContext(request, env) {
  const body = await request.json();
  const snapshot = body.bookingId ? await env.BOOKINGS.get(body.bookingId, { type: "json" }) : null;
  if (!snapshot) {
    console.error(`Cancel/refund reject: Unknown bookingId. Raw body:`, JSON.stringify(body));
    return { error: json({ error: "Unknown bookingId", receivedBookingId: body.bookingId ?? null }, 404) };
  }
  const tenant = await env.TENANTS.get(snapshot.locationId, { type: "json" });
  if (!tenant) return { error: json({ error: "Unknown tenant" }, 404) };
  if (!adminAuthorized(request, env, tenant)) return { error: json({ error: "Unauthorized" }, 401) };
  return { body, snapshot, tenant };
}

// The Transaction record only exists once a booking has actually settled
// (payment.js's settle(), via ledger.js, is what creates it) -- an unpaid
// booking has none to update.
function resolveTransactionId(snapshot) {
  return snapshot.ghl?.transactionId || null;
}

// Telling GHL something happened, and being able to prove afterwards whether it
// heard.
//
// The old version had two holes, and between them they cost most of a day on
// 2026-09-26. It returned nothing, so a caller could not react. It swallowed a
// missing URL entirely (`if (!url) return`), so a tenant with a blank
// wghl_*_url got no notification and left no trace of one being skipped -- and
// those four values are filled in by hand per account and unreadable by any
// API, so blanks are the normal failure. And `fetch` only rejects on a network
// error: GHL answering 404 "no such webhook" resolves perfectly happily, so a
// rejected POST was recorded as delivered.
//
// Every outcome is now returned AND written to the snapshot, so "GHL was told"
// and "GHL was never told" are different states you can read, rather than the
// same silence. A cancellation that never reached GHL is a guest who never got
// their confirmation -- that must not be invisible.
export async function notifyGHL(url, payload, event = "notify") {
  const at = new Date().toISOString();
  if (!url) return { event, at, ok: false, reason: "no_url_configured" };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    // A non-2xx is a real failure. fetch does not throw for it.
    if (!res.ok) {
      console.error(`GHL notify ${event} -> ${res.status} for ${url}`);
      return { event, at, ok: false, status: res.status, reason: "rejected" };
    }
    return { event, at, ok: true, status: res.status };
  } catch (err) {
    console.error(`GHL notify ${event} failed:`, err.message);
    return { event, at, ok: false, reason: "fetch_failed", error: err.message };
  }
}

// Appends an outcome to the booking and persists it. Capped, because a booking
// that is rescheduled repeatedly should not grow without limit.
//
// This can never be the reason a request fails: the notification has already
// been attempted by the time it runs, and losing the RECORD of it is much less
// bad than throwing away the caller's own result.
const NOTIFY_HISTORY_MAX = 20;

export async function recordNotification(env, snapshot, outcome) {
  if (!snapshot || !outcome) return outcome;
  try {
    const history = Array.isArray(snapshot.notifications) ? snapshot.notifications : [];
    history.push(outcome);
    snapshot.notifications = history.slice(-NOTIFY_HISTORY_MAX);
    // Greppable: the list of things GHL was supposed to hear and did not.
    if (!outcome.ok) snapshot.notifyFailed = true;
    await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
  } catch (err) {
    console.error(`Could not record notification for ${snapshot?.bookingId}:`, err.message);
  }
  return outcome;
}

// Notify and record in one step, which is what every caller actually wants.
export async function notifyAndRecord(env, snapshot, url, payload, event) {
  // Every payload already names its own event, so the label comes for free and
  // cannot disagree with what was actually sent.
  return recordNotification(env, snapshot, await notifyGHL(url, payload, event || payload?.event || "notify"));
}

// =============================================================== /cancel ====
// A cancellation that reaches us late -- a workflow that stalled, a booking
// cancelled in GHL before the webhook was wired -- must be priced at the moment
// it actually happened. Without this the tier is read off the clock at import
// time, and a cancellation made 3 days out gets charged as if it were made the
// night before. Bounded: never the future, never more than a year back.
const ASOF_MAX_AGE_MS = 365 * 24 * 3600000;

export function resolveAsOf(rawAsOf, nowMs) {
  if (rawAsOf === undefined || rawAsOf === null || rawAsOf === "") return { ms: nowMs, backfilled: false };
  const ms = typeof rawAsOf === "number" ? rawAsOf : Date.parse(String(rawAsOf));
  if (!Number.isFinite(ms)) return { error: "asOf is not a valid date" };
  if (ms > nowMs) return { error: "asOf cannot be in the future" };
  if (nowMs - ms > ASOF_MAX_AGE_MS) return { error: "asOf is more than a year ago" };
  return { ms, backfilled: true };
}

// Cancel every listing on a bundled reservation, by running the ordinary
// single-listing cancellation against each child in turn.
//
// Deliberately re-enters handleCancel per child rather than lifting the pricing
// out into something shared. Every guard that path has -- already-cancelled,
// unpaid, asOf bounds, the tier maths, the ledger write, the notify -- applies
// per listing and is easy to get subtly wrong in a second implementation.
//
// One child failing does not stop the rest. A reservation half-cancelled and
// silent is the worst outcome available here, so each result is reported and
// the totals are summed from what actually happened.
async function handleCancelMultiListing(request, env, parent, body, tenant) {
  const results = [];
  for (const childId of parent.childBookingIds || []) {
    const childRequest = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      json: async () => ({ ...body, bookingId: childId }),
    };
    let result;
    try {
      // The listing prices and cancels itself, but it neither notifies nor
      // voids: one guest cancelled one reservation, and one invoice covers it.
      const res = await handleCancel(childRequest, env, { notify: false, voidInvoice: false });
      const outcome = await res.json();
      result = { bookingId: childId, status: res.status, ...outcome };
    } catch (err) {
      console.error(`Multi-listing cancel failed for ${childId}: ${err.message}`);
      result = { bookingId: childId, status: 500, error: err.message };
    }
    // Read back for the parts of a listing the cancellation response does not
    // carry -- which property it was and when it started -- so the one
    // notification can name them.
    const child = await env.BOOKINGS.get(childId, { type: "json" }).catch(() => null);
    result.propertyCode = child?.propertyCode || null;
    result.checkIn = child?.stay?.checkIn || null;
    results.push(result);
  }

  const priced = results.filter((r) => r.calculation);
  const sumOf = (pick) => round2(priced.reduce((s, r) => s + (Number(pick(r)) || 0), 0));
  const anyPaid = results.some((r) => r.paid === true);
  const manualRefunds = results.flatMap((r) => r.manualRefunds || []);
  const manualRefundTotal = round2(manualRefunds.reduce((s, m) => s + (Number(m.amount) || 0), 0));
  const chargeTotal = sumOf((r) => r.calculation.charge);
  const refundTotal = sumOf((r) => r.calculation.totalRefund);

  // The reservation's one invoice, voided once, here.
  //
  // It lives on the parent, and the children were each trying to void an
  // invoice they do not hold -- so on a bundled reservation the invoice sitting
  // in the guest's inbox stayed live and payable after cancellation. That is
  // the hole #71 closed for single bookings, still open for bundles. Attempted
  // only when nothing was paid: voidInvoice refuses a paid invoice anyway,
  // since voiding one would hide a refund that is owed.
  if (!anyPaid) {
    parent.invoiceVoid = await voidInvoice({
      tenant, env, locationId: parent.locationId, invoiceId: parent.ghlInvoice?.invoiceId,
    });
    if (!parent.invoiceVoid.ok) {
      console.error(
        `Could not void invoice for cancelled reservation ${parent.bookingId}: ` +
        `${parent.invoiceVoid.reason} ${parent.invoiceVoid.detail || ""}`
      );
    }
  }

  parent.cancelled = true;
  parent.cancellation = {
    at: new Date().toISOString(),
    reason: body.reason || "",
    listings: results.map((r) => ({
      bookingId: r.bookingId, status: r.status,
      propertyCode: r.propertyCode ?? null,
      tier: r.calculation?.tier ?? (r.cancelled ? "unpaid_void" : null),
      charge: r.calculation?.charge ?? null,
      refund: r.calculation?.totalRefund ?? null,
    })),
    chargeTotal,
    refundTotal,
    manualRefundTotal,
  };
  await env.BOOKINGS.put(parent.bookingId, JSON.stringify(parent));

  const failed = results.filter((r) => r.status >= 400);

  // One reservation, one notification.
  //
  // The guest booked once and cancelled once. Notifying per listing sent two
  // cancellation emails a second apart for one cancellation -- seen on
  // DEMO-HOMS 3at3yw3tMEYQ1MWGfHFM -- and told the manager nothing about the
  // reservation as a whole, only about each half of it in isolation.
  //
  // Same field names the single-listing notify uses, so one GHL mapping reads
  // both. The bundled fields are additive: a workflow that ignores them behaves
  // exactly as it does today.
  const tiers = [...new Set(parent.cancellation.listings.map((l) => l.tier).filter(Boolean))];
  const pcts = [...new Set(priced.map((r) => Math.round(r.calculation.chargePct * 100)))];

  await notifyAndRecord(env, parent, tenant.ghlCancellationUrl, cancellationNotifyPayload({
    bookingId: parent.bookingId,
    contactId: parent.ghlContactId,
    email: parent.guest?.email,
    guestName: parent.guest?.name,
    paid: anyPaid,
    // Listings can land in different tiers -- a guest already checked into the
    // first and not yet started the second is the case the per-listing
    // snapshots exist for -- so this names every tier the reservation is in.
    tier: tiers.join(" + "),
    // Blank rather than misleading when the legs disagree. One percentage
    // merged into an email would be wrong for at least one of them, and the
    // money is in chargeTotal either way.
    chargePct: pcts.length === 1 ? String(pcts[0]) : "",
    chargeTotal,
    refundTotal,
    depositRefund: sumOf((r) => r.calculation.depositRefund),
    manualRefunds,
    refundFailed: results.some((r) => (r.refundFailures || []).length > 0),
    checkIn: parent.stayRange?.checkIn,
    checkOut: parent.stayRange?.checkOut,
    propertyName: results.map((r) => r.propertyCode).filter(Boolean).join(" + ") || tenant.brandName,
    multiListing: {
      multiListing: "yes",
      listingCount: String(results.length),
      // What a person reading it has to know: which property, from when, in
      // which tier, and what is owed on it.
      listingDetail: results
        .map((r) => `${r.propertyCode || r.bookingId} ${r.checkIn || ""}: ` +
          `${r.calculation?.tier ?? (r.cancelled ? "unpaid_void" : "not cancelled")}, ` +
          `refund ${Number(r.calculation?.totalRefund || 0).toFixed(2)}`)
        .join("; "),
      // Named rather than counted, the same way the HTTP response names them.
      failedListings: failed.map((r) => r.propertyCode || r.bookingId).join(", "),
    },
  }));
  return json({
    cancelled: true,
    multiListing: true,
    listingCount: results.length,
    cancellation: parent.cancellation,
    // Named rather than counted: "1 of 2 failed" tells nobody which guest to
    // go and sort out.
    failedListings: failed.map((r) => ({ bookingId: r.bookingId, status: r.status, error: r.error || null })),
  }, failed.length ? 207 : 200);
}

// opts is for the bundled fan-out below, not for callers on the wire. A child
// of a bundled reservation must not notify (the reservation notifies once, for
// itself) and must not try to void an invoice it does not hold (the parent
// holds it). Deliberately a parameter rather than a field on the body: the body
// arrives from outside, and nothing outside gets to switch off a guest's
// cancellation notice.
// Every cancellation notification, built in one place.
//
// There are three routes -- an unpaid booking, a paid one, and a bundled
// reservation -- and they carried three different field sets. The unpaid one
// was the thinnest by a long way: nine fields, and no `tier` at all. So a
// workflow branching on tier "unpaid_void" would fire on a bundled
// cancellation and silently do nothing on a single-listing one, which is
// almost every booking.
//
// That is the same drift paymentConfirmedPayload was written to end, and it
// cost a payment-confirmed tag on DEMO-HOMS on 2026-09-26: a field mapped on
// one route wrote nothing on the other, and nothing failed. Adding a field
// here now adds it to all three, and they cannot come apart again.
//
// Everything is a flat string apart from `paid`. GHL merge fields and If/Else
// conditions both work on strings, and a workflow branching on "yes" is easier
// to get right than one branching on a number that might be "0.00". `paid`
// stays a boolean because workflows already read it; `wasPaid` is the same
// fact as a string, for conditions that want one.
export function cancellationNotifyPayload({
  bookingId, contactId, email, guestName, paid, tier, chargePct,
  chargeTotal, refundTotal, depositRefund,
  manualRefunds = [], refundFailed = false,
  checkIn, checkOut, propertyName, multiListing = null,
}) {
  const manualRefundTotal = round2(manualRefunds.reduce((s, r) => s + (Number(r.amount) || 0), 0));
  return {
    event: "booking_cancelled",
    bookingId: bookingId || "",
    contactId: contactId || "",
    email: email || "",
    guestName: guestName || "",
    paid: !!paid,
    wasPaid: paid ? "yes" : "no",
    tier: tier || "",
    chargePct: chargePct ?? "",
    chargeTotal: Number(chargeTotal || 0).toFixed(2),
    refundTotal: Number(refundTotal || 0).toFixed(2),
    depositRefund: Number(depositRefund || 0).toFixed(2),
    // What somebody has to DO, kept apart from what merely happened.
    manualRefundRequired: manualRefundTotal > 0 ? "yes" : "no",
    manualRefundTotal: manualRefundTotal.toFixed(2),
    manualRefundDetail: manualRefunds.length
      ? manualRefunds.map((r) => `${MANUAL_REFUND_LABELS[r.type] || r.type} ${Number(r.amount).toFixed(2)}`).join(", ")
      : "",
    // Separate from the above on purpose: a refund the gateway REFUSED is a
    // fault, not a task, and a manager reading one as the other would either
    // pay twice or not at all.
    refundFailed: refundFailed ? "yes" : "no",
    checkIn: checkIn || "",
    checkOut: checkOut || "",
    propertyName: propertyName || "",
    // Only on a bundled reservation, and additive: a workflow that ignores
    // these behaves exactly as it does on a single-listing cancellation.
    ...(multiListing || {}),
  };
}

// Extracted so the webhook seeder posts the same key set GHL will later
// receive for real -- see webhook-seed.js. Values change, keys never should.
export function depositRefundNotifyPayload({ bookingId, contactId, email, refundAmount, claim, status, propertyName, manualRefund = false }) {
  return {
    event: "deposit_refunded",
    bookingId: bookingId || "",
    contactId: contactId || "",
    email: email || "",
    // Whether a person still has to pay this. On a GHL-invoice booking there is
    // no capture of ours to refund against, so it is always yes -- and until
    // this field existed the notification said a deposit had been "refunded"
    // when nothing had moved. Added 2026-10-15: the deposit trigger needs
    // re-seeding before a workflow can branch on it.
    manualRefundRequired: manualRefund ? "yes" : "no",
    refundTotal: Number(refundAmount || 0).toFixed(2),   // same field name as cancellation payloads
    refundAmount: Number(refundAmount || 0).toFixed(2),  // kept for back-compat
    claimAmount: Number(claim || 0).toFixed(2),
    status: status || "",
    propertyName: propertyName || ""
  };
}

export async function handleCancel(request, env, { notify = true, voidInvoice: shouldVoid = true } = {}) {
  const ctx = await loadContext(request, env);
  if (ctx.error) return ctx.error;
  const { body, snapshot, tenant } = ctx;

  // A bundled booking cancels as a unit -- GHL gives the guest no way to drop
  // one listing and keep the other -- so cancelling the parent cancels every
  // child. Each one prices against its OWN check-in date, which is the case
  // that makes this worth doing properly: a guest who has already checked into
  // the first listing and not yet started the second lands in the checked-in
  // tier for one and an ordinary tier for the other, with no branch knowing it.
  if (isMultiListingParent(snapshot)) {
    return handleCancelMultiListing(request, env, snapshot, body, tenant);
  }

  if (snapshot.cancelled) return json({ alreadyCancelled: true, cancellation: snapshot.cancellation });

  const now = Date.now();
  const asOf = resolveAsOf(body.asOf, now);
  if (asOf.error) return json({ error: asOf.error }, 400);
  const effectiveNow = asOf.ms;

  // ---- UNPAID booking: no refunds, just void ----
  if (!snapshot.settled) {
    snapshot.cancelled = true;
    snapshot.cancellation = {
      tier: "unpaid_void", at: new Date(effectiveNow).toISOString(), reason: body.reason || "",
      ...(asOf.backfilled ? { backfilled: true, recordedAt: new Date(now).toISOString() } : {}),
    };
    // Close the invoice so the link in the guest's inbox stops working.
    //
    // This is the prevention half of the pair. Cancelling an unpaid booking used
    // to leave its invoice live and payable, which is how $975.20 arrived 31
    // minutes after a cancellation on DEMO-HOMS. The escalation below still
    // exists and still fires -- it is the backstop for anything that gets
    // through, including a payment already in flight when this runs.
    //
    // Never fails the cancellation. The booking is cancelled either way; an
    // invoice that could not be closed is a fact to report, not a reason to
    // leave the cancellation half-done.
    //
    // Skipped for a listing inside a bundled reservation. One invoice covers
    // the whole reservation and lives on the parent, so each child voiding
    // "its" invoice meant two attempts at nothing -- both recording
    // no_invoice_on_booking, which reads as a fault -- while the invoice the
    // guest could still pay was never touched. The parent voids it once.
    if (shouldVoid) {
      snapshot.invoiceVoid = await voidInvoice({
        tenant, env, locationId: snapshot.locationId, invoiceId: snapshot.ghlInvoice?.invoiceId,
      });
      if (!snapshot.invoiceVoid.ok) {
        console.error(
          `Could not void invoice for cancelled booking ${snapshot.bookingId}: ` +
          `${snapshot.invoiceVoid.reason} ${snapshot.invoiceVoid.detail || ""}`
        );
      }
    }

    await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
    // No Transaction record exists yet for an unpaid booking, and no money
    // moved -- nothing to write to D1 or GHL here.
    if (notify) {
      await notifyAndRecord(env, snapshot, tenant.ghlCancellationUrl, cancellationNotifyPayload({
        bookingId: snapshot.bookingId,
        contactId: snapshot.ghlContactId,
        email: snapshot.guest?.email,
        guestName: snapshot.guest?.name,
        paid: false,
        // Named, where before this route sent no tier at all. A manager
        // notification on an unpaid cancellation has nothing else to branch on.
        tier: "unpaid_void",
        chargePct: "0",
        checkIn: snapshot.stay.checkIn,
        checkOut: snapshot.stay.checkOut,
        propertyName: snapshot.propertyCode || tenant.brandName,
      }));
    }
    return json({ cancelled: true, paid: false, refunds: null });
  }

  // ---- PAID booking: tiered refunds ----
  const calc = calcCancellation(snapshot, effectiveNow, tenant, body.override);

  // A CUSTOM POLICY NEEDS THE MANAGER'S NUMBER BEFORE ANYTHING IS SETTLED.
  //
  // 409, and nothing is written: no ledger rows, no refunds, no invoice void,
  // no notification, and the booking is NOT marked cancelled. So re-sending
  // with the figure is a clean first attempt rather than a repair.
  //
  // Measured 2026-12-08, before this existed: an owner's prose policy settled
  // as a 100% refund at any notice, mid-stay included, and the guest was told
  // no terms were recorded. Refusing is the only honest answer -- the Worker
  // cannot read the terms, and guessing is a refund nobody authorised.
  if (calc.needsManagerDecision) {
    return json({
      error: "manager_decision_required",
      reason: "This booking's cancellation policy is written in the owner's own words, "
        + "so the amount to keep is not something this system can compute. "
        + "Read the terms and re-send with override set to the share to keep, e.g. \"35%\".",
      bookingId: snapshot.bookingId,
      policyText: calc.policyText,
      policySource: calc.policySource,
      hoursUntil: calc.hoursUntil,
      amounts: { rent: calc.rentBasis, cleaning: calc.cleaning, deposit: calc.deposit,
                 processingFee: calc.processingFee },
      cancelled: false,
    }, 409);
  }
  const note = `Cancelación ${snapshot.bookingId} — reembolso según política`;

    const rentCaptureId = snapshot.captures?.RENT?.captureId;
  const depCaptureId = snapshot.captures?.DEP?.captureId;
  const refundIds = {};
  // Two different things, kept apart on purpose.
  //
  // manualRefunds: there is no capture to refund against, so no automated path
  // exists and a person has to issue it. Normal and expected on the ghl_invoice
  // gateway, where refunds are manual GHL-side by design.
  //
  // refundFailures: an automated refund was attempted and the gateway refused.
  // That is a fault, and something is wrong that was not wrong a moment ago.
  //
  // They were one list until 2026-09-26, which made every ordinary ghl_invoice
  // cancellation look like a failed one -- and would have made a genuinely
  // failed refund look ordinary.
  const manualRefunds = [];
  const refundFailures = [];

  if (calc.rentUnitRefund > 0) {
    manualRefunds.push({ type: "rent_refund_needed_manual", amount: calc.rentUnitRefund });
  }

  if (calc.depositRefund > 0) {
    manualRefunds.push({ type: "deposit_refund_needed_manual", amount: calc.depositRefund });
  } // PayPal DEP = full refund

  // ---- snapshot ----
  snapshot.cancelled = true;
  snapshot.cancellation = {
    at: new Date(effectiveNow).toISOString(), reason: body.reason || "",
    ...(asOf.backfilled ? { backfilled: true, recordedAt: new Date(now).toISOString() } : {}),
    ...calc, refundIds, manualRefunds, refundFailures
  };
  snapshot.securityDeposit.status = "refunded";
  snapshot.securityDeposit.refundedAmount = calc.depositRefund;
  snapshot.payout.status = "cancelled_adjusted";
  await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));

  // ---- D1 + GHL ledger ----
  // Reverses the income originally booked at settlement (rent + cleaning
  // splits) IN FULL, then books the retained cancellation charge as new income,
  // split the same way the original rent was. Deposit refund is a liability
  // clearing (deposit was never counted as income), tracked for audit only.
  //
  // Full, not partial: reversing only the refunded share leaves the retained
  // part still booked, and then the charge rows book it a second time. On the
  // live DEMO-HOMS booking that read as $45.90 of owner income where $22.95 was
  // earned. Reverse everything, then book what was kept -- the two steps stay
  // legible on a statement, and the arithmetic can only land once.
  try {
    const ownerPct = snapshot.payout.ownerPct;
    const rows = [];

    // A refund owed is a refund owed. When the money moved through a gateway we
    // reference its refund id; when it didn't -- every GHL-invoice booking, which
    // has no captureId by design -- the reversal still belongs in the ledger, or
    // a cancelled booking goes on counting as income until someone notices.
    const rentRefundRef = refundIds.rent || (calc.rentUnitRefund > 0 ? MANUAL_REFUND_REF : null);
    const manualRent = !refundIds.rent && Boolean(rentRefundRef);

    if (rentRefundRef) {
      // The amounts booked at settlement, reversed exactly. Older snapshots
      // predate payout.owner/manager, so fall back to the same split maths.
      const ownerBooked = round2(snapshot.payout.owner ?? (snapshot.charges.rentTotal * ownerPct));
      const managerBooked = round2(snapshot.payout.manager ?? (snapshot.charges.rentTotal - ownerBooked));
      rows.push({
        recipient: "owner", category: "income", entry_type: "cancellation_rent_refund_owner",
        amount: -ownerBooked, reference: rentRefundRef, source: "cancellation",
        description: `Rent income reversed on cancellation (${Math.round(ownerPct * 100)}% share) — ${calc.tier}${manualRent ? MANUAL_SUFFIX : ""}`
      });
      rows.push({
        recipient: "manager", category: "income", entry_type: "cancellation_rent_refund_manager",
        amount: -managerBooked, reference: rentRefundRef, source: "cancellation",
        description: `Rent income reversed on cancellation (manager share) — ${calc.tier}${manualRent ? MANUAL_SUFFIX : ""}`
      });
      if (calc.cleaningRefund > 0) {
        const cleaningTo = snapshot.payout.cleaningFeeTo === "owner" ? "owner" : "manager";
        rows.push({
          recipient: cleaningTo, category: "income", entry_type: "cancellation_cleaning_refund",
          amount: -calc.cleaningRefund, reference: rentRefundRef, source: "cancellation",
          description: `Cleaning fee refund reversal${manualRent ? MANUAL_SUFFIX : ""}`
        });
      }
    }

    const depositRefundRef = refundIds.deposit || (calc.depositRefund > 0 ? MANUAL_REFUND_REF : null);
    if (depositRefundRef) {
      rows.push({
        recipient: "guest", category: "liability", entry_type: "cancellation_deposit_refund",
        amount: calc.depositRefund, reference: depositRefundRef, source: "cancellation",
        description: "Security deposit returned on cancellation"
      });
    }

    if (calc.charge > 0) {
      rows.push({
        recipient: "owner", category: "income", entry_type: "cancellation_charge_owner",
        amount: calc.payoutSplit.owner, reference: "cancellation", source: "cancellation",
        description: `Cancellation charge ${Math.round(calc.chargePct * 100)}% (${calc.tier}), owner share`
      });
      rows.push({
        recipient: "manager", category: "income", entry_type: "cancellation_charge_manager",
        amount: calc.payoutSplit.manager, reference: "cancellation", source: "cancellation",
        description: `Cancellation charge ${Math.round(calc.chargePct * 100)}% (${calc.tier}), manager share`
      });
    }

    if (rows.length) {
      const result = await writeAndSyncRows(env, tenant, snapshot, rows);
      if (!result.d1.ok) console.error(`Cancellation D1 write failed for ${snapshot.bookingId}: ${result.d1.reason} ${result.d1.error || ""}`);
      if (!result.ghl.ok) console.error(`Cancellation GHL sync failed for ${snapshot.bookingId}: ${result.ghl.reason} ${result.ghl.error || ""}`);

      // Structured sync state, same shape settle() records, and the rows are
      // kept so /admin/resync-ghl can replay them. A cancellation's rows are
      // computed from the tier and the policy at the moment it happened and
      // are stored nowhere else -- without this the refund rows could fail and
      // be unrecoverable, which is worse than a settlement failing, because the
      // money is owed back to a guest.
      recordGhlSync(snapshot, result, new Date().toISOString(), rows);

      if (!result.d1.ok || !result.ghl.ok) {
        // Kept alongside ghlSync: the handler's response reads these two to
        // report ledgerSync, and an external caller may be reading it too.
        snapshot.cancellationSyncFailed = true;
        snapshot.cancellationSyncError = [result.d1.error, result.ghl.error].filter(Boolean).join("; ");
      }
      await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
    }

    // Outside the rows check, which is where it used to be. Whether a
    // cancellation produces a ledger row has nothing to do with whether it
    // happened: a booking with no rent, no cleaning fee and no deposit produces
    // none, and wrote nothing at all.
    //
    // (Not the cause of the $975.20 that sat "paid" on a cancelled booking in
    // the multi-listing test -- that one had no Transaction record at all, so
    // resolveTransactionId found nothing to write to.)
    const transactionId = resolveTransactionId(snapshot);
    if (transactionId) {
      const pit = resolveSecret(tenant, env, "ghlPitSecretName", "ghlPit");

      // The booking is cancelled. Whether money went back is a separate fact,
      // and this path no longer claims it.
      //
      // It used to write payment_status "refunded" whenever the tier left
      // anything to refund. So the live Villa Azul cancellation of 2026-10-16
      // read "Refunded" in the CRM while 935 still sat with the account and
      // the manager had not paid a cent of it. On the enrich gateway -- every
      // live account -- there is no capture to refund against, so a refund is
      // owed rather than made, and refundIds has been permanently empty since
      // the PayPal refund calls went on 2026-10-16. The field announced a
      // refund that by design never happens here.
      //
      // So nothing is written: the record keeps payment_status "paid", which
      // is true. The guest paid, the booking is cancelled, and what is owed
      // back is carried by manualRefunds on the notification and by
      // MANUAL_REFUND_REF on the ledger rows -- both of which name an amount,
      // where this field could only ever imply one.
      //
      // The same correction /deposit/refund already made, for the same reason
      // (see the note further down this file): returning a deposit stopped
      // writing "refunded" onto a stay that had been paid in full.
      //
      // The honest third value, "refund_pending", does not exist on the
      // Transactions picklist -- its options are paid / pending / refunded /
      // failed, and "pending" there means unpaid, so writing it would make a
      // paid booking read as unpaid. Adding the option is a GHL schema change
      // on each account, not a Worker one. Until it exists, a cancelled
      // booking with money owed is "paid" + "cancelled", and the notification
      // is what tells a person to move the money.
      const props = { booking_status: "cancelled" };
      if (pit) await updateObjectRecord(pit, snapshot.locationId, "custom_objects.transactions", transactionId, props);
    }
  } catch (err) {
    console.error(`Cancellation ledger sync failed for ${snapshot.bookingId}: ${err.message}`);
    snapshot.cancellationSyncFailed = true;
    snapshot.cancellationSyncError = err.message;
    await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
  }

  // What the manager has to DO, not just what happened.
  //
  // On the ghl_invoice gateway there is no capture to refund against, so every
  // refund is issued by hand -- by design, and GHL's own native cancellation
  // keeps it that way on purpose. Which means a cancellation is not finished
  // when this fires; it is finished when a person has moved the money.
  //
  // manualRefunds only ever existed on the HTTP response, and nothing reads
  // that: this notify is a separate outbound POST to GHL's inbound webhook. So
  // a notification workflow could say a booking was cancelled and could not say
  // the guest is owed 132.50, which is the only part anyone has to act on.
  if (notify) await notifyAndRecord(env, snapshot, tenant.ghlCancellationUrl, cancellationNotifyPayload({
    bookingId: snapshot.bookingId,
    contactId: snapshot.ghlContactId,
    email: snapshot.guest?.email,
    guestName: snapshot.guest?.name,
    paid: true,
    tier: calc.tier,
    chargePct: String(Math.round(calc.chargePct * 100)),
    chargeTotal: calc.charge,
    refundTotal: calc.totalRefund,
    depositRefund: calc.depositRefund,
    manualRefunds,
    refundFailed: refundFailures.length > 0,
    checkIn: snapshot.stay.checkIn,
    checkOut: snapshot.stay.checkOut,
    propertyName: snapshot.propertyCode || tenant.brandName,
  }));

    return json({
    cancelled: true, paid: true, calculation: calc, refundIds,
    manualRefunds: manualRefunds.length ? manualRefunds : null,
    refundFailures: refundFailures.length ? refundFailures : null,
    ledgerSync: snapshot.cancellationSyncFailed ? "failed" : "ok",
    ledgerSyncError: snapshot.cancellationSyncError || null
  });
}

// ======================================================= /deposit/refund ====
export async function handleDepositRefund(request, env) {
  const ctx = await loadContext(request, env);
  if (ctx.error) return ctx.error;
  const { body, snapshot, tenant } = ctx;

  const dep = snapshot.securityDeposit;
  if (!snapshot.settled) return json({ error: "Booking was never paid" }, 400);
  if (dep.total <= 0) return json({ error: "No deposit on this booking" }, 400);
  if (["refunded", "claimed", "partial"].includes(dep.status))
    return json({ alreadyProcessed: true, status: dep.status, refundedAmount: dep.refundedAmount });

  const claim = round2(Math.max(0, Math.min(Number(body.claimAmount) || 0, dep.total)));
  const refundAmount = round2(dep.total - claim);
  // No capture is the normal case, not an error. A GHL-invoice booking records
  // captures.DEP with no captureId -- the money sits with GHL's processor, not
  // a capture of ours -- so this returned a 500 on every enrich account, which
  // is all of them. Luminara is the one that feels it: Worker-sized deposits,
  // on enrich, and an account holder submitting this form to find out what is
  // owed back.
  //
  // So the refund is computed and recorded either way. Where there IS a capture
  // (legacy checkout bookings) it is still issued automatically; where there is
  // not, it is marked for a person to pay, exactly as a cancellation does.
  // Always recorded, never issued. The capture branch went with the PayPal
  // checkout on 2026-10-16; before that this endpoint required a capture id and
  // returned 500 without one, which is every GHL-invoice booking.
  const refundId = null;
  const manualRefund = refundAmount > 0;

  const status = claim === 0 ? "refunded" : (refundAmount > 0 ? "partial" : "claimed");
  snapshot.securityDeposit.status = status;
  snapshot.securityDeposit.refundedAmount = refundAmount;
  snapshot.securityDeposit.claimAmount = claim;
  await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));

  // ---- D1 + GHL ledger ----
  // The refund itself is a liability clearing (the deposit was never counted
  // as income). A retained damage claim IS new income -- attributed to the
  // owner, since property damage compensation is the owner's, not the
  // manager's, in every profile this worker has seen. Revisit if a tenant
  // ever needs the manager to receive damage claims instead.
  try {
    const rows = [];
    if (refundId || manualRefund) rows.push({
      recipient: "guest", category: "liability", entry_type: "deposit_refund_inspection",
      amount: refundAmount, reference: refundId || MANUAL_REFUND_REF, source: "deposit_refund",
      description: "Security deposit returned after inspection"
        + (manualRefund ? MANUAL_SUFFIX : "")
    });
    if (claim > 0) rows.push({
      recipient: "owner", category: "income", entry_type: "deposit_claim_retained",
      amount: claim, reference: "deposit_claim", source: "deposit_refund",
      description: `Damage claim retained. ${body.reason || ""}`.trim()
    });

    if (rows.length) {
      const result = await writeAndSyncRows(env, tenant, snapshot, rows);
      if (!result.d1.ok) console.error(`Deposit refund D1 write failed for ${snapshot.bookingId}: ${result.d1.reason} ${result.d1.error || ""}`);
      if (!result.ghl.ok) console.error(`Deposit refund GHL sync failed for ${snapshot.bookingId}: ${result.ghl.reason} ${result.ghl.error || ""}`);

      // This path had NOTHING but those two console.errors -- no flag, no
      // record, nothing persisted at all. It is also the path that writes
      // `deposit_claim_retained`, the entry type that puts a kept deposit into
      // gross. A silent failure here is money the owner is owed that never
      // reaches a statement, with no trace of why.
      recordGhlSync(snapshot, result, new Date().toISOString(), rows);
      await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));

      // The Transaction record is deliberately NOT touched here.
      //
      // This path is the security deposit being released after inspection --
      // the ordinary end of a stay that went fine. It used to write
      // payment_status: "refunded" onto the booking whenever the deposit came
      // back clean, so a completed stay, paid in full, read as refunded in the
      // CRM and on the dashboard. Two different moneys: the guest's deposit is
      // not the booking's revenue, and returning one says nothing about the
      // other.
      //
      // The deposit's own status lives on the snapshot (securityDeposit.status)
      // and in the ledger rows written just above.
    }
  } catch (err) {
    console.error(`Deposit refund ledger sync failed for ${snapshot.bookingId}:`, err.message);
  }

  await notifyAndRecord(env, snapshot, tenant.ghlDepositRefundUrl, depositRefundNotifyPayload({
    bookingId: snapshot.bookingId,
    contactId: snapshot.ghlContactId,
    email: snapshot.guest?.email,
    refundAmount, claim, status,
    manualRefund,
    propertyName: snapshot.propertyCode || tenant.brandName
  }));

  return json({ processed: true, status, refundAmount, claimAmount: claim, refundId, manualRefund });
}
