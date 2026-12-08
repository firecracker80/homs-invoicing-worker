// portfolio-import.js -- the client's HOMS Portfolio Intake workbook, turned
// into Property records and the two account-level settings it carries.
//
// Same contract as the expense importer, for the same reason: parse returns
// rows and writes nothing; import writes only what the reviewer ticked. A
// portfolio workbook arrives once per client and sets the prices every future
// booking is calculated from, so it is the last place to guess.
//
// What it cannot do: create the rental calendars. GHL's calendar API has no
// rental type (calendarType is round_robin | event | class_booking | collective
// | service_booking | personal), and rental listings are invisible to it --
// get-calendars returns empty on an account with live listings. The listings
// stay a manual step, so this produces a checklist for them instead of
// pretending otherwise.

import { createObjectRecord, fetchAllObjectRecords, createService } from "./ghl.js";
import { readWorkbook, rowsByHeader } from "./xlsx.js";

export const PROPERTY_OBJECT = "custom_objects.properties";
export const MAX_ROWS = 500;

// Workbook column -> the live Properties object's field key. Read from
// DEMO-HOMS 2026-09-25; the object has ten fields and the workbook has 26
// columns, so most of the sheet has nowhere to go yet -- reported, never
// dropped silently.
const FIELD_MAP = {
  "Listing Name": { key: "property_name" },
  "Status": { key: "status", option: { active: "active", seasonal: "seasonal", inactive: "inactive",
    activa: "active", activo: "active", temporada: "seasonal", estacional: "seasonal",
    inactiva: "inactive", inactivo: "inactive" } },
  "Property Type": { key: "property_type", option: { apartment: "apartment", villa: "villa",
    house: "house", room: "room", other: "other",
    apartamento: "apartment", apto: "apartment", casa: "house", habitacion: "room",
    cuarto: "room", otro: "other", otra: "other" } },
  "Full Address": { key: "address" },
  "Max Occupancy": { key: "max_occupancy", number: true },
  "Bedrooms / Bed Configuration": { key: "bedrooms", number: true, leadingNumber: true },
  "Bathrooms": { key: "bathrooms", number: true },
  "Base Price": { key: "base_nightly_rate", money: true },
  "Cleaning Fee": { key: "cleaning_fee", money: true },
  "Pet Fee": { key: "pet_fee", money: true },
};

// Columns that belong to the RENTAL LISTING, not to the Property object. The
// object is a lightweight index -- name, type, address, capacity, rates. The
// guest-facing detail lives on the listing in GHL, which no API can create, so
// these are gathered into the checklist a human works from. They are not a gap
// and must never be reported as one.
export const LISTING_COLUMNS = [
  "Neighborhood / Zone", "Square Footage / Meters (optional)", "Description",
  "Distinguishing Feature", "Target Guest", "Amenities (comma-separated)",
  "Booking Unit", "Security Deposit", "Check-in Time", "Check-out Time",
  "House Rules", "Calendar Platform(s)", "Calendar Export Links (.ics)", "Photos Folder Link",
];

// Carried by the workbook but account-level: one per client, not per listing.
export const ACCOUNT_COLUMNS = {
  currency: "Currency",
  cancellationPolicy: "Cancellation Policy",
  // The account's own processing-fee rate. Optional: left blank, provisioning
  // derives it the way it always has (6% where the account has PayPal, 0
  // otherwise), so no existing workbook changes behaviour. Filled in, it wins.
  processingFeePct: "Processing Fee %",
  // The long-stay rule, Yari 2026-12-04: "make it something the client can
  // fill, check, or toggle themselves... without needing to touch the
  // automations or worker". The workbook is where a client already fills in
  // their own terms, so the knobs go here rather than behind a login that does
  // not exist yet. A preset prices SHORT stays only; this is how a client says
  // what happens past their own threshold.
  longStays: "Long Stays Accepted",
  longStayFrom: "Long Stay From (nights)",
  longStayFreeWindow: "Free Cancellation Window (days)",
  longStayKeepPct: "Keep % Inside Window",
  longStayNotice: "Notice After Check-In (nights)",
  longStayGrace: "Grace Hours (long stays)",
};

// Columns an existing workbook will not have. Absent is normal and silent for
// these -- the loop below reports a MISSING column, and six new "missing"
// rows on every workbook ever submitted would bury the one that matters
// (Cancellation Policy, which is required and guarded in the Worker).
const OPTIONAL_ACCOUNT_COLUMNS = new Set([
  "longStays", "longStayFrom", "longStayFreeWindow", "longStayKeepPct", "longStayNotice",
  "longStayGrace", "processingFeePct",
]);

// Yari's own figures, 2026-12-04, used when a client says yes to long stays
// and leaves a number blank. Each one is a CLIENT decision, so a blank is
// reported as defaulted rather than silently filled.
const LONG_STAY_DEFAULTS = { from: 28, freeWindow: 30, notice: 30, graceHours: 48 };

// 48 hours to undo a long booking outright, against 24 on a short one -- Yari:
// "24 hrs is kinda tight" on a commitment that size.
//
// A COLUMN as of 2026-12-08, defaulted to her 48. It was a constant, which put
// it on the wrong side of the rule the product runs on ("HOMS Doesn't Set
// Policy", 2026-12-04): a grace window only changes the owner's own terms and
// cannot break a calculation, a sync or a workflow, so the owner owns it.
// Blank still means 48 and is reported as defaulted, so no client has to fill
// it in to get a sane result.
//
// The /7d half is NOT offered. It is the condition under which a grace window
// applies at all -- the booking has to be made at least 7 days before check-in
// -- not a term the owner is stating, and every knob offered to a client is one
// more thing that can be filled in wrongly.
const LONG_STAY_GRACE_LEAD_DAYS = 7;
const longStayGraceOf = (hours) => "grace " + hours + "h/" + LONG_STAY_GRACE_LEAD_DAYS + "d";

