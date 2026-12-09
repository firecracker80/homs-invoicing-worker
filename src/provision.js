// provision.js — one-shot tenant onboarding.
//
// Today, onboarding a new client means typing the same information twice:
// once into GHL's Custom Values (when cloning the snapshot for the new
// sub-account), and again by hand into the TENANTS KV entry. This reads
// whatever's already filled in on the GHL side and builds/writes the KV
// entry from it, so the second pass collapses into one request.
//
//   GET  /admin/provision-tenant?locationId&ghlPit[&paypalSecretName]          -- dry run, never writes
//   POST /admin/provision-tenant?locationId&ghlPit[&paypalSecretName]&force    -- writes to TENANTS KV
//
// Admin-gated by the GLOBAL env.ADMIN_SECRET only (X-Admin-Secret header) --
// never tenant.adminSecret, since the tenant doesn't exist in KV yet.
//
// ghlPit is NOT read from a custom value. GHL never sees anything sitting in
// our KV (same reasoning as brandName's bug, and why the PIT itself doesn't
// belong in Custom Values at all -- see STATEMENTS.md), so there's no way to
// bootstrap the PIT from GHL's side. It has to be handed to this endpoint
// directly, once, and gets written into the resulting KV entry so the Worker
// can keep using it for its own outbound GHL calls afterward.
//
// The PayPal secret follows the same rule. wpaypal_secret_key is never copied
// out of GHL -- a plaintext credential in Custom Values is readable by every
// sub-account user and every read-scoped token. Put the secret in a Worker
// secret (wrangler secret put PAYPAL_SECRET_<X>) and pass its NAME as
// &paypalSecretName=. Retained on the tenant record for reference; nothing
// reads it since the Worker's own checkout was retired on 2026-10-16.
//
// fieldKey format, verified live 2026-09-11 against DEMO-HOMS and Luminara
// (all 19 values on both): GHL returns the merge-tag form,
// "{{ custom_values.wbrand_name }}", not the bare "wbrand_name". slugOf()
// extracts the slug; matching the raw string misses every value. Still run a
// GET first and check "unmappedCustomValues" before trusting a POST.

import { parseCancellationPolicy, deriveProcessingFeePct, deriveInvoiceStrategy } from "./policy.js";

const GHL_BASE = "https://services.leadconnectorhq.com";
const GHL_VERSION = "2021-07-28";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json" } });
}

// Constant-time: compare SHA-256 digests so length and early mismatch don't leak.
//
// The two emptiness guards here and in adminAuthorized are individually
// redundant and jointly load-bearing: TextEncoder encodes both undefined and ""
// as zero bytes, so without BOTH an empty X-Admin-Secret would hash equal to an
// unset ADMIN_SECRET and authorize. Removing either one alone kills nothing --
// no test can distinguish it, and that is a property of the pair, not a gap.
async function secretMatches(given, expected) {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected))
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// The operator's global secret, or -- when a tenant is passed -- that tenant's
// own. Both, never one replacing the other.
//
// A tenant-level secret that REPLACES the global is a bug this repo has already
// paid for: DEMO-HOMS has one, and reports.js records its manager statement
// 401'ing on 2026-10-01 for exactly that reason. /admin/seed-webhooks then
// reintroduced it on 2026-10-13 by importing the global-only check, so the key
// that works on every other endpoint was rejected. Every tenant carries its own
// adminSecret, so global-only locks all of them out.
//
// It grants nothing new: ADMIN_SECRET already provisions and reconfigures any
// account. Callers that run BEFORE a tenant exists (provisioning) pass no
// tenant and are global-only, which is not a policy difference -- there is
// simply no record to carry a secret yet.
export async function adminAuthorized(request, env, tenant = null) {
  const given = request.headers?.get?.("X-Admin-Secret") || "";
  if (!given) return false;
  for (const expected of [env.ADMIN_SECRET, tenant?.adminSecret]) {
    if (await secretMatches(given, expected)) return true;
  }
  return false;
}

