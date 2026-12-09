// plan-policy.js -- the plan rules BOTH Workers obey. No imports on purpose:
// homs-admin-dashboard imports this file directly, and it must not drag the
// invoicing Worker's ghl.js into its bundle.
//
// planOf lives here rather than in plan.js because demoPlanOf needs it and the
// dashboard needs demoPlanOf.

export const PLAN_RANK = { operate: 1, report: 2, control: 3 };

// A plan string, normalized, or null when absent/unrecognized. An unrecognized
// value is treated as absent rather than snapped to the nearest match: guessing
// what "Report+" or "pro" meant would be the same silent grant this module
// exists to remove.
export function planOf(holder) {
  const raw = String(holder?.plan ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLAN_RANK, raw) ? raw : null;
}

// ---------------------------------------------------------------------------
// THE SHARED POLICY. homs-admin-dashboard imports this file so there is exactly
// one copy of the product->plan map and one definition of what a lapsed or
// unmapped subscription means.
//
// Why this is shared rather than each Worker asking the other: the two have
// SEPARATE tenant stores. The dashboard's DASHBOARD_TENANTS holds 6 records,
// the invoicing Worker's TENANTS holds 3 -- HOMS and DTCS exist only in the
// dashboard. If either delegated to the other, every account the other had not
// heard of would fail open, which is precisely the silent grant this gate
// exists to remove. Sharing the policy costs no network hop and cannot drift.
// ---------------------------------------------------------------------------

export const PLANS = ["operate", "report", "control"];

// Keyed on the STRIPE PRODUCT id, and that choice matters (Yari, 2026-11-21).
// The monthly and annual prices of one plan are two different price ids, and a
// price id changes whenever the price is edited. GHL's own saasPlanId is not
// stable either -- it can be regenerated. The Stripe product survives all of
// that, so it is the only durable key.
export const PLAN_BY_STRIPE_PRODUCT = {
  prod_Vex1k1bjvv40dI: "operate",
  prod_VexLcVjcq98VFz: "report",
  prod_VexU1CINuAU0tr: "control",
};

// Anything else -- canceled, past_due, unpaid, incomplete, paused -- is not a
// paying subscription, whatever it once was.
export const ENTITLED_STATUSES = new Set(["active", "trialing"]);

// Where a lapsed or unrecognised subscription lands. Not "no access": they are
// still a client with data, and cutting a past_due account off from its own
// bookings mid-dunning helps nobody. They lose the paid tier, not the product.
export const PLAN_FLOOR = PLANS[0];

// What an account that is NOT a SaaS customer gets: the agency's own accounts
// (HOMS, DEMO-HOMS, DTCS) and any client provisioned by hand. They are not
// subscribers and never will be, so gating them would take statements away from
// the people who built them. Also the fail-open value when the lookup itself
// fails: a GHL outage must not read as "your statements are gone" to a paying
// client, and a brief over-grant during an outage is the cheaper error by a
// wide margin.
export const PLAN_WHEN_NOT_SAAS = "control";

// The plan a GHL location object entitles, with the reason. Pure: callers do
// their own fetching and caching, which is why the two Workers can share it
// despite holding different tenant stores and different PIT plumbing.
export function planFromLocation(location) {
  const saas = location?.settings?.saasSettings;
  if (!saas || saas.saasMode !== "activated") {
    return { plan: PLAN_WHEN_NOT_SAAS, source: `saas:${saas?.saasMode ?? "none"}` };
  }

  const status = saas.planDetails?.subscriptionStatus ?? null;
  if (!ENTITLED_STATUSES.has(status)) {
    return { plan: PLAN_FLOOR, source: `status:${status ?? "none"}`, status };
  }

  const productId = saas.planDetails?.productId ?? null;
  const plan = PLAN_BY_STRIPE_PRODUCT[productId];
  if (!plan) {
    // A real subscription on a plan nobody mapped. Falling to the floor denies
    // a paying client, which they will report within the day. Falling to the
    // ceiling grants a tier nobody paid for, which is silent and permanent.
    return { plan: PLAN_FLOOR, source: `unmapped-product:${productId ?? "none"}`, status, productId };
  }

  return { plan, source: "subscription", status, productId };
}

// A demo account's pinned plan, or null. ONLY honoured when the record is
// explicitly flagged demoMode -- a stored plan must never be able to raise or
// lower what a paying client bought, which is the drift this whole module
// exists to prevent.
export function demoPlanOf(tenant) {
  if (tenant?.demoMode !== true) return null;
  const p = planOf(tenant);
  return p ? { plan: p, source: "demo-override" } : null;
}
