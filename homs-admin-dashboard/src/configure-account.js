// configure-account.js -- the client-side configuration agent.
//
// Takes a reviewed intake (onboarding-intake.js) and configures the CLIENT's own
// sub-account from it. Three steps, one review gate:
//
//   1. account holder and settings -> Custom Values, via provision.js
//   2. the portfolio -> Property records, via portfolio-import.js
//   3. the rental calendars -> a work order, because no API can create one
//
// On step 3, re-verified 2026-09-25 against the live API: create-calendar's
// `calendarType` enum is round_robin | event | class_booking | collective |
// service_booking | personal -- no rental type -- and get-calendars returns []
// on DEMO-HOMS, which visibly has rental calendars with live bookings on them.
// They are invisible in both directions, so this emits everything a person (or
// a browser-driving agent) needs to create them by hand, and claims nothing it
// cannot do.
//
// PLAN FIRST. plan() writes nothing at all; apply() writes only what a reviewed
// plan contained. Same contract as every other importer here.
//
// The hardest requirement is the one that is easy to skip: this points a pile of
// one client's data at an account identified only by a 20-character id. Getting
// that id wrong writes Casa Bonita's portfolio into Luminara. Every refusal in
// `blockersFor` exists because of that.

import { provision } from "./provision.js";
import { BLUEPRINT } from "./blueprint.js";
import { importProperties, loadExistingPropertyNames, listingNameKey } from "./portfolio-import.js";
import { fetchCustomValues } from "./ghl.js";
import { settingsFromQuiz } from "./quiz-map.js";
import { invoicingFetch } from "./invoicing.js";

const blank = (v) => v === null || v === undefined || String(v).trim() === "";

// ------------------------------------------------------- settings mapping --
//
// Where each blueprint `input` key can actually come from today. The workbook
// carries two account-level answers; the brand is asserted by the operator; the
// rest have no source yet and are reported as such rather than invented.
//
// A key with no source is NOT an error -- it means provisioning leaves whatever
// is already in the account alone. It is listed so nobody believes the account
// is fully configured when it is not.

export const SETTINGS_SOURCES = {
  wbrand_name: { source: "request", note: "the brand name you are configuring this account as" },
  wcurrency: { source: "workbook", note: "Currency column on the Properties sheet" },
  wprocessing_fee_pct: { source: "workbook", note: "Processing Fee % column on the Properties sheet" },
  wcancellation_policy: { source: "workbook", note: "Cancellation Policy column on the Properties sheet" },
  wproperty_owner: { source: "quiz", note: "not wired yet -- the survey has no submissions" },
  wmanager: { source: "quiz", note: "not wired yet -- the survey has no submissions" },
  wlocale: { source: "quiz", note: "not wired yet -- the survey has no submissions" },
  wcleaning_fee: { source: "quiz", note: "the workbook's cleaning fee is per property, not the account default" },
  wowner_revenue_split: { source: "quiz", note: "not wired yet -- the survey has no submissions" },
  wowner_paypal_email: { source: "integration call", note: "collected on a call, never in the quiz" },
  wmgr_paypal_email: { source: "integration call", note: "collected on a call, never in the quiz" },
  wpaypal_client_id: { source: "integration call", note: "collected on a call, never in the quiz" },
  wpaypal_webhook: { source: "integration call", note: "collected on a call, never in the quiz" },
  wservice_cost_currency: { source: "request", note: "service marketplace pricing currency, if the client sells services" },
  wmanager_notification_email: { source: "request", note: "who cleaning and guest-request notifications go to -- the account holder, or whoever they name" },
};