const BOOKING_UNIT_ALIASES = { noche: "day", dia: "day", night: "day", hora: "hour", semana: "week", mes: "month" };
const yesish = (v) => /^(y|yes|s|si|sí|true|1|x)$/i.test(String(v ?? "").trim());
const noish = (v) => /^(n|no|false|0)$/i.test(String(v ?? "").trim());
const numOrNull = (v) => {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

// Same, but zero is an ANSWER rather than a blank.
//
// numOrNull cannot tell "0" from "", which is fine for a night threshold or a
// notice period -- neither means anything at zero. It is wrong for the two
// figures where zero is a real term an owner may want:
//
//   Keep %       0 = "inside the free window we keep nothing" -- a generous
//                policy, and numOrNull turned it into the blocker that says
//                the client never stated a share at all.
//   Grace hours  0 = "no grace window on long stays". Read as blank, that
//                silently handed the owner 48 hours of free cancellation
//                they had just declined.
//
// Both are the same defect as the constant above: HOMS deciding a term the
// owner had already decided.
const numOrNullZeroOk = (v) => {
  const raw = String(v ?? "").trim();
  if (!raw) return null;
  const n = Number(raw.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

// Airbnb's five standard policies, in the sentence the Worker's
// parseCancellationPolicy reads, so a human-readable choice and a
// machine-readable policy stay the same thing. These are a copy of
// AIRBNB_POLICIES in homs-invoicing-worker/src/policy.js -- the two repos share
// no code, and that file is where the terms are documented and sourced. Change
// both together.
//
//   grace 24h/7d  full refund within 24h of booking, if check-in is 7+ days off
//   1n            keep one night, not a share of the rent
//   1n+50%        one night, plus half of the nights that go unused
// Mirrors AIRBNB_POLICIES in ../src/policy.js, sentence for sentence --
// test-portfolio-import.mjs asserts it byte for byte, because an account is
// provisioned from THIS table and priced by THAT one.
//
// No long-stay bands in the presets. Yari 2026-12-04: DR law supplies only the
// 90-day tourist carve-out of Ley 85-25 Art. 2(4) and names no mid-term
// category, so a preset prices SHORT stays only and anything past 90 nights is
// the client's own decision on their own sentence. The earlier 28-89 / 90+
// thresholds were US convention.
//
// Removing them does not leave long stays unpriced -- they fall through to the
// short-stay ladder, which gives $0 on flexible/moderate and 50% on
// limited/firm/strict for a 400-night booking. The Worker's src/policy.js
// carries the measured table and the open question.
//
// Mirrored from the Worker's src/policy.js and pinned byte-for-byte against it
// by test-portfolio-import.mjs, so this block must never be edited alone.
export const CANCELLATION_PRESETS = {
  flexible: "grace 24h/7d, 24h 1n, check-in 100%",
  moderate: "grace 24h/7d, 5d 1n+50%, check-in 100%",
  limited:  "grace 24h/7d, 7d 100%, 14d 50%, check-in 100%",
  firm:     "grace 24h/7d, 7d 100%, 30d 50%, check-in 100%",
  strict:   "grace 24h/7d, 7d 100%, 3650d 50%, check-in 100%",
};

const norm = (s) => String(s ?? "").trim().toLowerCase();

// ---- Workbook language ----------------------------------------------------
//
// A client fills this workbook in their own language. Every rule below matches
// header text EXACTLY (`v["Base Price"]`, `headerNames.includes("Listing
// Name")`), so rather than teach each rule two vocabularies, the sheet is
// canonicalised to the English names at the boundary and everything downstream
// stays single-vocabulary.
//
// This is the same move POLICY_NAME_ALIASES already makes for policy VALUES,
// for the same reason: a client answering correctly in their own language must
// not land in needs_review. Measured 2026-12-08 -- the Spanish intake failed at
// `no_properties_sheet` (the regex wanted "propert", the sheet said
// "Propiedades") and then at `no_listing_name_column`, so not one cell of a
// correctly-filled Spanish workbook reached the importer.
//
// Accents are stripped, so "Direccion" and "Dirección" are the same key.
const normHeader = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
  .toLowerCase().replace(/\s+/g, " ").trim();

export const HEADER_ALIASES = {
  // per-listing, mapped to object fields
  "nombre de la propiedad": "Listing Name",
  "estado": "Status",
  "tipo": "Property Type",
  "tipo de propiedad": "Property Type",
  "direccion": "Full Address",
  "direccion completa": "Full Address",
  "capacidad maxima": "Max Occupancy",
  "habitaciones": "Bedrooms / Bed Configuration",
  "habitaciones / configuracion de camas": "Bedrooms / Bed Configuration",
  "banos": "Bathrooms",
  "tarifa por noche": "Base Price",
  "precio base": "Base Price",
  "tarifa de limpieza": "Cleaning Fee",
  "tarifa por mascota": "Pet Fee",
  // per-listing, recorded for the human
  "barrio / zona": "Neighborhood / Zone",
  "zona": "Neighborhood / Zone",
  "metros cuadrados (opcional)": "Square Footage / Meters (optional)",
  "descripcion": "Description",
  "que la distingue": "Distinguishing Feature",
  "huesped ideal": "Target Guest",
  "comodidades (separadas por comas)": "Amenities (comma-separated)",
  "unidad de reserva": "Booking Unit",
  "deposito de seguridad": "Security Deposit",
  "hora de check-in": "Check-in Time",
  "hora de check-out": "Check-out Time",
  "reglas de la casa": "House Rules",
  "plataforma(s) de calendario": "Calendar Platform(s)",
  "enlaces de calendario (.ics)": "Calendar Export Links (.ics)",
  "carpeta de fotos": "Photos Folder Link",
  // Services sheet
  "nombre del servicio": "Service Name",
  "categoria": "Category",
  "duracion": "Duration",
  "precio": "Price",
  "unidad de precio": "Price Unit",
  "complementos (opcional, separados por comas)": "Add-Ons (optional, comma-separated)",
  "proveedor / personal asignado": "Provider / Staff Assigned",
  "lugar": "Location",
  'aplica a (nombres de propiedades o "todas")': 'Applies To (Property Names or "All")',
  "aviso previo requerido": "Booking Notice Required",
  // Experiences sheet
  "nombre de la experiencia": "Experience Name",
  "participantes minimos": "Min Participants",
  "dificultad": "Difficulty",
  "temporada / ventana de disponibilidad": "Season / Availability Window",
  "punto de encuentro / recogida": "Meeting Point / Pickup Location",
  "que incluye": "What's Included",
  'aplica a (nombres de propiedades o "n/a")': 'Applies To (Property Names or "N/A")',
  // account-level
  "moneda": "Currency",
  "politica de cancelacion": "Cancellation Policy",
  "cargo por procesamiento %": "Processing Fee %",
  "acepta estancias largas": "Long Stays Accepted",
  "estancia larga desde (noches)": "Long Stay From (nights)",
  "ventana de cancelacion gratuita (dias)": "Free Cancellation Window (days)",
  "% retenido dentro de la ventana": "Keep % Inside Window",
  "aviso tras el check-in (noches)": "Notice After Check-In (nights)",
  "horas de gracia (estancias largas)": "Grace Hours (long stays)",
};

// Some words are the same in Spanish but mean different fields on different
// sheets: "Capacidad maxima" is Max Occupancy on Properties (how many guests
// sleep there) and Max Capacity on Experiences (how many can join a tour).
// A flat map would silently file one as the other, so a sheet may override.
const SHEET_HEADER_ALIASES = {
  experiences: { "capacidad maxima": "Max Capacity" },
};

/**
 * The canonical English header for a header cell written in any supported
 * language. `scope` names the sheet kind when its words differ from the
 * default reading.
 */
export function canonicalHeader(name, scope) {
  const k = normHeader(name);
  return (scope && SHEET_HEADER_ALIASES[scope]?.[k]) ?? HEADER_ALIASES[k] ?? name;
}

/**
 * rowsByHeader, with every header cell and record key renamed to its canonical
 * English form. Idempotent: an English workbook passes through untouched, which
 * is what makes it safe to apply at all three read sites.
 */
function canonicalRows(sheet, scope) {
  const { headers, records } = rowsByHeader(sheet);
  const canonHeaders = {};
  for (const [col, name] of Object.entries(headers)) canonHeaders[col] = canonicalHeader(name, scope);
  const canonRecords = records.map((rec) => ({
    rowNumber: rec.rowNumber,
    values: Object.fromEntries(Object.entries(rec.values).map(([k, v]) => [canonicalHeader(k, scope), v])),
  }));
  return { headers: canonHeaders, records: canonRecords };
}

// Mirrored from the Worker's src/policy.js, and pinned byte-for-byte against it
// by test-portfolio-import.mjs. Duplicated rather than imported because this
// file is bundled for a different runtime -- but a copy that can drift is worse
// than no copy, so the test is what makes the duplication safe.
//
// The dropdown offers the names approved 2026-12-03; the old English and
// Spanish ones stay because workbooks already filled in use them. Without this
// map a client answering "Abierta" lands in needs_review with a policy they
// chose correctly.
export const POLICY_NAME_ALIASES = {
  flexible: "flexible", flexibles: "flexible",
  moderate: "moderate", moderada: "moderate", moderado: "moderate",
  limited: "limited", limitada: "limited", limitado: "limited",
  firm: "firm", firme: "firm",
  strict: "strict", estricta: "strict", estricto: "strict",

  abierta: "flexible", abierto: "flexible", open: "flexible",
  equilibrada: "moderate", equilibrado: "moderate", balanced: "moderate",
  compartida: "limited", compartido: "limited", shared: "limited",
  protegida: "firm", protegido: "firm", protected: "firm",
  fija: "strict", fijo: "strict", fixed: "strict",
};

// Accents stripped and anything the client wrote in brackets dropped, the same
// way the Worker reads the answer -- "Equilibrada (5 dias)" is still an answer.
const normPolicyName = (s) => String(s ?? "").split("(")[0]
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/\s+/g, " ").trim();
// Two listings are the same listing if their names match once case and padding
// are ignored. Exported so the configuration agent dedupes against the target
// account exactly the way the parser dedupes within a file.
export const listingNameKey = norm;
const num = (v) => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

// "1 bedroom, 1 king + 1 sofa bed" -> 1. The workbook asks for a description
// and the object stores a number, so take the count and keep the prose for the
// reviewer rather than inventing a field for it.
const leadingNumber = (v) => {
  const m = String(v ?? "").match(/\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
};

// The shipped template's example row. It is the first data row and looks exactly
// like a real one, so it is detected and unticked rather than imported as a
// property called "Arpel 07" into every new client's account.
const PLACEHOLDER = /xxxx|e\.g\.|lorem|ejemplo/i;
function looksLikeExampleRow(values, isFirstDataRow) {
  const hasPlaceholder = Object.values(values).some((v) => PLACEHOLDER.test(String(v)));
  return hasPlaceholder && isFirstDataRow;
}

/** Pure: workbook sheets in, draft rows + account settings + warnings out. */
export function mapPropertiesSheet(sheet, { existingNames = [] } = {}) {
  const { headers, records } = canonicalRows(sheet);
  const headerNames = Object.values(headers);
  if (!headerNames.includes("Listing Name")) {
    return { error: "no_listing_name_column", headers: headerNames };
  }

  const known = new Set(existingNames.map(norm));
  const seen = new Set();
  const truncated = records.length > MAX_ROWS;

  const rows = records.slice(0, MAX_ROWS).map((rec, i) => {
    const v = rec.values;
    const issues = [];
    const properties = {};
    const carried = {};

    for (const [column, rule] of Object.entries(FIELD_MAP)) {
      const raw = v[column];
      if (raw === undefined || raw === "") continue;
      let value;
      if (rule.option) {
        // normHeader, not norm: it strips accents, so "Habitación" and
        // "Habitacion" are one key. An English value is unaffected.
        value = rule.option[normHeader(raw)];
        if (!value) { issues.push(`unknown_${rule.key}`); continue; }
      } else if (rule.leadingNumber) {
        value = leadingNumber(raw);
        // The bed configuration is the useful half and the object has no field
        // for it, so it is kept where a human will see it.
        if (String(raw).replace(/^\s*\d+(\.\d+)?\s*/, "").trim()) carried["bed configuration"] = raw;
      } else if (rule.number || rule.money) {
        value = num(raw);
      } else {
        value = raw;
      }
      if (value === null || value === undefined) { issues.push(`bad_${rule.key}`); continue; }
      properties[rule.key] = rule.money ? { value, currency: "default" } : value;
    }

    const name = properties.property_name;
    if (!name) issues.push("no_listing_name");
    if (properties.base_nightly_rate === undefined) issues.push("no_base_price");

    // Priced per week or month, but the object's field is a nightly rate.
    const unit = BOOKING_UNIT_ALIASES[normHeader(v["Booking Unit"])] ?? norm(v["Booking Unit"]);
    if (unit && unit !== "day") issues.push("not_priced_per_night");

    if (name && known.has(norm(name))) issues.push("already_in_account");
    if (name && seen.has(norm(name))) issues.push("duplicate_in_file");
    if (name) seen.add(norm(name));

    if (looksLikeExampleRow(v, i === 0)) issues.push("example_row");

    const blocked = issues.some((x) => ["no_listing_name"].includes(x));
    const flagged = issues.some((x) =>
      x === "example_row" || x === "already_in_account" || x === "duplicate_in_file" ||
      x === "no_base_price" || x === "not_priced_per_night" || x.startsWith("unknown_") || x.startsWith("bad_"));

    return {
      rowNumber: rec.rowNumber,
      name: name ?? null,
      properties,
      carried,
      // Anything that is neither an object field, an account setting, nor known
      // listing detail -- i.e. a column nobody has accounted for. Normally empty.
      unrecognised: Object.fromEntries(Object.entries(v).filter(([k]) =>
        !FIELD_MAP[k] && !Object.values(ACCOUNT_COLUMNS).includes(k) && !LISTING_COLUMNS.includes(k))),
      issues,
      include: !blocked && !flagged,
      blocked,
    };
  });

  return { rows, truncated, headers: headerNames };
}

/**
 * Currency and cancellation policy are one-per-account but live in a column.
 * Yari's rule (2026-09-25): take the first data row, and warn loudly about any
 * row that disagrees -- a mixed-currency workbook usually means the client
 * misread the question, and silently reconciling it would price every booking
 * in that account wrong.
 */
export function accountSettingsFrom(sheet, rows) {
  const { records } = canonicalRows(sheet);
  const real = records.filter((r) => {
    const row = rows.find((x) => x.rowNumber === r.rowNumber);
    return !row?.issues.includes("example_row");
  });
  if (!real.length) return { settings: {}, disagreements: [] };

  const settings = {};
  const disagreements = [];

  for (const [field, column] of Object.entries(ACCOUNT_COLUMNS)) {
    const values = real.map((r) => ({ rowNumber: r.rowNumber, value: String(r.values[column] ?? "").trim() })).filter((x) => x.value);
    if (!values.length) {
      if (!OPTIONAL_ACCOUNT_COLUMNS.has(field)) disagreements.push({ field, column, kind: "missing" });
      continue;
    }
    const first = values[0];
    settings[field] = first.value;
    const differing = values.filter((x) => norm(x.value) !== norm(first.value));
    if (differing.length) {
      disagreements.push({
        field, column, kind: "conflict", used: first.value, fromRow: first.rowNumber,
        rows: differing.map((d) => d.rowNumber), alsoSeen: [...new Set(differing.map((d) => d.value))],
      });
    }
  }

  if (settings.currency) settings.currency = settings.currency.toUpperCase();
  if (settings.cancellationPolicy) {
    const key = POLICY_NAME_ALIASES[normPolicyName(settings.cancellationPolicy)];
    const preset = key ? CANCELLATION_PRESETS[key] : undefined;
    settings.cancellationPolicyLabel = settings.cancellationPolicy;
    // "Other" and anything unrecognised must never provision silently.
    if (preset) settings.cancellationPolicy = preset;
    else disagreements.push({ field: "cancellationPolicy", column: ACCOUNT_COLUMNS.cancellationPolicy, kind: "needs_review", value: settings.cancellationPolicyLabel });
  }

  // ---- the client's own processing-fee rate --------------------------------
  //
  // A PERCENT, always. 6 means 6%, 0.5 means half a percent, 0 means the owner
  // absorbs the gateway's cut rather than passing it on. Zero is an answer
  // here for the same reason it is on the grace column: it is a term the owner
  // is stating, not a blank.
  if (settings.processingFeePct !== undefined) {
    const raw = String(settings.processingFeePct).replace("%", "").trim();
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      disagreements.push({
        field: "processingFeePct", column: ACCOUNT_COLUMNS.processingFeePct, kind: "blocker",
        value: settings.processingFeePct,
        detail: "a processing fee has to be a percentage, 0 or more. Blank is fine -- it means "
          + "provisioning derives the rate the way it always has.",
      });
      delete settings.processingFeePct;
    } else if (n > 100) {
      disagreements.push({
        field: "processingFeePct", column: ACCOUNT_COLUMNS.processingFeePct, kind: "blocker",
        value: settings.processingFeePct,
        detail: "a fee over 100% would charge more than the booking is worth",
      });
      delete settings.processingFeePct;
    } else {
      // 0.06 typed where 6 was meant. A tenth of a percent is not a rate
      // anybody sets on purpose, and read as a percent it would quietly
      // collect almost nothing on every invoice the account ever sends.
      if (n > 0 && n < 0.1) {
        disagreements.push({
          field: "processingFeePct", column: ACCOUNT_COLUMNS.processingFeePct, kind: "needs_review",
          value: settings.processingFeePct,
          detail: "this column is a PERCENT: " + raw + " means " + raw + "% of the booking. "
            + "If a fraction was meant, " + (n * 100) + " is the figure to write.",
        });
      }
      settings.processingFeePct = String(n);
    }
  }

  // ---- the client's long-stay rule, appended to their short-stay policy ----
  //
  // One stored value still: the band is a segment of the SAME sentence,
  // pipe-separated because wcancellation_policy is a single-line GHL field.
  // Several custom values is the blank-and-silent failure shape that has cost
  // this system the most.
  const answered = settings.longStays !== undefined;
  const wantsLongStays = answered && yesish(settings.longStays);

  if (answered && !wantsLongStays && !noish(settings.longStays)) {
    // Neither yes nor no. Never guessed: guessing yes invents terms, guessing
    // no leaves a long booking priced off a short-stay ladder.
    disagreements.push({
      field: "longStays", column: ACCOUNT_COLUMNS.longStays, kind: "needs_review",
      value: settings.longStays,
      detail: 'answer Yes or No -- "' + settings.longStays + '" is neither',
    });
  } else if (wantsLongStays) {
    const from = numOrNull(settings.longStayFrom);
    const freeWindow = numOrNull(settings.longStayFreeWindow);
    const keepPct = numOrNullZeroOk(settings.longStayKeepPct);
    const notice = numOrNull(settings.longStayNotice);
    const graceHours = numOrNullZeroOk(settings.longStayGrace);
    const defaulted = [];

    const nFrom = from ?? (defaulted.push("longStayFrom"), LONG_STAY_DEFAULTS.from);
    const nWindow = freeWindow ?? (defaulted.push("longStayFreeWindow"), LONG_STAY_DEFAULTS.freeWindow);
    const nNotice = notice ?? (defaulted.push("longStayNotice"), LONG_STAY_DEFAULTS.notice);
    const nGrace = graceHours ?? (defaulted.push("longStayGrace"), LONG_STAY_DEFAULTS.graceHours);

    if (keepPct === null) {
      // THE one figure with no default anywhere in the system, by Yari's
      // instruction 2026-12-03: a client who has not set a rate must not have
      // one invented for them, because it decides what a guest loses.
      disagreements.push({
        field: "longStayKeepPct", column: ACCOUNT_COLUMNS.longStayKeepPct, kind: "blocker",
        detail: "a client who accepts long stays has to state the share they keep inside the "
          + "free-cancellation window. There is deliberately no default: this figure decides "
          + "what a guest loses, so it is not ours to choose.",
      });
    } else if (keepPct > 100) {
      disagreements.push({
        field: "longStayKeepPct", column: ACCOUNT_COLUMNS.longStayKeepPct, kind: "blocker",
        value: settings.longStayKeepPct,
        detail: "a share over 100% would charge more than the booking is worth",
      });
    } else {
      // THE TRAP, measured 2026-12-04: a window and a share with NO notice
      // clause charges 100% of the whole stay after check-in -- the harshest
      // possible outcome, from a sentence that looks moderate. The notice is
      // defaulted above rather than left out, so this cannot be composed; the
      // guard stays as the thing that fails if that default is ever removed.
      if (!nNotice) {
        disagreements.push({
          field: "longStayNotice", column: ACCOUNT_COLUMNS.longStayNotice, kind: "blocker",
          detail: "without a notice period, a cancellation after check-in charges the ENTIRE "
            + "stay. State the nights of notice required once a long stay has begun.",
        });
      } else {
        // "30d 20%", not "30d spent+20%". Measured 2026-12-08: the `spent+`
        // token is inert in a windowed part (policy.js documents why, and why
        // making it work would delete the free window), so composing it stated
        // a formula that was not running. Same parse, honest string.
        const band = "longterm " + nFrom + "n+: " + longStayGraceOf(nGrace)
          + ", " + nWindow + "d " + keepPct + "%"
          + ", notice " + nNotice + "n";
        settings.longStayBand = band;
        settings.cancellationPolicy = settings.cancellationPolicy
          ? settings.cancellationPolicy + " | " + band
          : band;
        if (defaulted.length) {
          disagreements.push({
            field: "longStayBand", column: ACCOUNT_COLUMNS.longStays, kind: "defaulted",
            value: band, fields: defaulted,
            detail: "the client said yes to long stays and left "
              + defaulted.length + " figure(s) blank, so Yari's own numbers were used. "
              + "Confirm with the client before provisioning.",
          });
        }
      }
    }
  }

  return { settings, disagreements };
}

/**
 * Everything needed to create each rental listing by hand, since no API can.
 * Carries every listing-facing column the client filled in, so creating the
 * listing is transcription with nothing to look up and nothing to decide.
 */
export function calendarChecklist(sheet, rows) {
  const { records } = canonicalRows(sheet);
  const wanted = new Set(rows.filter((r) => r.include).map((r) => r.rowNumber));
  return records.filter((r) => wanted.has(r.rowNumber)).map((r) => {
    const detail = {};
    for (const column of LISTING_COLUMNS) {
      const value = r.values[column];
      if (value !== undefined && value !== "") detail[column] = value;
    }
    return {
      listing: r.values["Listing Name"],
      basePrice: r.values["Base Price"] ?? null,
      currency: r.values[ACCOUNT_COLUMNS.currency] ?? null,
      detail,
    };
  });
}

// ---- The catalogue sheets: Services and Experiences -------------------------
//
// A SERVICE HERE IS A PRODUCT, NOT A SERVICE REQUEST. Yari, 2026-12-08:
// "this service is for when a service like refrigerator stocking is offered.
// this service is a product. the service request is when a repair or
// maintenance needs doing."
//
// Two different nouns that happen to share a word. A Service Request is
// operational -- a repair raised against a property -- and lives in
// custom_objects.service_requests. Nothing here may ever be written there.
//
// WHERE THEY DO GO. Yari, 2026-12-08: services and experiences "don't need
// objects as they will constantly change over time. however since the api can
// see service calendars, it can create them as well. and we would be reusing
// the service calendar to create experiences. so the categories would be
// service and experience (en/es). that will create the distinction and
// separate booking pages."
//
// So: GHL's native service catalog, one entry per row, and the SERVICE
// CATEGORY carries the service-vs-experience distinction. No custom object is
// created, which is the point -- a catalogue that changes weekly should not
// need a schema migration to change.
//
// Verified live on DEMO-HOMS 2026-12-08: this is already how it works there.
// Five services across exactly two categories, "Servicios" (3) and
// "Experiencias" (2), and one of them is literally refrigerator stocking
// ("Imprescindibles Para la Nevera", $75, 1 hour).
//
// WHAT THIS DOES NOT DO: change any pricing the Worker computes. The Worker
// never reads a catalogue. pairAddOns (multi-listing.js) identifies an add-on
// NEGATIVELY -- any invoice line that is not a listing line, a cleaning fee or
// a pass-through. A price imported here is what the guest is shown on the
// booking page, not an input to invoice math.

export const SERVICE_CATALOG_PATH = "/calendars/services/catalog";

// The two categories, by the names they carry in each language. Matched
// case- and accent-insensitively against whatever the account actually has,
// because the id differs per account and cannot be created from the API.
export const CATALOG_KINDS = {
  service: { names: ["servicios", "services", "servicio", "service"], en: "Services", es: "Servicios" },
  experience: {
    names: ["experiencias", "experiences", "experiencia", "experience"],
    en: "Experiences", es: "Experiencias",
  },
};

/**
 * Finds the account's category id for a kind. Returns null rather than
 * guessing: there is no create-category operation in the API, so a missing
 * category is a real blocker that a human has to clear in the GHL UI, and
 * silently filing experiences under "Servicios" would merge the two booking
 * pages Yari is separating.
 */
export function resolveCategoryId(categories, kind) {
  const want = CATALOG_KINDS[kind]?.names ?? [];
  const hit = (categories ?? []).find((c) => want.includes(normHeader(c?.name)));
  return hit?.id ?? null;
}

const STATUS_OPTION = {
  active: "active", inactive: "inactive",
  activa: "active", activo: "active", inactiva: "inactive", inactivo: "inactive",
};

// `native` says where a column lands on the service:
//   a field name -> that field of the create-service-catalog body
//   "detail"     -> appended to the guest-facing description, in prose
//   "internal"   -> kept on the draft row and shown to the reviewer, never sent
//
// "detail" exists because Yari's own live records already work this way: the
// Catamarán's capacity and inclusions are sentences in its description
// ("Incluye 10 libras de carne... para 10 personas"), because the service
// calendar has no field for either. Dropping those columns would lose what the
// client typed; inventing fields for them would need the object we are not
// building.
const SERVICE_FIELD_MAP = {
  "Service Name": { key: "service_name", native: "name" },
  "Status": { key: "status", option: STATUS_OPTION, native: "isPrivate" },
  "Category": { key: "category", native: "internal", option: {
    housekeeping: "housekeeping", transportation: "transportation", concierge: "concierge",
    wellness: "wellness", "food & beverage": "food_beverage", other: "other",
    limpieza: "housekeeping", transporte: "transportation", conserjeria: "concierge",
    bienestar: "wellness", "comida y bebida": "food_beverage", otro: "other", otra: "other" } },
  "Description": { key: "description", native: "description" },
  "Duration": { key: "duration", native: "serviceDuration" },
  "Price": { key: "price", money: true, native: "payment" },
  "Price Unit": { key: "price_unit", native: "detail", option: {
    "per session": "per_session", "per hour": "per_hour", flat: "flat", "per person": "per_person",
    "por sesion": "per_session", "por hora": "per_hour", fijo: "flat", fija: "flat",
    "por persona": "per_person" } },
  "Add-Ons (optional, comma-separated)": { key: "add_ons", native: "internal" },
  "Provider / Staff Assigned": { key: "provider", native: "internal" },
  "Location": { key: "location", native: "detail", option: {
    "on-site": "on_site", "off-site": "off_site", "guest's unit": "guest_unit",
    "specific address": "specific_address",
    "en el sitio": "on_site", "fuera del sitio": "off_site",
    "unidad del huesped": "guest_unit", "direccion especifica": "specific_address" } },
  'Applies To (Property Names or "All")': { key: "applies_to", native: "internal" },
  "Booking Notice Required": { key: "notice_required", native: "detail" },
  "Photos Folder Link": { key: "photos_link", native: "coverImage" },
};

const EXPERIENCE_FIELD_MAP = {
  "Experience Name": { key: "experience_name", native: "name" },
  "Status": { key: "status", option: STATUS_OPTION, native: "isPrivate" },
  "Description": { key: "description", native: "description" },
  "Duration": { key: "duration", native: "serviceDuration" },
  "Max Capacity": { key: "max_capacity", number: true, native: "detail" },
  "Min Participants": { key: "min_participants", number: true, native: "detail" },
  "Price": { key: "price", money: true, native: "payment" },
  "Price Unit": { key: "price_unit", native: "detail", option: {
    "per person": "per_person", "per group": "per_group", flat: "flat",
    "por persona": "per_person", "por grupo": "per_group", fijo: "flat", fija: "flat" } },
  "Add-Ons (optional, comma-separated)": { key: "add_ons", native: "internal" },
  "Difficulty": { key: "difficulty", native: "detail", option: {
    easy: "easy", moderate: "moderate", challenging: "challenging", "n/a": "na",
    facil: "easy", moderada: "moderate", moderado: "moderate",
    exigente: "challenging", dificil: "challenging" } },
  "Season / Availability Window": { key: "season_window", native: "detail" },
  "Meeting Point / Pickup Location": { key: "meeting_point", native: "detail" },
  "What's Included": { key: "whats_included", native: "detail" },
  'Applies To (Property Names or "N/A")': { key: "applies_to", native: "internal" },
  "Photos Folder Link": { key: "photos_link", native: "coverImage" },
};

// "All"/"Todas"/"N/A" mean the row is not pinned to a named listing.
const APPLIES_TO_ANY = new Set(["all", "todas", "todos", "n/a", "na", "none", "ninguna", ""]);

// GHL takes mins or hours and nothing else. "1 hour", "90 mins", "1 hora",
// "45 minutos", a bare 2 -- all fine. "half day" is not, and is flagged rather
// than guessed, because a wrong duration oversells the staff member's day.
export function parseDuration(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = normHeader(raw);
  const n = num(s.replace(/[^0-9.,]/g, ""));
  if (n === null || n <= 0) return null;
  if (/^[0-9.,\s]+$/.test(s)) return { serviceDuration: n, serviceDurationUnit: "hours" };
  if (/\b(min|mins|minute|minutes|minuto|minutos)\b/.test(s)) {
    return { serviceDuration: n, serviceDurationUnit: "mins" };
  }
  if (/\b(h|hr|hrs|hour|hours|hora|horas)\b/.test(s)) {
    return { serviceDuration: n, serviceDurationUnit: "hours" };
  }
  return null;
}

// Unique, URL-friendly, and stable for the same name. GHL rejects a duplicate
// slug, so taken slugs get a numeric suffix -- never a silent overwrite of
// someone else's service.
export function slugify(name, taken = new Set()) {
  const base = String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48)
    || "service";
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const next = `${base}-${i}`;
    if (!taken.has(next)) return next;
  }
  return `${base}-${Date.now()}`;
}