// "{{ custom_values.wbrand_name }}" -> "wbrand_name". Bare keys pass through.
// Falls back to the display name only if fieldKey is absent.
function slugOf(cv) {
  const raw = String(cv.fieldKey || cv.name || "");
  const m = raw.match(/custom_values.([a-z0-9_]+)/i);
  return (m ? m[1] : raw).trim().toLowerCase();
}

// An empty Custom Value is not a value. GHL renders "never filled in" and
// "deliberately cleared" identically, so the only safe reading of a blank is
// that this account has nothing to say about the field -- and a field with
// nothing to say must not overwrite one that is already right.
const isBlankValue = (v) => v === undefined || v === null || String(v).trim() === "";

// "85" or "85%" -> 0.85. Already-a-fraction ("0.85") passes through unchanged.
// Always a percent, never a fraction -- deliberately NOT pctToFraction.
//
// pctToFraction reads anything <= 1 as already-fractional. For an owner split
// (70, 80, 85) that ambiguity never bites. For a processing fee it would, and
// in the guest's favour-reversing direction: a client writing 1 meaning "1%"
// would be read as 100%, and 0.5 meaning "half a percent" as 50%. The column
// and the custom value are both named %, so a percent is what this reads.
//
// Out of range returns null, which leaves processingFeePct null and lets
// deriveProcessingFeePct fall back rather than charging a guest a figure
// nobody can have meant. The import layer blocks it long before here.
function feePctFromPercent(raw) {
  const n = Number(String(raw).replace("%", "").trim());
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round((n / 100) * 10000) / 10000;
}

function pctToFraction(raw) {
  const n = Number(String(raw).replace("%", "").trim());
  if (!Number.isFinite(n)) return null;
  return n > 1 ? Math.round((n / 100) * 10000) / 10000 : n;
}

// GHL custom value fieldKey -> { tenantField, transform? }
import { PLAN_RANK, resolveTenantPlan, clearPlanCache } from "./plan.js";

const FIELD_MAP = {
  wadmin_secret: { tenantField: "adminSecret" },
  wbrand_name: { tenantField: "brandName" },
  // wcleaning_fee is no longer mapped: cleaning is a GHL-native Additional Fee.
  wcurrency: { tenantField: "currency" },
  // Rent kept on a cancellation, e.g. "24h 50%, 5d 20%, check-in 100%". Blank = full refund.
  //
  // The one field where blank carries meaning, so it is exempt from the guard
  // below: an empty policy parses to no tiers and checkedInChargePct 0, which
  // is a real instruction -- refund everything, always. Skipping it would keep
  // whatever restrictive policy KV happened to hold and charge guests under a
  // policy the account has explicitly cleared.
  wcancellation_policy: { tenantField: "cancellationPolicy", transform: parseCancellationPolicy, blankIsMeaningful: true },
  wghl_cancelation_url: { tenantField: "ghlCancellationUrl" },
  wghl_deposit_url: { tenantField: "ghlDepositRefundUrl" },
  wghl_payment_confirmation_url: { tenantField: "ghlPaymentConfirmedUrl" },
  wghl_reschedule_url: { tenantField: "ghlRescheduleUrl" },
  wlocale: { tenantField: "locale" },
  wmanager: { tenantField: "managerName" },
  // Which HOMS plan the account is on: operate | report | control. Read by
  // plan.js to gate statements, the P&L view and expense approval. No
  // transform on purpose -- plan.js treats anything it does not recognize as
  // absent, and absent is refused, so a typo here fails closed rather than
  // being guessed into the nearest tier.
  wplan: { tenantField: "plan" },
  wowner_revenue_split: { tenantField: "ownerPct", transform: pctToFraction },
  // The account's own processing-fee rate. Set here, it WINS over
  // deriveProcessingFeePct, which already stands aside for an explicit value
  // (policy.js) -- so the derivation stays what it always was: the fallback for
  // an account that has not stated one.
  wprocessing_fee_pct: { tenantField: "processingFeePct", transform: feePctFromPercent },
  wpaypal_client_id: { tenantField: "paypalClientId" },
  // Read by payment.js to verify PayPal webhook signatures -- without it
  // every webhook fails verification.
  wpaypal_webhook: { tenantField: "paypalWebhookId" },
  // Not read by Worker code yet; mapped so they land in KV under the same
  // names Luminara's entry already uses, ready for payout automation.
  wowner_paypal_email: { tenantField: "ownerPaypalEmail" },
  wmgr_paypal_email: { tenantField: "managerPaypalEmail" },
  wproperty_owner: { tenantField: "ownerName" },
  wwebhook_secret: { tenantField: "webhookSecret" },
  // Per-recipient statement tokens. Scoped to one recipient each on purpose:
  // an owner link must not open the manager numbers.
  wowner_report_token: { tenantField: "ownerReportToken" },
  wmanager_report_token: { tenantField: "managerReportToken" }
  // wlocation_id is the KV key itself, not a JSON field -- deliberately
  // not mapped. wpaypal_secret_key is deliberately not mapped either -- see
  // SKIPPED_SENSITIVE and the header comment.
};