export function settingsFrom(intake, { brandName = null, extra = {} } = {}) {
  const account = intake?.portfolio?.accountSettings || {};
  const input = {};
  const filled = [];
  const disagreements = [];

  // Two sources giving different answers for the same setting is a question for
  // a person, not something to resolve by write order. The first source wins so
  // the run can continue, and the disagreement is reported.
  const take = (slug, value, from) => {
    if (blank(value)) return;
    const next = String(value);
    if (slug in input) {
      if (input[slug] !== next) disagreements.push({ slug, kept: input[slug], alsoSaid: next, from });
      return;
    }
    input[slug] = next;
    filled.push({ slug, from });
  };

  take("wbrand_name", brandName, "request");
  take("wcurrency", account.currency, "workbook");
  take("wprocessing_fee_pct", account.processingFeePct, "workbook");
  // The expanded sentence, not the label: "Moderate" is for people, and the
  // Worker parses either, but storing the sentence keeps the account readable
  // without a lookup table.
  take("wcancellation_policy", account.cancellationPolicy, "workbook");

  // The survey the client filled in. Its own problems (an unrecognised role, an
  // unusable revenue split) travel with the plan rather than being swallowed --
  // an account holder role nobody anticipated would otherwise silently leave
  // both owner and manager blank.
  const quiz = intake?.quiz ? settingsFromQuiz(intake.quiz, intake.quizContact || null) : null;
  if (quiz) for (const [slug, value] of Object.entries(quiz.input)) take(slug, value, "quiz");

  // Anything the caller supplies by hand wins, and is recorded as hand-entered.
  for (const [slug, value] of Object.entries(extra)) {
    const entry = BLUEPRINT.find((e) => e.slug === slug);
    if (!entry) continue;
    // Never let a caller push a value into a key the reconciler must not write.
    // provision() would refuse anyway; refusing here makes it visible in the plan.
    if (entry.policy !== "input") continue;
    take(slug, value, "supplied");
  }

  const missing = BLUEPRINT
    .filter((e) => e.policy === "input" && !(e.slug in input))
    .map((e) => ({
      slug: e.slug, label: e.label,
      ...(SETTINGS_SOURCES[e.slug] || { source: "unknown", note: "no source recorded" }),
    }));

  const refused = Object.keys(extra).filter((slug) => {
    const entry = BLUEPRINT.find((e) => e.slug === slug);
    return entry && entry.policy !== "input";
  });

  return { input, filled, missing, refused, disagreements, quiz };
}

// ----------------------------------------------------- properties mapping --
//
// The intake was parsed before this account was chosen, so "is this listing
// already here?" could not be answered then and deliberately was not guessed.
// This is where it gets answered, against the account actually being written to.

export function planProperties(rows, existingNames) {
  const known = new Set((existingNames || []).map(listingNameKey));
  const seen = new Set();
  const toCreate = [];
  const skipped = [];

  for (const row of rows || []) {
    const name = row?.properties?.property_name ?? row?.name ?? null;
    if (blank(name)) { skipped.push({ rowNumber: row?.rowNumber ?? null, name: null, reason: "no_listing_name" }); continue; }
    const key = listingNameKey(name);
    if (known.has(key)) { skipped.push({ rowNumber: row.rowNumber, name, reason: "already_in_account" }); continue; }
    if (seen.has(key)) { skipped.push({ rowNumber: row.rowNumber, name, reason: "duplicate_in_selection" }); continue; }
    seen.add(key);
    toCreate.push(row);
  }

  return { toCreate, skipped };
}

// ------------------------------------------------------ deployment steps ----
//
// Work every new client account needs that no API can do, and that a snapshot
// does not carry. Stated on every plan and every apply rather than remembered,
// because each of these has a symptom of silence: nothing errors, something
// just never happens, and the first person to notice is the client.
//
// Three settings in three days were configured once and then quietly did not
// travel -- the absent guest_request_notes field, the stale
// wcancellation_policy, and a notification address buried in a workflow action.
// This list is the standing answer to that pattern.
export const DEPLOYMENT_STEPS = [
  {
    key: "register_in_dashboard",
    step: "Register the sub-account in the dashboard registry: a DASHBOARD_TENANTS entry keyed by locationId holding { label, ghlPitSecretName }, plus that named PIT as a Worker secret.",
    why: "Every dashboard route resolves its PIT through that entry, so an unregistered account is unreachable -- configuration, provisioning and statements all stop at the same lookup. Nothing creates the entry as a side effect of anything else. Luminara ran live for weeks without one, found 2026-09-26, and the only symptom was a 404 naming a locationId that plainly exists.",
  },
  {
    key: "cleaning_crew_users",
    step: "Create the cleaning crew as users in this sub-account, and have them install the GHL mobile app.",
    why: "Cleaning tasks assign dynamically, so the notification follows the assignee and needs no per-account editing -- but the users have to exist first. A snapshot carries workflows, never users.",
  },
  {
    key: "confirm_notification_lands",
    step: "Send one real cleaning submission and confirm the notification reaches the person this account holder named.",
    why: "Workflow action config is unreadable by every API, so a recipient cannot be audited programmatically. A notification that does not arrive raises nothing.",
  },
];

