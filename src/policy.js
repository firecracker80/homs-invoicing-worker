// policy.js -- guest-facing money policy per tenant (decided 2026-09-16).
//
// Default is guest-friendly: GHL's native Security Deposit collects the
// deposit (the Worker adds none), and cancellation keeps only what the
// tenant's own cancellationPolicy says -- nothing if it has none.
//
// Luminara's graduated model (deposit sized up to a full stay's rent, rent
// retained on cancellation by notice period) is kept, but only for a tenant
// that explicitly carries depositPolicy: "tiered_legacy". It is the exception
// a client asks for, never the default for new ones.
//
// Native cancellationPolicy (tenant KV), all fractions of rent:
//   { tiers: [{ underHours: 24, chargePct: 0.5 }, { underHours: 120, chargePct: 0.2 }],
//     checkedInChargePct: 1 }
// A cancellation `underHours` before check-in is charged at the first tier it
// falls under; outside every tier it is a full rent refund.

export const LEGACY_POLICY = "tiered_legacy";

export function isLegacyPolicy(tenant) {
  return tenant?.depositPolicy === LEGACY_POLICY;
}

export function depositConfigFor(tenant) {
  return isLegacyPolicy(tenant) ? (tenant.deposit || { rule: "tiered" }) : { rule: "disabled" };
}

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1 ? Math.min(n / 100, 1) : n; // "50" and 0.5 both mean half
}

export function nativeCancellationPolicy(tenant) {
  const p = tenant?.cancellationPolicy || {};
  const tiers = (Array.isArray(p.tiers) ? p.tiers : [])
    .map(t => {
      const tier = { underHours: Number(t?.underHours), chargePct: pct(t?.chargePct) };
      // A nights tier keeps whole nights, not a share of the rent. Both shapes
      // live in the same list; whichever fields are present decide the maths.
      const nights = Number(t?.nights);
      if (Number.isFinite(nights) && nights > 0) {
        tier.nights = nights;
        tier.remainderPct = pct(t?.remainderPct);
        delete tier.chargePct;
      }
      return tier;
    })
    .filter(t => Number.isFinite(t.underHours) && t.underHours > 0)
    .sort((a, b) => a.underHours - b.underHours);
  const out = { tiers, checkedInChargePct: pct(p.checkedInChargePct), grace: graceOf(p.grace) };
  // Carried through explicitly, for the reason the comment below already gives
  // about exceptionRefundsCleaning: this function REBUILDS the policy, so
  // anything it does not name is dropped between the parser and the money. A
  // dropped `kind` would turn every custom policy back into the silent 100%
  // refund this stamp exists to stop.
  //
  // Defaulted by SHAPE, not by assuming structured, for a tenant stored before
  // the stamp existed: a stored policy with no rules in it and no kind is the
  // old silent case, and reading it as structured is what gave the full refund.
  if (p.kind) out.kind = p.kind;
  else if (!tiers.length && !pct(p.checkedInChargePct) && !graceOf(p.grace)
           && !(p.bands && Object.keys(p.bands).length)) out.kind = "none";
  if (p.customText) out.customText = p.customText;
  // Carried through as stored. parseBandLine normalised them at provisioning
  // time and there is nothing to re-derive here; re-deriving would be a second
  // implementation of the same rules, free to disagree with the first.
  if (p.bands && Object.keys(p.bands).length) out.bands = p.bands;
  // Tri-state and carried through deliberately: true refunds the cleaning fee
  // on a documented exception after check-in, false keeps it, and undefined
  // means the client never said -- which calcCancellation reports rather than
  // deciding silently. A missing field here is why parsing the clause was not
  // enough: this function REBUILDS the policy, so anything it does not name is
  // dropped between the parser and the money.
  if (typeof p.exceptionRefundsCleaning === "boolean") {
    out.exceptionRefundsCleaning = p.exceptionRefundsCleaning;
  }
  return out;
}

// A grace window only counts if both halves are real numbers -- a half-written
// one would hand back a full refund on a booking that should be charged.
// Zero is an ANSWER, not a missing value (2026-12-08). An owner who states a
// 0-hour grace window on long stays has DECLINED one; returning null here made
// the band fall back to the sentence's 24h instead, handing them a grace period
// they had just turned down. A negative or unreadable figure is still nothing.
function graceOf(g) {
  const within = Number(g?.withinHoursOfBooking);
  const lead = Number(g?.minHoursBeforeCheckIn);
  if (!Number.isFinite(within) || within < 0) return null;
  return { withinHoursOfBooking: within, minHoursBeforeCheckIn: Number.isFinite(lead) && lead > 0 ? lead : 0 };
}