// Present in GHL but never copied into KV. Reported by slug only, value
// withheld, so the response doesn't echo a credential back either.
const SKIPPED_SENSITIVE = new Set(["wpaypal_secret_key", "wauthorization_pin"]);

// Still present in older client accounts, no longer read by the Worker.
const RETIRED = new Set(["wcleaning_fee"]);

async function fetchCustomValues(locationId, ghlPit) {
  const res = await fetch(`${GHL_BASE}/locations/${locationId}/customValues`, {
    headers: { Authorization: `Bearer ${ghlPit}`, Version: GHL_VERSION, Accept: "application/json" }
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`GHL GET /locations/${locationId}/customValues -> ${res.status} ${JSON.stringify(data).slice(0, 500)}`);
    err.status = res.status;
    throw err;
  }
  return data.customValues || [];
}

// Custom values whose ABSENCE is a defect rather than a default.
//
// Not the same thing as blank. A blank wcancellation_policy is a real
// instruction -- refund everything, always -- and FIELD_MAP marks it
// blankIsMeaningful for that reason. An ABSENT one means nobody ever set the
// account's terms, and the Worker cannot tell the difference between "no
// terms" and "no restrictions": with no policy it returns empty tiers and a 0%
// checked-in charge, so every cancellation is a full refund at any time, after
// check-in included, with nothing logged.
//
// Found on Luminara 2026-12-04 (retired, so no money was lost): the full W*
// set -- webhook secret, PayPal, report tokens, cleaning fee -- and no
// wcancellation_policy at all. Nothing in provisioning noticed, because an
// absent custom value never enters the loop below.
//
// The client states their cancellation policy in the onboarding workbook
// (ACCOUNT_COLUMNS.cancellationPolicy), and the intake already raises a
// `missing` disagreement when that column is empty. So by the time an account
// is being provisioned the answer EXISTS -- an absent custom value means it
// was lost between the workbook and GHL, which is a pipeline failure worth
// stopping for, not a client who declined to answer.
//
// One entry on purpose. Most W* values are legitimately optional (not every
// client has experiences or add-ons), and a required list that over-reaches
// would block real provisioning. This one earns its place by being wrong
// SILENTLY and in money. Add to it only on the same evidence.
const REQUIRED_FIELDS = new Map([
  ["wcancellation_policy",
   "the account has no cancellation terms, so every cancellation would be a 100% refund at any time -- " +
   "after check-in included -- with nothing logged. Set it to one of: " +
   "flexible, moderate, limited, firm, strict (the name is expanded by the Worker), " +
   "or to the client's own policy sentence. It comes from the Cancellation Policy column of the onboarding workbook."],
]);

