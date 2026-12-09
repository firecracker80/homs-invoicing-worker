// plan.js -- which HOMS plan an account holds, and what that plan reaches.
//
// THE SOURCE OF TRUTH IS THE CLIENT'S LIVE SUBSCRIPTION, not a stored field.
// That is a correction of this file's first version (2026-12-09), which gated
// on `tenant.plan` in KV while the dashboard gated on the subscription. Two
// sources for one question disagree the moment a client upgrades: the
// subscription moves immediately, the stored copy only at the next provision.
// The dashboard would then allow a statement that this Worker refuses, and the
// client would see a broken panel instead of the upgrade they just paid for.
// A downgrade drifts the other way, which is worse, because it is silent.
//
// So nothing stored can raise or lower what a paying client bought. The one
// stored value still honoured is a DEMO override, and only on a record
// explicitly flagged demoMode -- see demoPlanOf.
//
// The published split (bookhoms.com/checkout) decides the boundaries:
//   operate  -- bookings, invoices, payments, deposits, cancellations
//   report   -- + statements, the P&L view, expense approval
//   control  -- + Conversation AI, receipt reading
//
// Conversation AI and receipt reading are GHL-native and AI-Studio-side, so
// "control" has no boundary to enforce here yet; it is in the rank so a control
// tenant passes every report-level check.
import { fetchLocation } from "./ghl.js";
import {
  PLAN_RANK, planOf, PLANS, PLAN_BY_STRIPE_PRODUCT, ENTITLED_STATUSES,
  PLAN_FLOOR, PLAN_WHEN_NOT_SAAS, planFromLocation, demoPlanOf
} from "./plan-policy.js";

export {
  PLAN_RANK, planOf, PLANS, PLAN_BY_STRIPE_PRODUCT, ENTITLED_STATUSES,
  PLAN_FLOOR, PLAN_WHEN_NOT_SAAS, planFromLocation, demoPlanOf
};

// 60s, matching the dashboard. Long enough that a page of panels costs one
// lookup, short enough that an upgrade is visible while the client is still
// looking at the screen they bought it on.
const CACHE_TTL_MS = 60_000;
const planCache = new Map();
export function clearPlanCache() { planCache.clear(); }

export async function resolveTenantPlan(env, locationId, deps = {}) {
  const now = deps.now ?? Date.now();
  const cache = deps.cache ?? planCache;
  if (!deps.noCache) {
    const hit = cache.get(locationId);
    if (hit && hit.expires > now) return hit.value;
  }
  const value = await computeTenantPlan(env, locationId, deps);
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

async function computeTenantPlan(env, locationId, deps) {
  const tenant = deps.tenant !== undefined
    ? deps.tenant
    : await env.TENANTS.get(locationId, { type: "json" });
  if (!tenant) return { plan: PLAN_WHEN_NOT_SAAS, source: "no-tenant-record" };

  // A demo override, and ONLY where the account is not a paying customer.
  // Deliberately NOT checked first: a demoMode flag must not be a way to lift
  // or lower a live subscription, which is the same rule the dashboard follows.
  // Keeping the two identical is the point of sharing plan-policy.js.
  const notSaas = (source) => demoPlanOf(tenant) ?? { plan: PLAN_WHEN_NOT_SAAS, source };

  const pit = tenant.ghlPit || (tenant.ghlPitSecretName && env[tenant.ghlPitSecretName]);
  if (!pit) return notSaas("no-pit");

  const load = deps.fetchLocation ?? fetchLocation;
  let location;
  try {
    location = await load(pit, locationId);
  } catch (err) {
    // Fail OPEN. See PLAN_WHEN_NOT_SAAS.
    return notSaas(`lookup-failed:${err?.status ?? "error"}`);
  }

  const resolved = planFromLocation(location);
  // "saas:" means no active SaaS mode -- the agency's own accounts and any
  // hand-provisioned one. A LAPSED subscription ("status:...") is a real
  // customer and is never liftable by anything stored.
  return resolved.source.startsWith("saas:") ? notSaas(resolved.source) : resolved;
}

/**
 * Does this account hold at least `required`?
 * Returns the whole resolution, never a bare boolean, because a caller that
 * denies needs the plan and the source to say anything useful -- and because
 * "allowed" and "allowed because the lookup failed open" must be tellable
 * apart from the outside.
 */
export async function planAtLeast(env, locationId, required, deps = {}) {
  const floor = PLAN_RANK[required];
  if (!floor) throw new Error(`Unknown required plan: ${required}`);
  const r = await resolveTenantPlan(env, locationId, deps);
  return { ...r, required, ok: (PLAN_RANK[r.plan] ?? 0) >= floor };
}

// null when allowed; otherwise { status, body } for the caller to pass to its
// own json() helper -- each module in this Worker defines one.
//
// 402 rather than 403: this is not "you may never", it is "your plan does not
// include this" -- a billing state the dashboard can act on.
export function planDenial(gate, feature) {
  if (gate.ok) return null;
  return {
    status: 402,
    body: {
      error: "plan_required",
      feature,
      requires: gate.required,
      plan: gate.plan,
      planSource: gate.source,
      subscriptionStatus: gate.status ?? null,
      message: `${feature} is included from the ${gate.required} plan up; this account is on ${gate.plan}.`
    }
  };
}