// GHL form answers arrive as human text. true = yes, false = no, null = unknown.
// A checkbox/radio field can also come through as a list: ["No"], or the
// JSON text '["No"]' when a merge tag renders it. One answer is read as that
// answer; more than one is unknown.
export function yesNo(v) {
  let x = v;
  if (typeof x === "string" && /^\s*\[/.test(x)) { try { x = JSON.parse(x); } catch { /* leave as text */ } }
  if (Array.isArray(x)) { if (x.length !== 1) return null; x = x[0]; }
  const s = String(x ?? "").trim().toLowerCase();
  if (["yes", "y", "si", "sí", "true", "1", "on"].includes(s)) return true;
  if (["no", "n", "false", "0", "off"].includes(s)) return false;
  return null;
}

// GHL custom value "WCancellation Policy" -> cancellationPolicy.
// Plain text, one rule per comma: how close to check-in, then the share of
// rent kept. Blank or "none" = full refund.
//   "24h 50%, 5d 20%, check-in 100%"
//   = under 24 hours keep 50%, under 5 days keep 20%, after check-in keep 100%
// Spanish works too: "24h 50%, 5 dias 20%, llegada 100%".
// Airbnb's five standard policies, written in this format. Yari's clients list
// on Airbnb and their guests already understand these terms, so HOMS matches
// them rather than approximating one.
//
// Source: airbnb.com/help/article/475, read 2026-09-25. These decide real
// refunds, so re-read it before changing a number here.
//   Flexible  full refund up to 24h before check-in; after that the host keeps
//             the nights spent plus one more.
//   Moderate  full refund up to 5 days before; after that, nights spent plus
//             one more, plus 50% of the nights that go unused.
//   Limited   full refund up to 14 days before; 50% from 7 to 14 days; nothing
//             inside 7 days. (Airbnb: bookings from 1 Oct 2025 onward.)
//   Firm      as Limited, but the full-refund window is 30 days.
//   Strict    no full-refund window at all: 50% until 7 days before, nothing
//             inside 7. Invitation-only on Airbnb, offered here to any client.
//   Grace     every standard policy: full refund within 24h of BOOKING, as long
//             as check-in is still 7+ days away.
//
// Two deliberate departures from Airbnb, both pre-dating this table:
//   - after check-in HOMS keeps 100%, where Airbnb pro-rates the nights left.
//     That is the existing HOMS rule (checkedInChargePct) and every client so
//     far has wanted it; changing it is a client decision, not a policy one.
//   - Strict here carries the same 24h/7d grace as the others, because Airbnb
//     does not publish a separate one for an invitation-only policy.
//
// A night is not a percentage: one night of a ten-night stay is 10%, of a
// one-night stay it is 100%. That is why the format had to grow -- writing
// Flexible as "keep 100% inside 24h" would take seven times too much from a
// week-long booking.
// No long-stay bands in the presets. Yari 2026-12-04, after Scout researched
// Dominican law: the only duration line in it is Ley 85-25 Art. 2(4) (rent law,
// promulgated 14 Aug 2025), which excludes tourist rentals of "no mayor de
// noventa dias" from that law. It is a carve-out boundary, not a rental
// taxonomy -- DR law names no mid-term category and says nothing at all about
// 91-364 nights. The 28-89 and 90+ thresholds that shipped earlier on 12-04
// were US convention, taken from the policy-change plan; nobody had checked
// whether DR law said anything before they went in.
//
// So a preset prices SHORT stays only, and anything past 90 nights is the
// client's own decision, carried on their own sentence.
//
// The band MECHANIC is untouched: bandFor(), bandNightsFromSnapshot(), the
// parser and the floor-at-booking rule all still work, and an account that
// writes its own band line still gets it. What is gone is the DEFAULT, because
// a default threshold is a policy claim about a jurisdiction and this file is
// not where that claim belongs.
//
// What removing them actually does, measured -- NOT "long stays go unpriced".
// A long stay falls through to the short-stay ladder, which was never designed
// for one, and the result is wrong in opposite directions by preset. On a
// 400-night $40,000 booking cancelled 10 days out:
//
//   flexible, moderate   keep $0       (the ladder has no tier that far out)
//   limited, firm        keep $20,000  (50% -- HARSHER than the band's $8,000)
//   strict               keep $20,000  at any distance up to 10 years
//
// Both ends are accidents of a ladder meant for a week-long booking, not a
// decision anybody made. The strict row is the shape Ley 358-05 Art. 83 is
// written for -- clauses favouring the provider "excesiva o
// desproporcionadamente" are void. Pinned in test-presets-short-stay-only.mjs
// so any future preset edit shows these numbers moving.
//
// Open with Yari 2026-12-04: "the client decides past 90 nights" has no
// mechanism yet, only this accidental default. Options put to her are a hold
// (refuse to auto-price a stay the policy does not cover) or a provisioning
// requirement (a client taking long stays must configure a band line).
export const AIRBNB_POLICIES = {
  flexible: "grace 24h/7d, 24h 1n, check-in 100%",
  moderate: "grace 24h/7d, 5d 1n+50%, check-in 100%",
  limited:  "grace 24h/7d, 7d 100%, 14d 50%, check-in 100%",
  firm:     "grace 24h/7d, 7d 100%, 30d 50%, check-in 100%",
  strict:   "grace 24h/7d, 7d 100%, 3650d 50%, check-in 100%",
};

// ---- stay-length bands ------------------------------------------------------
//
// How a band LINE is written. No preset ships one (see AIRBNB_POLICIES above,
// Yari 2026-12-04) -- these are the rules for a band an ACCOUNT configures on
// its own sentence. The BANDS are policy; the THRESHOLDS are configuration and
// must never be literals in this file -- they are read off the client's own
// policy sentence, which is why the band line carries them. The 28/90 figures
// in the examples below are illustration, not a recommended threshold: DR law
// supplies only the 90-day tourist carve-out of Ley 85-25 Art. 2(4) and names
// no mid-term category at all.
//
// One custom value, one band per LINE. A second custom value would fail
// blank-and-silent on a cloned account, which is the shape that has cost this
// system the most (wmanager_notification_email, the four webhook URLs); a
// malformed line lands in `unparsed`, where somebody can see it. And a single
// SENTENCE holding three bands is something no human gets right twice, which
// was the whole argument for keeping it human-writable.
//
//   grace 24h/7d, 5d 1n+50%, check-in 100%
//   longterm 28n+: grace 48h/7d, 30d spent+20%, notice 30n
//
// ONE band kind: `longterm`. The mid-term kind was removed 2026-12-04 and a
// line beginning "midterm" no longer parses -- it lands in `unparsed`. A
// bounded band is still possible, as `longterm 28-89n: ...`.
//
// The shape above is the one Yari chose on 2026-12-04, in her terms: free
// outside 30 days; inside 30 days the client keeps 20% of the nights not used;
// once the stay has begun the guest gives 30 nights' notice and pays through
// it, with the unused remainder refunded. 48 hours to undo the booking
// outright, against 24 on a short stay, because "24 hrs is kinda tight" on a
// commitment that size.
//
//   30d 30n     under 30 days' notice, keep 30 nights (capped at the stay)
//   notice 30n  once checked in, keep the nights spent plus 30 more
//
// longterm is a PENALTY PERCENTAGE, not a tier ladder, and the percentage is
// set by each client with no default in code (Yari, 2026-12-03). Kept = the
// nights already spent, plus the penalty share of the rent not yet used. The
// same formula either side of check-in, because before check-in the nights
// spent are zero and it collapses to "penalty% of the whole rent" on its own.
//
//   spent+20%   keep the nights spent, plus 20% of what is left
//
// WARNING, measured 2026-12-08: in the windowed form above -- "30d spent+20%"
// -- the `spent+` token is INERT. The penalty matcher is anchored (^spent...$),
// so a part carrying a window never reaches it; the part falls through to the
// generic matcher and becomes an ordinary tier, {underHours: 720, chargePct:
// 0.20}. "30d spent+20%" and "30d 20%" parse identically.
//
// That tier is what actually implements the shape Yari described: free outside
// 30 days, 20% inside it. Do NOT "fix" the matcher to accept a leading window.
// bandTier's `if (band.penalty)` returns WITHOUT consulting hoursUntil, so a
// parsed penalty prices 20% at any distance from check-in -- including a
// cancellation a year out, which is the opposite of "free outside 30 days".
// Making the token work would silently delete the free window from every
// long-stay account.
//
// An unwindowed "spent+20%" on its own still parses as a penalty and still
// behaves that way, by design: an account that genuinely wants one formula at
// every distance states it without a window.
const BAND_LINE = /^\s*(longterm)\s+(\d+)\s*(?:-\s*(\d+)\s*)?n\s*(\+)?\s*:\s*(.+)$/i;

function parseBandLine(line) {
  const m = line.match(BAND_LINE);
  if (!m) return null;
  const [, kind, minRaw, maxRaw, plus, rest] = m;
  const band = {
    minNights: Number(minRaw),
    // A closed range needs its top; "90n+" is open-ended and carries none.
    maxNights: maxRaw ? Number(maxRaw) : (plus ? null : Number(minRaw)),
    tiers: [],
    noticeNights: null,
    penalty: null,
    checkedInChargePct: null,
    // A band may set its OWN grace window. Yari 2026-12-04: "you can use a
    // 48hrs grace period for 28+days, 24 hrs is kinda tight" -- a month-long
    // booking is a bigger commitment than a weekend and deserves longer to
    // undo. null means the band does not override, and the sentence-level
    // grace carries into it, which is what every band did before today.
    //
    // This file's own comment claimed bands could already do this. They could
    // not: "grace 48h/7d" inside a band line landed in `unparsed`. Found by
    // testing it rather than trusting the comment, 2026-12-04.
    grace: null,
    unparsed: [],
  };

  for (const part of rest.split(/[,;]+/).map((x) => x.trim()).filter(Boolean)) {
    // "grace 48h/7d" -- this band's own grace window. Checked FIRST: it
    // carries two durations and a slash, and the generic window matcher below
    // would otherwise read the 48h as a tier window and silently price it as
    // one. Same shape as the sentence-level clause, deliberately.
    const bg = part.match(/^grace\s+(\d+(?:\.\d+)?)\s*([a-z]+)\s*\/\s*(\d+(?:\.\d+)?)\s*([a-z]+)$/i);
    if (bg) {
      band.grace = graceOf({
        withinHoursOfBooking: hoursOf(bg[1], bg[2]),
        minHoursBeforeCheckIn: hoursOf(bg[3], bg[4]),
      });
      continue;
    }

    // "spent+20%" -- the long-term penalty. Checked first because it carries a
    // share and would otherwise be read as a bare percentage.
    const spent = part.match(/^spent\s*\+\s*(\d+(?:\.\d+)?)\s*%$/i);
    if (spent) { band.penalty = { spent: true, remainderPct: pct(spent[1]) }; continue; }

    // "notice 30n" -- the nights paid through once the guest has checked in.
    const notice = part.match(/^notice\s+(\d+)\s*(?:n|nights?|noches?)$/i);
    if (notice) { band.noticeNights = Number(notice[1]); continue; }

    const share = part.match(/(\d+(?:\.\d+)?)\s*%/);
    const nights = part.match(/(\d+)\s*(?:n|nights?|noches?)\b/i);
    const window = part.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hora|horas|hour|hours|d|dia|dias|día|días|day|days)\b/i);

    if (share && /check.?in|llegada|entrada/i.test(part) && !window) {
      band.checkedInChargePct = pct(share[1]);
    } else if (nights && window) {
      band.tiers.push({
        underHours: hoursOf(window[1], window[2]),
        nights: Number(nights[1]),
        remainderPct: share ? pct(share[1]) : 0,
      });
    } else if (share && window) {
      band.tiers.push({ underHours: hoursOf(window[1], window[2]), chargePct: pct(share[1]) });
    } else {
      band.unparsed.push(part);
    }
  }
  band.tiers.sort((a, b) => a.underHours - b.underHours);
  return { kind: kind.toLowerCase(), band };
}