export function buildTenantFromCustomValues(customValues, ghlPit, paypalSecretName) {
  const tenant = { ghlPit, bookingWorkerEnabled: true };
  if (paypalSecretName) tenant.paypalSecretName = paypalSecretName;
  const mapped = [];
  const unmapped = [];
  const skippedSensitive = [];
  const policyProblems = [];
  const blank = [];

  // Which required fields the account actually HAS. A key present but blank
  // counts as present: blank is an instruction, and silently re-reading it as
  // "missing" would overwrite a policy the account has deliberately cleared.
  const presentKeys = new Set(customValues.map((cv) => slugOf(cv)));
  const missingRequired = [...REQUIRED_FIELDS]
    .filter(([key]) => !presentKeys.has(key))
    .map(([key, consequence]) => ({ fieldKey: key, consequence }));

  for (const cv of customValues) {
    const key = slugOf(cv);
    if (key === "wlocation_id" || RETIRED.has(key)) continue;
    if (SKIPPED_SENSITIVE.has(key)) { skippedSensitive.push(key); continue; }
    const rule = FIELD_MAP[key];
    if (!rule) { unmapped.push({ fieldKey: cv.fieldKey, name: cv.name, value: cv.value }); continue; }
    // Left unset rather than written blank, so the merge below keeps whatever
    // the existing KV entry holds. Found on Luminara 2026-09-26: WProperty
    // Owner and WManager are both empty there, and a force run would have
    // written "" over "Yajahira Velazquez" and "Maguisthel Fabian" -- stripping
    // the names off every owner and manager statement the account produces,
    // with a clean 200 and nothing in the response to say it had happened.
    if (isBlankValue(cv.value) && !rule.blankIsMeaningful) {
      blank.push({ fieldKey: cv.fieldKey, name: cv.name, tenantField: rule.tenantField });
      continue;
    }
    const value = rule.transform ? rule.transform(cv.value) : cv.value;
    if (value?.unparsed) {
      // A CUSTOM POLICY IS NOT A PARSE FAILURE (2026-12-08).
      //
      // "could not read" is the right warning for one bad clause among good
      // ones -- somebody mistyped a rule and the account is priced wrong. It
      // is the WRONG warning for an owner who wrote their whole policy in
      // their own words, which is a supported choice: HOMS stores and shows
      // the owner's terms and never authors them.
      //
      // Reporting it either way would train whoever provisions accounts to
      // ignore the line, and the real mistyped-clause case is the one that
      // costs money silently. So the two are separated, and the custom case
      // says what actually follows from it: every cancellation on this account
      // stops for the manager's figure.
      if (value.kind === "custom") {
        policyProblems.push(
          `${cv.name || key}: written in the owner's own words, so the Worker cannot price it. ` +
          "This is supported -- cancellations and shortenings on this account return 409 " +
          "manager_decision_required with the terms, and settle only once a manager sends " +
          'the share to keep (e.g. override "35%"). No refund is ever computed from this text.');
      } else {
        for (const part of value.unparsed) policyProblems.push(`${cv.name || key}: could not read "${part}"`);
      }
      delete value.unparsed;
    }
    tenant[rule.tenantField] = value;
    mapped.push({ fieldKey: cv.fieldKey, tenantField: rule.tenantField, value });
  }

  // gateway isn't itself a custom value -- infer it from what got mapped,
  // since guessing a payment processor wrong would misroute live payments.
  if (tenant.paypalClientId && tenant.paypalSecretName) tenant.gateway = "paypal";

  return { tenant, mapped, unmapped, skippedSensitive, policyProblems, blank, missingRequired };
}