// The guest-facing sentences built from columns the service calendar has no
// field for. Language follows the workbook, because this text is shown to the
// CLIENT'S guests -- an English sentence appended to a Spanish description is
// the mixed-language defect, not a fallback.
const DETAIL_LABELS = {
  en: {
    capacity: (max, min) => min && max ? `For ${min}-${max} people.`
      : max ? `For up to ${max} people.` : `Minimum ${min} people.`,
    price_unit: { per_person: "Priced per person.", per_group: "Priced per group.",
      per_session: "Priced per session.", per_hour: "Priced per hour.", flat: "Flat price." },
    location: { on_site: "Takes place on the property.", off_site: "Takes place off the property.",
      guest_unit: "Takes place in the guest's unit.", specific_address: "Takes place at a set address." },
    difficulty: { easy: "Difficulty: easy.", moderate: "Difficulty: moderate.",
      challenging: "Difficulty: challenging.", na: "" },
    notice_required: (v) => `Book at least ${v} in advance.`,
    season_window: (v) => `Available: ${v}.`,
    meeting_point: (v) => `Meeting point: ${v}.`,
    whats_included: (v) => `Includes: ${v}.`,
  },
  es: {
    capacity: (max, min) => min && max ? `Para ${min}-${max} personas.`
      : max ? `Para hasta ${max} personas.` : `Mínimo ${min} personas.`,
    price_unit: { per_person: "Precio por persona.", per_group: "Precio por grupo.",
      per_session: "Precio por sesión.", per_hour: "Precio por hora.", flat: "Precio fijo." },
    location: { on_site: "Se realiza en la propiedad.", off_site: "Se realiza fuera de la propiedad.",
      guest_unit: "Se realiza en la unidad del huésped.",
      specific_address: "Se realiza en una dirección determinada." },
    difficulty: { easy: "Dificultad: fácil.", moderate: "Dificultad: moderada.",
      challenging: "Dificultad: exigente.", na: "" },
    notice_required: (v) => `Reservar con ${v} de antelación.`,
    season_window: (v) => `Disponible: ${v}.`,
    meeting_point: (v) => `Punto de encuentro: ${v}.`,
    whats_included: (v) => `Incluye: ${v}.`,
  },
};