// Which band a stay of this many nights falls in, or null for a short stay.
//
// Longest band first: a 120-night stay matches longterm, and must not be caught
// by a midterm band somebody wrote with a careless upper bound. Returns null
// when nothing matches, which is what keeps every account with no bands
// configured behaving exactly as it does today.
// ---- the guest-facing note -------------------------------------------------
//
// Yari 2026-12-04: every booking carries a note saying which cancellation
// policy was in play when it was made. Built from the PARSED policy, never
// from the client's raw sentence -- the sentence is an internal format and a
// client could put anything in it, so it is not shown to a guest.
//
// Frozen onto the booking at confirmation (booking-composer.js). If this
// wording is ever improved, an existing booking keeps the words its guest was
// actually shown, which is the point of the note: Ley 358-05 Art. 75 binds the
// provider to the terms "convenidos", and Art. 82 reads an ambiguous clause in
// the consumer's favour, so what the guest saw is the thing that matters.
//
// es-DO for Spanish accounts. Never a mix of the two in one sentence.
const NOTE_TEXT = {
  en: {
    // NOT "a full refund". Found by Cadence 2026-12-04 and confirmed by
    // measurement: inside grace a 7,022 booking returns 6,650, because the
    // processing fee is retained in every tier (feeRetained). "Full refund"
    // was both a phrase Yari has banned from guest-facing copy and factually
    // untrue. This states what is CHARGED, which the note can always promise
    // accurately without knowing the fee.
    grace: (h) => "Cancel within " + h + " hours of confirmation and the stay is not charged.",
    graceMin: (d) => " Applies when you confirm at least " + d + " days before check-in.",
    freeUntil: (d) => "Free cancellation until " + d + " days before check-in.",
    pctInside: (p) => " After that, " + p + "% of the nights not used is kept.",
    noticeAfter: (n) => " Once the stay has begun, " + n + " nights' notice is required.",
    checkedIn: "After check-in the stay is charged in full.",
    longStayFrom: (n) => "For stays of " + n + " nights or more: ",
    // Stated only when the booking actually carries one, so an account with no
    // processing fee is not told about a fee it does not charge.
    fee: "The processing fee is not refunded.",
    none: "No cancellation terms are recorded for this booking.",
  },
  es: {
    grace: (h) => "Cancela dentro de " + h + " horas de la confirmación y no se cobra la estadía.",
    graceMin: (d) => " Aplica si confirmas al menos " + d + " días antes de la llegada.",
    freeUntil: (d) => "Cancelación gratis hasta " + d + " días antes de la llegada.",
    pctInside: (p) => " Después de eso se retiene el " + p + "% de las noches no usadas.",
    noticeAfter: (n) => " Una vez iniciada la estadía se requiere aviso de " + n + " noches.",
    checkedIn: "Después de la llegada se cobra la estadía completa.",
    longStayFrom: (n) => "Para estadías de " + n + " noches o más: ",
    fee: "La comisión de procesamiento no se reembolsa.",
    none: "Esta reserva no tiene términos de cancelación registrados.",
  },
};