export async function handleProvisionTenant(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);

  const url = new URL(request.url);
  const locationId = url.searchParams.get("locationId");
  const ghlPit = url.searchParams.get("ghlPit");
  const force = url.searchParams.get("force") === "true";
  // Deliberately NOT covered by &force. force answers "a tenant already
  // exists, merge into it"; this answers "this account has no cancellation
  // terms, provision it anyway". Sharing one flag would let a routine re-run
  // of an existing account silently carry a missing policy past the guard.
  const allowMissingRequired = url.searchParams.get("allowMissingRequired") === "true";
  const paypalSecretName = url.searchParams.get("paypalSecretName") || null;
  // send-invoice requires a userId. A Rental Booking trigger has no user in
  // context so the {{user.id}} merge tag resolves to nothing every time, and
  // without a fallback the Worker cannot send an invoice for a real guest at
  // all -- it threw on the first line and three live bookings went out unpriced
  // on 2026-09-26.
  //
  // It is not derivable here: /users/search requires an agency companyId, which
  // a location-scoped PIT does not carry. So it rides along with the PIT, which
  // is already handed over exactly once, and its absence is reported loudly.
  const invoiceSenderUserId = url.searchParams.get("invoiceSenderUserId") || null;
  if (!locationId) return json({ error: "locationId is required" }, 400);
  if (!ghlPit) return json({ error: "ghlPit is required -- can't fetch GHL's custom values without it, and it can't come from a custom value itself (see provision.js's header comment)" }, 400);
  if (!env.TENANTS) return json({ error: "TENANTS KV binding missing" }, 500);

  let customValues;
  try {
    customValues = await fetchCustomValues(locationId, ghlPit);
  } catch (err) {
    return json({ error: err.message }, err.status || 502);
  }

  const { tenant: provisioned, mapped, unmapped, skippedSensitive, policyProblems, blank, missingRequired } = buildTenantFromCustomValues(customValues, ghlPit, paypalSecretName);
  if (invoiceSenderUserId) provisioned.invoiceSenderUserId = invoiceSenderUserId;

  // Names a secret that isn't set on this Worker -> payments would fail at
  // auth time. Surface it now rather than at the first guest checkout.
  const warnings = [...policyProblems];
  // Named in warnings as well as in its own field, so a dry run reads as a
  // problem rather than as a quiet omission -- and so an overridden write
  // still says what was overridden.
  for (const m of missingRequired) warnings.push(`REQUIRED custom value ${m.fieldKey} is ABSENT: ${m.consequence}`);
  if (paypalSecretName && !env[paypalSecretName]) {
    warnings.push(`paypalSecretName "${paypalSecretName}" is not set as a Worker secret on this environment -- run: wrangler secret put ${paypalSecretName}`);
  }
  if (provisioned.paypalClientId && !paypalSecretName) {
    warnings.push("PayPal client ID found but no &paypalSecretName= given -- gateway not inferred. The PayPal secret is never read from GHL custom values.");
  }
  const existing = await env.TENANTS.get(locationId, { type: "json" });
  const isWrite = request.method === "POST";

  // A blank that shadows a populated KV field is the case worth saying out loud:
  // GHL and the Worker now disagree about that field, and provisioning is the
  // only moment anything is in a position to notice.
  for (const b of blank) {
    if (existing && !isBlankValue(existing[b.tenantField])) {
      warnings.push(
        `${b.name || b.fieldKey} is empty in GHL, so ${b.tenantField} keeps the value already in KV rather than being cleared. ` +
        `GHL and the Worker disagree on this field -- fill it in GHL, or accept that KV is the source for it.`
      );
    }
  }

  // Stated as a warning rather than a failure: an account with everything else
  // right is still worth provisioning. But it cannot send an invoice to a real
  // guest until this is set, and nothing else in the system will say so.
  if (!invoiceSenderUserId && !existing?.invoiceSenderUserId) {
    warnings.push(
      "No invoiceSenderUserId. send-invoice requires a userId, and a rental booking has no user in context " +
      "for {{user.id}} to resolve -- so every guest invoice will fail to send until this is set. " +
      "Pass &invoiceSenderUserId=<a GHL user id in this location>."
    );
  }

  // The guard. A dry run always reports missingRequired and never blocks --
  // it exists to be looked at before writing.
  if (isWrite && missingRequired.length && !allowMissingRequired) {
    return json({
      error: `Refusing to provision ${locationId}: ${missingRequired.length} required custom value(s) are absent from the GHL account.`,
      missingRequired,
      howToFix: "Create the custom value in GHL (Settings > Custom Values) and re-run. " +
        "If the account genuinely has to go live without it, pass &allowMissingRequired=true -- " +
        "deliberately separate from &force, so merging an existing tenant cannot wave this through.",
    }, 422);
  }

  if (isWrite && existing && !force) {
    return json({
      error: `A tenant already exists at locationId ${locationId}. Pass &force=true to merge the provisioned fields into it (provisioned values overwrite matching existing fields; anything only in the existing entry is kept).`,
      existingKeys: Object.keys(existing)
    }, 409);
  }

  // Processing fee, derived rather than read: no custom value carries it, and
  // the Worker's fee line exists only to recover what PayPal takes. See
  // deriveProcessingFeePct in policy.js for why wpaypal_client_id is the signal
  // and why gateway, invoiceStrategy and the *_paypal_email values are not.
  //
  // Applied here and not in buildTenantFromCustomValues because it has to see
  // the EXISTING entry: a rate somebody set on purpose must survive a re-run,
  // and provisioned fields overwrite existing ones in the merge below.
  // Derived together on purpose: writing an account's PayPal Custom Values is
  // the moment it becomes a paying account, and it needs the strategy and the
  // fee set in the same breath (Yari, 2026-10-15). Neither overwrites a value
  // somebody set deliberately.
  const strategyDerived = deriveInvoiceStrategy(provisioned, existing);
  if (strategyDerived) provisioned.invoiceStrategy = strategyDerived.value;

  const feeDerived = deriveProcessingFeePct(provisioned, existing);
  if (feeDerived) {
    provisioned.processingFeePct = feeDerived.value;
    // Worth saying out loud when it turns the fee ON: it puts a new 6% line on
    // every guest invoice this account sends.
    if (feeDerived.value > 0) {
      warnings.push(
        `processingFeePct set to ${feeDerived.value} (${feeDerived.reason}). Every guest invoice will carry a ${(feeDerived.value * 100).toFixed(0)}% processing-fee line. ` +
        "If this account also has a native Additional Fee for processing on its calendars, the guest is charged twice -- remove the native one."
      );
    }
  }

  const finalTenant = existing ? { ...existing, ...provisioned } : provisioned;

  if (!isWrite) {
    return json({ dryRun: true, locationId, wouldWrite: finalTenant, mappedFromCustomValues: mapped, unmappedCustomValues: unmapped, blankCustomValues: blank, skippedSensitive, warnings, ...(missingRequired.length ? { missingRequired } : {}), ...(feeDerived ? { processingFeeDerived: feeDerived } : {}), ...(strategyDerived ? { invoiceStrategyDerived: strategyDerived } : {}), tenantAlreadyExists: Boolean(existing) });
  }

  await env.TENANTS.put(locationId, JSON.stringify(finalTenant));
  return json({ dryRun: false, locationId, written: finalTenant, mappedFromCustomValues: mapped, unmappedCustomValues: unmapped, blankCustomValues: blank, skippedSensitive, warnings, ...(missingRequired.length ? { missingRequired } : {}), ...(feeDerived ? { processingFeeDerived: feeDerived } : {}), ...(strategyDerived ? { invoiceStrategyDerived: strategyDerived } : {}), mergedWithExisting: Boolean(existing) });
}