export function detailSentences(props, lang = "en") {
  const L = DETAIL_LABELS[lang] ?? DETAIL_LABELS.en;
  const out = [];
  const { max_capacity: max, min_participants: min } = props;
  if (max || min) out.push(L.capacity(max, min));
  if (props.whats_included) out.push(L.whats_included(props.whats_included));
  if (props.price_unit && L.price_unit[props.price_unit]) out.push(L.price_unit[props.price_unit]);
  if (props.difficulty && L.difficulty[props.difficulty]) out.push(L.difficulty[props.difficulty]);
  if (props.meeting_point) out.push(L.meeting_point(props.meeting_point));
  if (props.location && L.location[props.location]) out.push(L.location[props.location]);
  if (props.season_window) out.push(L.season_window(props.season_window));
  if (props.notice_required) out.push(L.notice_required(props.notice_required));
  return out.filter(Boolean);
}

/**
 * One draft row -> one create-service-catalog body. Pure, so the reviewer can
 * be shown exactly what will be sent before anything is sent.
 *
 * `staff` is required by GHL and must hold at least one id. We never invent
 * one: no staff means the row is blocked, which is the service-calendar twin
 * of the `422 No users found` an empty teamMembers array returns -- a calendar
 * that looks healthy and accepts zero bookings.
 */
