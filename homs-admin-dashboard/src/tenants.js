// Multi-tenant lookup, mirroring homs-invoicing-worker's TENANTS KV convention
// (keyed by GHL locationId), but in a separate DASHBOARD_TENANTS namespace so
// this Worker never reads or writes the production invoicing worker's KV.
//
// DASHBOARD_TENANTS entry shape (per locationId key):
//   { "label": "DEMO-HOMS", "ghlPitSecretName": "GHL_PIT_DEMO_HOMS" }
//
// The PIT itself is never stored in KV -- only the name of the Worker secret
// that holds it, resolved dynamically via env[tenant.ghlPitSecretName].
//
// Note there is deliberately NO `plan` field here. See the plan gate below.

import { fetchLocation } from "./ghl.js";
import { invoicingFetch } from "./invoicing.js";
// The plan rules live in ONE file, shared with the invoicing Worker. Before
// this, each had its own copy of the product map and its own idea of what a
// lapsed subscription meant -- two definitions of one question, free to drift.
import {
  PLANS, PLAN_BY_STRIPE_PRODUCT, PLAN_FLOOR, PLAN_WHEN_NOT_SAAS, planFromLocation
} from "../../src/plan-policy.js";

export { PLANS, PLAN_BY_STRIPE_PRODUCT };

export async function getTenant(env, locationId) {
  if (!locationId) return null;
  return env.DASHBOARD_TENANTS.get(locationId, { type: "json" });
}

export function resolvePit(env, tenant) {
  if (!tenant?.ghlPitSecretName) return null;
  return env[tenant.ghlPitSecretName] || null;
}

// --- Plan gating -------------------------------------------------------------
//
// Yari, 2026-11-21: "I don't want drift. It needs to keep in check when a plan
// is up/downgraded."
//
// So the client's SUBSCRIPTION is the source of truth and it is read LIVE from
// GHL on demand. Nothing about the plan is stored here, which means there is
// no second copy that can fall out of step -- an upgrade or a downgrade is in
// effect on the next page load, with no webhook to fire and no sync to miss.
//
// This replaces an earlier design that stored `plan` on the tenant record and
// kept it fresh via a webhook. That was built on my own wrong claim that GHL
// did not expose a sub-account's plan anywhere. It does:
// settings.saasSettings.planDetails, on the sub-account record.
//
// It also buys something the stored field could not do at all: the subscription
// STATUS comes with it, so a cancelled or past-due client loses the paid tier
// automatically rather than keeping it until somebody notices.

// (plan constants now come from ../../src/plan-policy.js, imported above)

const CACHE_TTL_MS = 60_000;
const planCache = new Map();

/**
 * Resolve a sub-account's plan from its live subscription.
 *
 * Returns { plan, source, status?, productId? }. `source` is always specific
 * enough to explain a denial without reading the code:
 *   "subscription"              - read from an active/trialing subscription
 *   "no-tenant-record"          - locationId is not in DASHBOARD_TENANTS
 *   "no-pit"                    - tenant record names a secret that is not set
 *   "saas:<mode>"               - not a SaaS customer (e.g. "not_activated")
 *   "status:<status>"           - subscription exists but is not paying
 *   "unmapped-product:<id>"     - a plan nobody has added to the map
 *   "lookup-failed:<status>"    - GHL could not be reached; failed open
 */
export async function resolvePlan(env, locationId, deps = {}) {
  const now = deps.now ?? Date.now();
  const load = deps.fetchLocation ?? fetchLocation;
  const cache = deps.cache ?? planCache;

  if (!deps.noCache) {
    const hit = cache.get(locationId);
    if (hit && hit.expires > now) return hit.value;
  }

  const value = await computePlan(env, locationId, load, deps);
  // A demo override is never cached, and that is not an optimization choice.
  // This Map lives in ONE isolate. Cloudflare runs many, so the POST that
  // flips the plan and the GET that reads it routinely land in different ones
  // -- clearPlanCache() cannot reach the isolate serving the next request.
  // Caching the ONE account a demo runs on buys nothing and can only make the
  // switch look broken, so it is not cached.
  //
  // This is NOT the whole story about staleness, and the first version of this
  // comment claimed it was. KV is also eventually consistent: measured
  // 2026-12-09, `wrangler kv key get` returned "operate" while the Worker's
  // own read of the same key returned "control" in the same second, and
  // /admin/plan took ~15s to settle. No cache policy removes that. The tell
  // was arithmetic -- a 60s TTL cannot produce a 15s stale window, so the
  // cache was never a sufficient explanation.
  if (!deps.noCache && value.source !== "demo-override") {
    cache.set(locationId, { value, expires: now + CACHE_TTL_MS });
  }
  return value;
}