// --- demo plan switch ------------------------------------------------------
// POST /admin/set-plan   ?locationId=...&plan=operate|report|control
//
// Flips a tenant's plan in KV directly, so DEMO-HOMS can be shown on all three
// tiers in one sitting. The alternative -- editing wplan in GHL and
// re-provisioning between each tier -- is too slow to do in front of someone.
//
// Two guards, because this writes entitlement:
//   1. Admin secret, same as /cancel and /reconcile.
//   2. The tenant record must carry demoMode: true. A real client's plan cannot
//      be flipped by this route even by someone holding the admin secret --
//      their plan only moves through provisioning, from what they bought.
//
// demoMode lives in KV and NOT as a GHL custom value on purpose: a wdemo_mode
// custom value in DEMO-HOMS would travel in the snapshot and land switched-on
// in every client account built from it. KV records are per-account and do not
// travel.
//
// POST only: it writes, and a GET that writes is the kind of thing a link
// preview or a retry-on-timeout fires by accident.
export async function handleSetPlan(request, env) {
  const url = new URL(request.url);
  let body = {};
  try { body = await request.json(); } catch { /* query-string form is fine */ }

  const locationId = url.searchParams.get("locationId") || body.locationId;
  const requested = String(url.searchParams.get("plan") ?? body.plan ?? "").trim().toLowerCase();
  if (!locationId) return json({ error: "locationId is required" }, 400);

  const tenant = await env.TENANTS.get(locationId, { type: "json" });
  if (!tenant) return json({ error: `Unknown locationId: ${locationId}` }, 404);
  if (!(await adminAuthorized(request, env, tenant))) return json({ error: "Unauthorized" }, 401);

  // After auth, so an unauthorized caller cannot use this to discover which
  // accounts are demos.
  if (tenant.demoMode !== true) {
    return json({
      error: "not_a_demo_tenant",
      locationId,
      message: "This route only moves the plan on a tenant flagged demoMode. A real account's plan comes from provisioning, from what they bought."
    }, 403);
  }

  if (!Object.prototype.hasOwnProperty.call(PLAN_RANK, requested)) {
    return json({
      error: "unknown_plan",
      given: requested || null,
      allowed: Object.keys(PLAN_RANK)
    }, 400);
  }

  const previousPlan = tenant.plan ?? null;
  await env.TENANTS.put(locationId, JSON.stringify({ ...tenant, plan: requested }));
  // Without this the flip is invisible for up to 60s and reads as a broken
  // switch -- the one thing a demo cannot afford.
  clearPlanCache();
  return json({ locationId, plan: requested, previousPlan, demoMode: true });
}