// ------------------------------------------------------------- refusals ----

// The checklist parsePortfolio already produced, narrowed to the listings this
// run actually creates. The sheet it was built from is not stored on the intake,
// so this filters rather than recomputing.
export function checklistFor(portfolio, rows) {
  const wanted = new Set((rows || []).map((r) => listingNameKey(r?.properties?.property_name ?? r?.name)));
  return (portfolio?.calendarChecklist || []).filter((c) => wanted.has(listingNameKey(c.listing)));
}

export function blockersFor(intake, { brandName, accountBrand, rows }) {
  const blockers = [];

  if (!intake) {
    blockers.push({ code: "no_intake", detail: "No reviewed intake for this contact." });
    return blockers;
  }
  if (intake.status !== "ready_for_review" && intake.status !== "approved") {
    blockers.push({ code: "intake_not_ready", detail: `The intake is "${intake.status}", not something a person has reviewed.` });
  }

  // The misaddressed-run guard. A blank brand means a fresh account, which is
  // the normal case; a DIFFERENT brand means this is somebody else's account and
  // the run stops before a single write is planned.
  if (blank(brandName)) {
    blockers.push({ code: "no_brand_name", detail: "brandName is required -- name the client you believe you are configuring." });
  } else if (!blank(accountBrand) && listingNameKey(accountBrand) !== listingNameKey(brandName)) {
    blockers.push({
      code: "wrong_account",
      detail: `This account's brand is "${accountBrand}", but you asked to configure "${brandName}". Refusing -- check the locationId.`,
    });
  }

  // A disagreement the reviewer never resolved must not be resolved by a robot.
  for (const c of intake.crossCheck?.conflicts || []) {
    blockers.push({ code: "unresolved_conflict", detail: `${c.label}: the quiz says ${c.fromQuiz}, the workbook says ${c.fromWorkbook}.` });
  }
  for (const d of intake.portfolio?.disagreements || []) {
    if (d.kind === "needs_review") {
      blockers.push({ code: "policy_needs_review", detail: `Cancellation policy "${d.value}" is not one of the presets and has to be set by hand.` });
    } else if (d.kind === "conflict") {
      blockers.push({ code: "setting_conflict", detail: `${d.column} is not the same on every row (using ${d.used}, rows ${d.rows?.join(", ")} differ).` });
    } else if (d.kind === "missing" && d.field === "cancellationPolicy") {
      // An EMPTY column, which this loop used to fall straight through.
      //
      // `missing` is advisory for most settings and has to stay that way --
      // plenty of blueprint inputs are legitimately absent on a fresh account.
      // The cancellation policy is not one of them. settingsFrom's `take()`
      // skips a blank, so an empty column means no wcancellation_policy custom
      // value is ever written; and with no policy the Worker returns empty
      // tiers and a 0% checked-in charge, so every cancellation becomes a 100%
      // refund at any time, after check-in included, with nothing logged.
      //
      // The client answers this in the onboarding workbook alongside the
      // properties, add-ons, fees, services and experiences. So an empty column
      // is not a client who declined -- it is an answer that went missing, and
      // configuring the account anyway bakes in free cancellations. Found as a
      // live state on Luminara 2026-12-04 (retired, so nothing was lost).
      blockers.push({
        code: "policy_missing",
        detail: "The Cancellation Policy column is empty on every selected row. " +
          "An account configured without it has NO cancellation terms, which the Worker reads as " +
          "a 100% refund on every cancellation at any time. Fill the column in the workbook " +
          "(flexible, moderate, limited, firm or strict, or the client's own policy sentence) and re-run.",
      });
    }
  }

  if (!(rows || []).length) {
    blockers.push({ code: "nothing_selected", detail: "No property rows were selected for import." });
  }

  return blockers;
}