/**
 * A short guest-readable description of a parsed cancellation policy.
 *
 * Deliberately describes only what this system will actually DO -- the grace
 * window, the long-stay rule, and the after-check-in charge. It makes no
 * promise about a guest's statutory rights, because whether Ley 358-05 Art. 62
 * (three business days on a distance sale) reaches a lodging booking is
 * undetermined and not ours to assert.
 *
 * @param {object|null} policy  a parsed policy (parseCancellationPolicy)
 * @param {string} locale       "es-DO", "en-US", or anything starting es/en
 * @param {number|null} nights  the stay length, so only the band that applies
 *                              is described. Omit to describe the band anyway.
 * @param {object} opts          hasProcessingFee: the booking carries a
 *                               processing fee, which is never refunded in any
 *                               tier. Stated only when true, so an account
 *                               that charges none says nothing about one.
 */
export function describeCancellationPolicy(policy, locale = "en-US", nights = null, opts = {}) {
  const t = NOTE_TEXT[/^es/i.test(String(locale)) ? "es" : "en"];
  if (!policy) return t.none;

  // A CUSTOM POLICY IS SHOWN, NOT SUMMARISED. The grammar could not price it,
  // so there is nothing to generate a sentence from -- and the one thing we
  // must not do is print t.none ("No cancellation terms are recorded for this
  // booking") over the top of terms the owner did write. That was the measured
  // defect: the guest was told nothing was recorded while the owner's words
  // sat in `unparsed`.
  //
  // The owner's text is passed through verbatim. No translation: it is their
  // wording, and a paraphrase of a refund term is a different term.
  if (policy.kind === "custom" && policy.customText) {
    return opts.hasProcessingFee ? `${policy.customText} ${t.fee}` : policy.customText;
  }

  const parts = [];

  // Only the band that would actually apply, when the stay length is known.
  const band = nights == null
    ? (policy.bands?.longterm ?? null)
    : bandFor(policy, nights);

  // A band's own grace replaces the sentence-level one for that stay, so the
  // note must state the window the guest would ACTUALLY get -- 48 hours on a
  // long stay, not the 24 the sentence opens with.
  const grace = band?.grace ?? policy.grace;
  if (grace?.withinHoursOfBooking) {
    let g = t.grace(grace.withinHoursOfBooking);
    const minH = grace.minHoursBeforeCheckIn;
    if (minH) g += t.graceMin(Math.round(minH / 24));
    parts.push(g);
  }

  if (band) {
    let b = t.longStayFrom(band.minNights);
    const tier = band.tiers?.[0];
    if (tier?.underHours) {
      b += t.freeUntil(Math.round(tier.underHours / 24));
      const keptPct = tier.chargePct ?? band.penalty?.remainderPct ?? null;
      if (keptPct != null) b += t.pctInside(Math.round(keptPct * 100));
    } else if (band.penalty?.remainderPct != null) {
      b += t.pctInside(Math.round(band.penalty.remainderPct * 100)).trim();
    }
    if (band.noticeNights) b += t.noticeAfter(band.noticeNights);
    parts.push(b);
  }

  if (policy.checkedInChargePct === 1 && !band?.noticeNights) parts.push(t.checkedIn);

  // Last, because it qualifies everything above it.
  if (opts.hasProcessingFee) parts.push(t.fee);

  return parts.length ? parts.join(" ") : t.none;
}