export function serviceBodyFrom(row, { categoryId, staffIds = [], lang = "en", taken = new Set() } = {}) {
  const p = row.properties ?? {};
  const name = p.service_name ?? p.experience_name;
  const problems = [];
  if (!name) problems.push("no_name");
  if (!categoryId) problems.push("no_category");
  if (!staffIds.length) problems.push("no_staff");

  const duration = parseDuration(p.duration);
  if (p.duration && !duration) problems.push("bad_duration");

  const details = detailSentences(p, lang);
  const base = String(p.description ?? "").trim();
  const description = [base, details.join(" ")].filter(Boolean).join(base.endsWith(">") ? "" : " ").trim();

  const body = {
    name,
    slug: slugify(name, taken),
    staff: staffIds.map((id) => ({ id })),
    isPrivate: p.status === "inactive",
    ...(description ? { description } : {}),
    ...(duration ?? {}),
    ...(p.price ? { payment: { amount: p.price.value } } : {}),
    // A folder link is not an image URL. Only send it if it could be one.
    ...(/^https?:\/\/\S+\.(jpg|jpeg|png|webp|gif|avif)(\?|$)/i.test(p.photos_link ?? "")
      ? { coverImage: p.photos_link } : {}),
    variations: [],
  };
  return { body, problems, details };
}