// Step six: turn a configured account into a working one.
//
// Writing Custom Values is not the end of configuration. The invoicing Worker
// reads none of them at booking time -- it reads a tenant record in its own KV,
// built from those values by /admin/provision-tenant. Until that runs, the
// account looks completely configured in GHL and the Worker does not know it
// exists: no pricing, no policy, no split, no PIT.
//
// This was the seam. It was a step nobody had written down, which is the same
// category as every other failure this week, so the agent now closes it itself.
//
// It deliberately does NOT fail the configuration when it cannot run. The
// Custom Values and Property records are already written and correct by this
// point; an account that is configured but not yet provisioned is recoverable
// in one call, whereas throwing here would leave the caller unsure which of the
// two halves had happened.
export async function provisionTenantRecord(env, { locationId, pit, invoiceSenderUserId, paypalSecretName }) {
  // Goes through the service binding for the same reason the manager statement
  // does: a plain fetch() between two Workers on one zone is refused with error
  // 1042, and this call had never been exercised end to end, so it would have
  // failed the first time a real client was provisioned.
  const query = { locationId, ghlPit: pit, force: "true" };
  if (invoiceSenderUserId) query.invoiceSenderUserId = invoiceSenderUserId;
  if (paypalSecretName) query.paypalSecretName = paypalSecretName;

  try {
    const res = await invoicingFetch(env, "/admin/provision-tenant", { query, method: "POST" });
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 300) }; }

    if (!res.ok) {
      return { ok: false, reason: "provision_rejected", status: res.status, detail: body.error || text.slice(0, 300) };
    }
    // The PIT went in the query string, so nothing from this response is echoed
    // wholesale -- only what a person needs to act on.
    return {
      ok: true,
      mappedFromCustomValues: body.mappedFromCustomValues ?? null,
      unmappedCustomValues: body.unmappedCustomValues ?? [],
      warnings: body.warnings ?? [],
      mergedWithExisting: Boolean(body.mergedWithExisting),
    };
  } catch (err) {
    if (err.reason) return { ok: false, reason: err.reason, detail: err.message };
    return { ok: false, reason: "provision_unreachable", detail: err.message };
  }
}

// ------------------------------------------------------------ plan/apply ----

async function readAccount(pit, locationId) {
  const [existingNames, customValues] = await Promise.all([
    loadExistingPropertyNames(pit, locationId),
    // provision() reads these again on its own; reading once here is only so the
    // brand check can happen BEFORE anything is planned.
    fetchCustomValues(pit, locationId),
  ]);
  const brandEntry = customValues.find((cv) => /custom_values\.wbrand_name/i.test(cv.fieldKey || ""));
  return { existingNames, accountBrand: brandEntry?.value ?? "" };
}