export function bandFor(policy, nights) {
  const n = Number(nights);
  if (!Number.isFinite(n) || n <= 0) return null;
  // ONE band. Yari 2026-12-04: the mid-term kind is gone, because DR law has
  // no mid-term category to model (Ley 85-25 Art. 2(4) supplies a 90-day
  // tourist carve-out and nothing else) and the chosen shape uses a single
  // long-stay rule from 28 nights. `longterm` still accepts a closed range,
  // so an account wanting a bounded band can still state one.
  //
  // A sentence that still says "midterm ..." no longer parses as a band and
  // lands in `unparsed`, where somebody can see it -- which is the right
  // failure, and pinned by test-stay-length-bands.mjs.
  const b = policy?.bands?.longterm;
  if (!b) return null;
  if (n < b.minNights) return null;
  if (b.maxNights != null && n > b.maxNights) return null;
  return { kind: "longterm", ...b };
}

const hoursOf = (n, unit) => (/^h/i.test(unit) ? Number(n) : Number(n) * 24);

// The client picks a name in the workbook, not a formula. Spanish names count
// because the first clients are in the DR. Anything else is read as a written
// rule, and if that fails it lands in unparsed rather than being guessed at.
export const POLICY_ALIASES = {
  flexible: "flexible", flexibles: "flexible",
  moderate: "moderate", moderada: "moderate", moderado: "moderate",
  limited: "limited", limitada: "limited", limitado: "limited",
  firm: "firm", firme: "firm",
  strict: "strict", estricta: "strict", estricto: "strict",

  // The names approved 2026-12-03 (see POLICY_LABELS). ADDED, never swapped in:
  // every workbook already filled in says "Moderate" or "Moderada", and those
  // rows have to keep resolving to the same sentence or a client's configured
  // policy silently becomes needs_review.
  abierta: "flexible", abierto: "flexible", open: "flexible",
  equilibrada: "moderate", equilibrado: "moderate", balanced: "moderate",
  compartida: "limited", compartido: "limited", shared: "limited",
  protegida: "firm", protegido: "firm", protected: "firm",
  fija: "strict", fijo: "strict", fixed: "strict",
};

// What a client READS when choosing a policy. Confirmed by Yari 2026-12-03:
// Spanish hers, English confirmed the same day.
//
// Three things these are deliberately not:
//   - not keys. The keys stay flexible/moderate/limited/firm/strict, because
//     they are what AIRBNB_POLICIES, CANCELLATION_PRESETS and every stored
//     sentence are keyed by. Renaming them would orphan existing accounts.
//   - not stored. A policy is stored as its sentence; the label never persists.
//   - not guest-facing. A guest sees the refund, not the policy's name.
//
// Each locale is its own object, kept pure: never "Mensual plan" or
// "Monthly plazo". A label that mixes languages reads as a mistake to both.
export const POLICY_LABELS = {
  es: {
    flexible: "Abierta", moderate: "Equilibrada", limited: "Compartida",
    firm: "Protegida", strict: "Fija", longterm: "Largo plazo",
  },
  en: {
    flexible: "Open", moderate: "Balanced", limited: "Shared",
    firm: "Protected", strict: "Fixed", longterm: "Long stay",
  },
};