// A demo override, and ONLY for accounts this Worker's own lookup already
// decided are not SaaS customers -- the agency's own (HOMS, DEMO-HOMS) and any
// hand-provisioned account. Those are pinned to PLAN_WHEN_NOT_SAAS, which is
// right every day except a demo, when the entire point is to show a prospect
// what an Operate client sees and what upgrading adds.
//
// The invoicing Worker holds the switch (POST /admin/set-plan, which refuses
// any record not flagged demoMode), so there is ONE place to flip a tier and
// both gates move together. A paying client never reaches this code: their plan
// comes from their subscription and nothing stored can raise or lower it.
//
// Fails open to PLAN_WHEN_NOT_SAAS on any error, exactly as before -- a demo
// convenience must not become a new way for the dashboard to go dark.
async function demoOverride(env, locationId, deps) {
  const ask = deps.fetchDemoPlan ?? (async () => {
    const res = await invoicingFetch(env, "/admin/plan", { query: { locationId } });
    return res.ok ? await res.json() : null;
  });
  try {
    const body = await ask(locationId);
    if (body?.demoMode === true && PLANS.includes(body.plan)) {
      return { plan: body.plan, source: "demo-override", notSaasSource: null };
    }
  } catch {
    // fall through
  }
  return null;
}

async function notSaas(env, locationId, deps, source) {
  const demo = await demoOverride(env, locationId, deps);
  return demo ? { ...demo, notSaasSource: source } : { plan: PLAN_WHEN_NOT_SAAS, source };
}

async function computePlan(env, locationId, load, deps) {
  const tenant = deps.tenant ?? (await getTenant(env, locationId));
  if (!tenant) return await notSaas(env, locationId, deps, "no-tenant-record");

  const pit = resolvePit(env, tenant);
  if (!pit) return await notSaas(env, locationId, deps, "no-pit");

  let location;
  try {
    location = await load(pit, locationId);
  } catch (err) {
    // Fail OPEN. See PLAN_WHEN_NOT_SAAS.
    return await notSaas(env, locationId, deps, `lookup-failed:${err?.status ?? "error"}`);
  }

  // One shared rule, so this Worker and the invoicing Worker cannot disagree
  // about what a subscription entitles.
  const resolved = planFromLocation(location);

  // A "saas:" source means GHL has no active SaaS mode on this account -- the
  // agency's own, or one provisioned by hand -- which is the only case a demo
  // override applies to. A LAPSED subscription (source "status:...") is a real
  // customer and must never be liftable by anything stored.
  if (resolved.source.startsWith("saas:")) {
    return await notSaas(env, locationId, deps, resolved.source);
  }
  return resolved;
}

/**
 * Does this sub-account hold at least `required`?
 * Returns { ok, plan, source, required, ... } -- never a bare boolean, because
 * a caller that denies needs the plan and the source to say anything useful.
 */
export async function planAtLeast(env, locationId, required, deps = {}) {
  const resolved = await resolvePlan(env, locationId, deps);
  const have = PLANS.indexOf(resolved.plan);
  const need = PLANS.indexOf(required);
  if (need === -1) {
    // A typo in OUR OWN call site. Deny loudly rather than quietly allowing
    // everything, which is what a bare `have >= need` does when need is -1.
    return { ...resolved, ok: false, required: `invalid:${required}` };
  }
  return { ...resolved, ok: have >= need, required };
}

/** Clear the plan cache. Tests, and anything that changes a plan deliberately. */
export function clearPlanCache() {
  planCache.clear();
}

/**
 * The 403 body for a feature the sub-account's plan does not include.
 *
 * Deliberately NOT 401: apiFetch() in the page treats any 401 as an expired
 * session and opens the admin key prompt, so a plan denial would ask the reader
 * to re-enter a key that cannot help. Not 402 either -- "payment required"
 * reads as "this account is unpaid", which is wrong for an Operate client who
 * is paid up and simply on a smaller plan.
 */
export function planDenied({ feature, plan, source, required, status }) {
  return Response.json(
    {
      error: `${feature} is not included in this account's plan`,
      plan,
      required,
      planSource: source,
      subscriptionStatus: status ?? null,
      detail: `This account is on "${plan}". ${feature} is part of "${required}".`,
    },
    { status: 403 }
  );
}