export async function planConfiguration(pit, locationId, intake, { brandName = null, extra = {}, rows = null, overwrite = false } = {}) {
  const selected = rows || (intake?.portfolio?.rows || []).filter((r) => r.include && !r.blocked);
  const { existingNames, accountBrand } = await readAccount(pit, locationId);

  const settings = settingsFrom(intake, { brandName, extra });
  const blockers = blockersFor(intake, { brandName, accountBrand, rows: selected });

  // The operator named one client and the client named another. That is not a
  // field to reconcile -- somebody is configuring the wrong account, which is
  // the same mistake as a brand mismatch against the account itself.
  for (const d of settings.disagreements) {
    if (d.slug !== "wbrand_name") continue;
    blockers.push({
      code: "brand_disagreement",
      detail: `You asked to configure "${d.kept}", but the client answered "${d.alsoSaid}" on the survey. Refusing until they agree.`,
    });
  }
  const properties = planProperties(selected, existingNames);

  // A dry run uses the same code path a real run does, so the preview cannot
  // drift from the write. expectBrand is passed only when the account already
  // has one -- on a fresh account there is nothing to assert against.
  const settingsPlan = blockers.length ? null : await provision(pit, locationId, {
    input: settings.input, dryRun: true, overwrite,
    expectBrand: blank(accountBrand) ? null : brandName,
  });

  return {
    locationId, brandName, accountBrand,
    freshAccount: blank(accountBrand),
    blockers,
    settings: { ...settings, plan: settingsPlan },
    properties: {
      toCreate: properties.toCreate.map((r) => ({ rowNumber: r.rowNumber, name: r.properties?.property_name ?? r.name })),
      skipped: properties.skipped,
    },
    calendars: checklistFor(intake?.portfolio, properties.toCreate),
    deploymentSteps: DEPLOYMENT_STEPS,
    plannedAt: new Date().toISOString(),
  };
}

export async function applyConfiguration(pit, locationId, intake, opts = {}, env = null) {
  const plan = await planConfiguration(pit, locationId, intake, opts);
  if (plan.blockers.length) {
    const err = new Error("Refusing to configure: " + plan.blockers.map((b) => b.detail).join(" "));
    err.status = 409;
    err.blockers = plan.blockers;
    throw err;
  }

  const selected = opts.rows || (intake?.portfolio?.rows || []).filter((r) => r.include && !r.blocked);
  const { existingNames, accountBrand } = await readAccount(pit, locationId);
  const { toCreate, skipped } = planProperties(selected, existingNames);

  // Settings first. If provisioning fails the properties are not created, which
  // leaves the account empty rather than half-configured -- an empty account is
  // obviously unfinished, a populated one with no settings looks done.
  const settings = settingsFrom(intake, { brandName: opts.brandName, extra: opts.extra || {} });
  const settingsResult = await provision(pit, locationId, {
    input: settings.input, dryRun: false, overwrite: Boolean(opts.overwrite),
    expectBrand: blank(accountBrand) ? null : opts.brandName,
  });

  const { created, failed } = await importProperties(pit, locationId, toCreate);
  const checklist = checklistFor(intake?.portfolio, toCreate);

  // Last, because it reads the Custom Values this run just wrote.
  const tenantRecord = env
    ? await provisionTenantRecord(env, {
        locationId, pit,
        invoiceSenderUserId: opts.invoiceSenderUserId,
        paypalSecretName: opts.paypalSecretName,
      })
    : { ok: false, reason: "not_attempted", detail: "No env passed to applyConfiguration." };

  return {
    locationId, brandName: opts.brandName,
    settings: { ...settings, result: settingsResult },
    properties: { created, failed, skipped },
    calendars: checklist,
    tenantRecord,
    // Said plainly, every time. The account is not finished when this returns.
    manualStepsRemaining: [
      ...(tenantRecord.ok ? [] : [`The invoicing Worker still has no tenant record for this account (${tenantRecord.reason}) -- it cannot price a booking until /admin/provision-tenant runs. ${tenantRecord.detail || ""}`.trim()]),
      ...(tenantRecord.warnings || []),
      ...(checklist.length
        ? [`Create ${checklist.length} rental calendar${checklist.length === 1 ? "" : "s"} by hand -- no API can do it.`] : []),
      ...settingsResult.needsAttention.map((slug) => `Fill ${slug} by hand (webhook or form URL).`),
      ...settings.missing.map((m) => `${m.label} has no source yet (${m.note}).`),
      ...DEPLOYMENT_STEPS.map((d) => d.step),
    ],
    deploymentSteps: DEPLOYMENT_STEPS,
    appliedAt: new Date().toISOString(),
  };
}