// `locale` follows the client's platform language, the way every other piece of
// outgoing copy does. An unknown locale falls back to English rather than
// returning the raw key, and an unknown key returns null so a caller shows
// nothing instead of showing "longterm" to a client.
export function policyLabel(key, locale = "en") {
  const set = POLICY_LABELS[String(locale).slice(0, 2).toLowerCase()] || POLICY_LABELS.en;
  return set[key] || null;
}

export function airbnbPolicyKey(text) {
  // "Moderada (5 días)" and "moderate" are the same answer. Anything in
  // brackets is the client's own note, so it is dropped before matching.
  const k = normName(String(text ?? "").split("(")[0]);
  return POLICY_ALIASES[k] || null;
}

export function parseCancellationPolicy(text) {
  const tiers = [];
  let checkedInChargePct = 0;
  // null = the client has not stated a rule. See the exception clause below.
  let exceptionRefundsCleaning = null;
  let grace = null;
  const unparsed = [];
  let raw = String(text ?? "").trim();
  // THREE STATES, STORED NOT INFERRED (2026-12-08).
  //
  // Until now the only signal was "did any tier parse", and downstream code
  // read empty tiers as "no restrictions" -- so an owner who wrote their terms
  // in their own words got a silent 100% refund at any time, mid-stay
  // included, and the guest was told no terms were recorded.
  //
  // Once a prose policy is legitimate, "nothing parsed" stops being an alarm
  // and becomes an expected state, and nothing can tell these apart any more:
  //
  //   none        blank, or an explicit "none"/"ninguna". A real instruction:
  //               refund everything. provision.js marks it blankIsMeaningful.
  //   custom      the owner wrote terms the grammar cannot price. The Worker
  //               never has to UNDERSTAND them -- only store them, show them,
  //               and take the manager's number (HOMS Doesn't Set Policy).
  //   structured  at least one rule parsed, so the Worker can price it.
  //
  // So the kind is recorded HERE, at the one moment something knows, and every
  // consumer reads the stamp instead of re-deriving it from tiers.length.
  if (!raw || /^(none|ninguna|no)$/i.test(raw)) {
    return { kind: "none", tiers, checkedInChargePct, grace, unparsed, exceptionRefundsCleaning };
  }

  // Band lines come out BEFORE anything else, and that order is load-bearing.
  // The short-stay parser splits on commas, so a band left in place has its
  // clauses scattered across the short-stay tiers -- and it still parses. Left
  // in, "midterm 28-89n: 30d 30n" was read as a short-stay tier keeping 89
  // nights under 30 days, which is a wrong refund that raises nothing.
  const bands = {};

  // Pulling the band lines out of a sentence, used TWICE: once on what the
  // account stored, and again on the preset sentence a policy NAME expands to.
  // Returns whatever was not a band line.
  //
  // A newline OR a pipe separates lines. The pipe is not decoration: an
  // account's policy lives in the GHL custom value wcancellation_policy, a
  // single-line field in the GHL UI, so a sentence that NEEDS a newline to
  // carry a band could not be stored there at all. Newlines keep working, for
  // sentences written in a file or pasted into this repo's tests.
  //
  // `keep` is why this is a function and not a loop written out twice. The
  // account's OWN band lines are read first and must win: a client who writes
  // "Moderate | longterm 28n+: 15d 10n" gets the short-stay ladder of the
  // Balanced preset and their own long-stay rule. Since 2026-12-04 no preset
  // carries a band of its own, so there is nothing of the preset's to lose --
  // but the precedence still matters for a sentence that names a preset and
  // overrides it, which is the shape the dashboard will compose.
  const takeBandLines = (text) => {
    const rest = [];
    for (const line of String(text ?? "").split(/[\n|]+/).map((l) => l.trim()).filter(Boolean)) {
      const parsed = parseBandLine(line);
      if (!parsed) { rest.push(line); continue; }
      if (bands[parsed.kind]) continue;          // already stated; first one wins
      // Surfaced on the whole policy rather than buried on the band, so
      // `unparsed` stays the single place to look for anything unreadable.
      for (const u of parsed.band.unparsed) unparsed.push(`${parsed.kind}: ${u}`);
      delete parsed.band.unparsed;
      bands[parsed.kind] = parsed.band;
    }
    return rest.join(", ");
  };

  // Band lines come out BEFORE anything else, and that order is load-bearing.
  // The short-stay parser splits on commas, so a band left in place has its
  // clauses scattered across the short-stay tiers -- and it still parses. Left
  // in, "midterm 28-89n: 30d 30n" was read as a short-stay tier keeping 89
  // nights under 30 days, which is a wrong refund that raises nothing.
  raw = takeBandLines(raw);

  // Resolved after the bands are removed, so "Moderate" carrying its own band
  // lines still expands to the Moderate sentence instead of failing to match.
  const named = airbnbPolicyKey(raw);
  // The preset sentences carry band lines of their own (AIRBNB_POLICIES), and
  // they are inside the expansion, so they have to be taken out here too --
  // the first pass only ever saw the NAME. Missing this read every preset's
  // bands as short-stay tiers: a 28-89 line became "keep 89 nights inside 30
  // days", and the account silently had no long-stay rules at all.
  if (named) raw = takeBandLines(AIRBNB_POLICIES[named]);

  // Attached only when there is one. An empty object on every policy would be
  // a key that is always present and therefore says nothing, and it would
  // change the shape every existing caller already compares against.
  const withBands = (out) => (Object.keys(bands).length ? { ...out, bands } : out);

  for (const part of raw.split(/[,;\n]+/).map(p => p.trim()).filter(Boolean)) {
    // "exception refunds cleaning" / "exception keeps cleaning" -- what a
    // DOCUMENTED EXCEPTION (override: full_refund) does with the cleaning fee
    // when the guest has already checked in.
    //
    // Yari, 2026-12-03, after Cadence found the code was deciding this for
    // everybody: "exceptions after check-in cleaning fee we will leave it up
    // to the client." So it is stated HERE, beside the client's other refund
    // rules, rather than hard-coded or hidden in a separate config field.
    //
    // Unstated stays unstated -- null, not false. The default lives in
    // cancellation.js where it can report that it WAS a default; a false here
    // would be indistinguishable from a client who chose to keep the fee.
    const exc = part.match(
      /^exceptions?\s+(refunds?|keeps?|retains?)\s+(?:the\s+)?(?:cleaning|limpieza)(?:\s+fee)?$/i);
    if (exc) {
      exceptionRefundsCleaning = /^refund/i.test(exc[1]);
      continue;
    }

    // "grace 24h/7d" -- full refund within 24h of booking, as long as check-in
    // is still 7+ days away. Only ever one, and it beats every tier.
    const g = part.match(/^grace\s+(\d+(?:\.\d+)?)\s*([a-z]+)\s*\/\s*(\d+(?:\.\d+)?)\s*([a-z]+)$/i);
    if (g) {
      grace = { withinHoursOfBooking: hoursOf(g[1], g[2]), minHoursBeforeCheckIn: hoursOf(g[3], g[4]) };
      continue;
    }
    const share = part.match(/(\d+(?:\.\d+)?)\s*%/);
    const nights = part.match(/(\d+)\s*(?:n|nights?|noches?)\b/i);
    const window = part.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hora|horas|hour|hours|d|dia|dias|día|días|day|days)\b/i);
    if (share && /check.?in|llegada|entrada/i.test(part) && !window) {
      checkedInChargePct = pct(share[1]);
    } else if (nights && window) {
      // "1n" = keep one night. "1n+50%" = one night plus half of what is left.
      tiers.push({
        underHours: hoursOf(window[1], window[2]),
        nights: Number(nights[1]),
        remainderPct: share ? pct(share[1]) : 0,
      });
    } else if (share && window) {
      const n = Number(window[1]);
      tiers.push({ underHours: /^h/i.test(window[2]) ? n : n * 24, chargePct: pct(share[1]) });
    } else {
      unparsed.push(part);
    }
  }
  tiers.sort((a, b) => a.underHours - b.underHours);

  // Structured if ANY rule came out. A policy with one unreadable clause
  // alongside three good ones is still structured -- the clause lands in
  // `unparsed` where somebody can see it, which is the existing behaviour and
  // the right one. Custom means NOTHING priceable parsed and there was text,
  // which is the owner writing their own terms.
  const priced = tiers.length > 0
    || checkedInChargePct > 0
    || grace != null
    || Object.keys(bands).length > 0
    || exceptionRefundsCleaning != null;
  const kind = priced ? "structured" : "custom";
  const out = { kind, tiers, checkedInChargePct, grace, unparsed, exceptionRefundsCleaning };
  // The owner's exact words, kept verbatim so the guest can be shown the terms
  // their booking was actually made under. Only on a custom policy: on a
  // structured one the describe* text is generated from the rules, and keeping
  // a second copy of the sentence invites the two to disagree.
  if (kind === "custom") out.customText = raw;
  return withBands(out);
}