// --- plan lookup -----------------------------------------------------------
// GET /admin/plan?locationId=...  ->  { locationId, plan, demoMode }
//
// Exists for the dashboard, which runs its own plan gate resolved LIVE from the
// client's Stripe subscription -- a better source than a stored field, with no
// sync step to drift. But that resolution hard-wires the agency's own accounts
// (HOMS, DEMO-HOMS) to "control", because they are not subscribers and never
// will be. Correct for every day except a demo, when the whole point is to show
// what an Operate client sees.
//
// So the dashboard asks here, and only for accounts its own lookup said are not
// SaaS customers. A paying client's path is untouched: their plan still comes
// from their subscription, and nothing stored here can raise or lower it.
//
// Admin-gated: this reports what an account is entitled to.
export async function handleGetPlan(request, env) {
  const url = new URL(request.url);
  const locationId = url.searchParams.get("locationId");
  if (!locationId) return json({ error: "locationId is required" }, 400);

  const tenant = await env.TENANTS.get(locationId, { type: "json" });
  if (!tenant) return json({ error: `Unknown locationId: ${locationId}` }, 404);
  if (!(await adminAuthorized(request, env, tenant))) return json({ error: "Unauthorized" }, 401);

  // The RESOLVED plan, not the stored field: for a paying client that is their
  // live subscription, and the stored field is not consulted at all.
  const resolved = await resolveTenantPlan(env, locationId, { tenant });
  return json({
    locationId,
    plan: resolved.plan,
    source: resolved.source,
    subscriptionStatus: resolved.status ?? null,
    demoMode: tenant.demoMode === true
  });
}