/**
 * Pure: one catalogue sheet in, draft rows out. Deliberately the same shape as
 * mapPropertiesSheet (rows with properties/issues/include/blocked) so the
 * reviewer UI treats all three sheets alike.
 *
 * `listingNames` is every listing the client is bringing -- from this same
 * workbook and from the account. A row whose "Applies To" names something that
 * is in neither is FLAGGED, not dropped: a typo'd property name would
 * otherwise produce a service nobody can ever book, silently.
 */
export function mapCatalogueSheet(sheet, { fieldMap, nameField, scope, existingNames = [], listingNames = [] } = {}) {
  const { headers, records } = canonicalRows(sheet, scope);
  const headerNames = Object.values(headers);
  const nameColumn = Object.keys(fieldMap)[0];
  if (!headerNames.includes(nameColumn)) {
    return { error: "no_name_column", column: nameColumn, headers: headerNames };
  }

  const known = new Set(existingNames.map(norm));
  const listings = new Set(listingNames.map(norm));
  const seen = new Set();
  const truncated = records.length > MAX_ROWS;

  const rows = records.slice(0, MAX_ROWS).map((rec, i) => {
    const v = rec.values;
    const issues = [];
    const properties = {};

    for (const [column, rule] of Object.entries(fieldMap)) {
      const raw = v[column];
      if (raw === undefined || raw === "") continue;
      let value;
      if (rule.option) {
        value = rule.option[normHeader(raw)];
        if (!value) { issues.push(`unknown_${rule.key}`); continue; }
      } else if (rule.number || rule.money) {
        value = num(raw);
      } else {
        value = raw;
      }
      if (value === null || value === undefined) { issues.push(`bad_${rule.key}`); continue; }
      properties[rule.key] = rule.money ? { value, currency: "default" } : value;
    }

    const name = properties[fieldMap[nameColumn].key];
    if (!name) issues.push(`no_${nameField}`);
    if (properties.price === undefined) issues.push("no_price");
    if (properties.duration && !parseDuration(properties.duration)) issues.push("bad_duration");

    // A named listing that does not exist means a row nobody can book.
    const appliesTo = String(properties.applies_to ?? "").trim();
    const unmatched = appliesTo.split(",").map((x) => norm(x))
      .filter((x) => x && !APPLIES_TO_ANY.has(x) && !listings.has(x));
    if (unmatched.length) issues.push("applies_to_unknown");

    if (name && known.has(norm(name))) issues.push("already_in_account");
    if (name && seen.has(norm(name))) issues.push("duplicate_in_file");
    if (name) seen.add(norm(name));
    if (looksLikeExampleRow(v, i === 0)) issues.push("example_row");

    const blocked = issues.includes(`no_${nameField}`);
    const flagged = issues.some((x) => x !== `no_${nameField}`);

    // Columns the service calendar has nowhere to put. Reported so the reviewer
    // can see what the client typed that the booking page will not show.
    const internal = Object.fromEntries(Object.entries(fieldMap)
      .filter(([, r]) => r.native === "internal" && properties[r.key] !== undefined)
      .map(([, r]) => [r.key, properties[r.key]]));

    return {
      rowNumber: rec.rowNumber,
      name: name ?? null,
      properties,
      internal,
      unmatchedListings: unmatched,
      unrecognised: Object.fromEntries(Object.entries(v).filter(([k]) => !fieldMap[k])),
      issues,
      include: !blocked && !flagged,
      blocked,
    };
  });

  return { rows, truncated, headers: headerNames };
}