// The Pet Fee line GHL adds, by name. Clients start in the DR, so Spanish
// names count too. A bilingual name ("Pet Fee / Tarifa por mascota") matches
// on either half. A client with its own wording sets tenant.petFeeName.
// Deliberately exact (after trimming case and accents): "Limpieza de mascota"
// or "Pet cleaning" are not the pet fee and are never removed.
const PET_FEE_NAMES = new Set([
  "pet fee", "pet fees", "pet", "pets",
  "mascota", "mascotas",
  "tarifa por mascota", "tarifa de mascota", "tarifa mascota", "tarifa por mascotas", "tarifa de mascotas",
  "cargo por mascota", "cargo de mascota", "cargo mascota", "cargo por mascotas", "cargo de mascotas",
  "cuota por mascota", "cuota de mascota", "fee de mascota", "fee por mascota"
]);

const normName = s => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/\s+/g, " ").trim();

export function isPetFeeName(name, tenant) {
  const names = new Set(PET_FEE_NAMES);
  for (const extra of [].concat(tenant?.petFeeName || [])) names.add(normName(extra));
  return String(name ?? "").split(/\s*[\/|]\s*|\s+-\s+/).some(part => names.has(normName(part)));
}

// ---- Processing fee ---------------------------------------------------------
//
// The 6% recovers TWO costs, and the second one is the easy one to lose.
//
// 1. What PayPal takes. It charges its percentage on the WHOLE captured
//    amount -- rent, add-ons, cleaning, taxes and the security deposit --
//    which is why this cannot be a GHL calendar Additional Fee. Those are a
//    percentage of the service price only, so they under-recover, worst on
//    the bookings with the largest deposits. (Yari, 2026-10-13, removing the
//    native one for exactly this reason.)
//
// 2. CURRENCY EXCHANGE. Guests are invoiced in USD and the business operates
//    in the DR, so every booking loses something on the conversion. The 6%
//    absorbs that too (Yari, 2026-10-16).
//
// Which means: DO NOT set this rate by measuring PayPal's fee. A real
// sandbox capture on 2026-10-16 showed seller_receivable_breakdown.paypal_fee
// of 61.72 on a 1,754.30 gross -- 3.52%, well under the 6% charged. Read
// against reason 1 alone that looks like over-recovery by two and a half
// points, and the obvious "fix" is to cut the rate. It is not over-recovery;
// the rest is the FX spread, which no gateway field reports.
//
// Stripe is not a case here: the DR entity cannot hold a Stripe account.
export const PAYPAL_FEE_PCT = 0.06;

// The rate a booking is charged at. Three sources, in order:
//
//   1. snapshot.charges.feePct -- the rate pinned when the booking was priced.
//      Always wins, so repricing an old booking never re-rates it at today's.
//   2. tenant.processingFeePct -- what the account states.
//   3. zero.
//
// The default is zero, not 6%, and that direction is the whole point: an
// account nobody has configured must charge a guest nothing. It used to
// default to 6% in six separate copies, which is how Casa Bonita ended up
// adding a 6% line on top of GHL's own native 6% fee on INV-000031 -- a
// compounding double charge that no single file was wrong about.
export function processingFeePctFor(tenant, snapshot) {
  const pinned = snapshot?.charges?.feePct;
  if (pinned != null) return pinned;
  if (tenant?.processingFeePct != null) return tenant.processingFeePct;
  return 0;
}

// The invoice strategy a provisioned account gets.
//
// "enrich" means the guest pays a GHL invoice that the Worker adds its lines
// to. "paypal_url" is the legacy path where the Worker builds its own PayPal
// order and GHL never sees an invoice -- no native payment record, nothing for
// /reports/reconcile to match against, and none of GHL's own fee handling.
//
// Every live account is enrich and none has been on paypal_url since the GHL
// invoice path was built, yet the runtime default was paypal_url: all three
// tenants carry an explicit override to escape it, and a newly provisioned
// account that nobody thought about would quietly get the legacy path. Same
// shape as the 6% processing fee defaulting on in six copies -- the default
// was the old behaviour rather than the current one.
//
// Returns null when the account already states a strategy, so a deliberate
// paypal_url survives provisioning.
export function deriveInvoiceStrategy(provisioned, existing) {
  if (existing && existing.invoiceStrategy != null) return null;
  if (provisioned && provisioned.invoiceStrategy != null) return null;
  return {
    value: "enrich",
    reason: "guests pay a GHL invoice: the Worker enriches it rather than building its own PayPal order",
  };
}

// Provisioning-time derivation: does this account take PayPal, and therefore
// need the fee recovered?
//
// `wpaypal_client_id` is the signal, and it is the only one that is true for
// exactly the accounts that take PayPal:
//
//   - tenant.gateway is unreliable. Luminara reads "paypal" with no
//     paypalSecretName, so the clientId+secretName inference in provision.js
//     does not even reproduce it.
//   - invoiceStrategy is "enrich" on every live account, PayPal ones included,
//     so it says nothing about who moves the money.
//   - wowner_paypal_email / wmgr_paypal_email are PAYOUT addresses -- where
//     HOMS sends an owner their share -- not evidence a guest pays by PayPal.
//     Keying on those would put a 6% guest fee on an account that takes none.
//
// Returns null when the account already states a rate: a derivation must never
// overwrite something somebody set on purpose. Same discipline as the blank
// guard in provision.js, and it is what keeps YV Guest Properties' explicit 0.
export function deriveProcessingFeePct(provisioned, existing) {
  if (existing && existing.processingFeePct != null) return null;
  if (provisioned && provisioned.processingFeePct != null) return null;
  const clientId = provisioned?.paypalClientId || existing?.paypalClientId;
  return clientId
    ? { value: PAYPAL_FEE_PCT, reason: "wpaypal_client_id is set: the Worker recovers PayPal's cut of the whole captured amount, plus the USD-to-DOP exchange loss" }
    : { value: 0, reason: "no wpaypal_client_id in this account's custom values, so there is no PayPal fee to pass on" };
}