/**
 * Writes catalogue rows to the native service catalog. Same contract as
 * importProperties: writes only what it is handed, one service per row, and a
 * failure on one row never stops the rest.
 *
 * NOTE the shape of the failure path. A row with no resolvable category or no
 * staff is NOT sent -- it is reported with the reason. GHL would accept
 * neither, and of the two, a missing category is the one that would quietly
 * merge Services and Experiences onto one booking page if we defaulted it.
 */
export async function importServiceCatalog(pit, locationId, rows, opts = {}) {
  const { categoryId, staffIds = [], lang = "en", existingSlugs = [] } = opts;
  const taken = new Set(existingSlugs);
  const created = [];
  const failed = [];
  for (const row of rows) {
    const { body, problems } = serviceBodyFrom(row, { categoryId, staffIds, lang, taken });
    if (problems.length) {
      failed.push({ rowNumber: row?.rowNumber ?? null, name: row?.name ?? null, error: problems.join(", ") });
      continue;
    }
    taken.add(body.slug);
    try {
      const service = await createService(pit, locationId, { ...body, serviceCategoryId: categoryId });
      created.push({ rowNumber: row.rowNumber, id: service?.id ?? null, name: body.name, slug: body.slug });
    } catch (err) {
      taken.delete(body.slug);
      failed.push({ rowNumber: row.rowNumber, name: body.name, error: err.message || "create failed" });
    }
  }
  return { created, failed };
}

export async function parsePortfolio(data, { existingNames = [] } = {}) {
  const wb = await readWorkbook(data);
  // "Propiedades" does not contain "propert" -- propi vs prope. That one letter
  // is why a correctly-filled Spanish workbook returned no_properties_sheet.
  const properties = wb.sheets.find((s) => /propert|propied/i.test(s.name));
  if (!properties) return { error: "no_properties_sheet", sheets: wb.sheets.map((s) => s.name) };

  const mapped = mapPropertiesSheet(properties, { existingNames });
  if (mapped.error) return mapped;

  const { settings, disagreements } = accountSettingsFrom(properties, mapped.rows);
  const unrecognisedColumns = [...new Set(mapped.rows.flatMap((r) => Object.keys(r.unrecognised)))];

  // The catalogue sheets. Both are OPTIONAL: a client with no services and no
  // experiences submits the same workbook with those tabs untouched, and must
  // not be told anything is wrong. A missing sheet is null, not an error.
  //
  // "Servicios" and "Services" both contain "servic"; "Experiencias" and
  // "Experiences" both contain "experien".
  const listingNames = [...mapped.rows.map((r) => r.name).filter(Boolean), ...existingNames];

  // Which language the client filled in. It decides the prose this import
  // appends to a service description, which the client's own GUESTS read, so
  // getting it wrong produces an English sentence on a Spanish booking page.
  // Taken from the sheet names, which the client cannot retype: they are the
  // tabs of the workbook we handed them.
  const lang = /propied/i.test(properties.name) ? "es" : "en";

  const catalogue = (re, opts) => {
    const sheet = wb.sheets.find((x) => re.test(x.name));
    if (!sheet) return null;
    const mappedSheet = mapCatalogueSheet(sheet, { ...opts, listingNames });
    return { sheet: sheet.name, kind: opts.kind, lang, ...mappedSheet };
  };
  const services = catalogue(/servic/i, {
    fieldMap: SERVICE_FIELD_MAP, nameField: "service_name", scope: "services", kind: "service",
  });
  const experiences = catalogue(/experien/i, {
    fieldMap: EXPERIENCE_FIELD_MAP, nameField: "experience_name", scope: "experiences",
    kind: "experience",
  });
  const count = (c) => c && !c.error
    ? { total: c.rows.length, ready: c.rows.filter((r) => r.include).length,
        needsReview: c.rows.filter((r) => !r.include).length }
    : null;

  return {
    rows: mapped.rows,
    truncated: mapped.truncated,
    accountSettings: settings,
    disagreements,
    unrecognisedColumns,
    calendarChecklist: calendarChecklist(properties, mapped.rows),
    sheets: wb.sheets.map((s) => s.name),
    lang,
    services,
    experiences,
    summary: {
      total: mapped.rows.length,
      ready: mapped.rows.filter((r) => r.include).length,
      needsReview: mapped.rows.filter((r) => !r.include).length,
      services: count(services),
      experiences: count(experiences),
    },
  };
}

export async function loadExistingPropertyNames(pit, locationId) {
  const records = await fetchAllObjectRecords(pit, locationId, PROPERTY_OBJECT);
  return records.map((r) => r.properties?.property_name).filter(Boolean);
}

/** Creates one Property record per row. Sequential: GHL rate-limits object writes. */
export async function importProperties(pit, locationId, rows) {
  const created = [];
  const failed = [];
  for (const row of rows) {
    if (!row?.properties?.property_name) {
      failed.push({ rowNumber: row?.rowNumber ?? null, name: row?.name ?? null, error: "a listing name is required" });
      continue;
    }
    try {
      const record = await createObjectRecord(pit, locationId, PROPERTY_OBJECT, row.properties);
      created.push({ rowNumber: row.rowNumber, id: record.id, name: row.properties.property_name });
    } catch (err) {
      failed.push({ rowNumber: row.rowNumber, name: row.properties.property_name, error: err.message || "create failed" });
    }
  }
  return { created, failed };
}
