// plan.js — which HOMS plan a tenant is on, and what that plan is allowed to reach.
//
// Context (homs-tier-split-and-gating.md, re-checked 2026-12-08): the SaaS
// Configurator gates billing, the snapshot and GHL-native features, but it
// cannot gate code running on Cloudflare or in AI Studio. Before this module
// every tenant got byte-identical behaviour from the Worker regardless of what
// they paid: an Operate client could open a manager P&L.
//
// The tier contents are public on bookhoms.com/checkout, so the mapping below
// is not an invention -- it is the published split:
//   operate  -- bookings, invoices, payments, deposits, cancellations
//   report   -- + statements, the P&L view, expense approval
//   control  -- + Conversation AI, receipt reading
//
// Conversation AI and receipt reading have no route in this Worker (they are
// GHL-native and AI-Studio-side), so "control" has no boundary to enforce here
// yet. It is in the rank so the ordering is complete and so a control tenant
// passes every report-level check.
//
// DENY BY DEFAULT. A tenant record with no `plan` is refused anything above
// operate. This is deliberate and it is the whole point: the failure that
// exists today is that an unset field silently grants everything. An unset
// plan is not evidence of entitlement, it is absence of evidence.
export const PLAN_RANK = { operate: 1, report: 2, control: 3 };

// The tenant's plan, normalized, or null when absent/unrecognized.
// A value we do not recognize is treated as absent rather than as the nearest
// match: guessing which plan "Report+" or "pro" meant would be the same silent
// grant this module exists to remove.
export function planOf(tenant) {
  const raw = String(tenant?.plan ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLAN_RANK, raw) ? raw : null;
}

export function planAllows(tenant, minimum) {
  const current = planOf(tenant);
  if (!current) return false;
  const floor = PLAN_RANK[minimum];
  if (!floor) throw new Error(`Unknown minimum plan: ${minimum}`);
  return PLAN_RANK[current] >= floor;
}

// null when allowed; otherwise { status, body } for the caller to pass to its
// own json() helper. Returns a payload rather than a Response because each
// module in this Worker defines its own json().
//
// 402 rather than 403: this is not "you may never", it is "your plan does not
// include this" -- a billing state, and the dashboard can act on it.
export function planDenial(tenant, minimum, feature) {
  if (planAllows(tenant, minimum)) return null;
  const current = planOf(tenant);
  return {
    status: 402,
    body: {
      error: "plan_required",
      feature,
      requires: minimum,
      plan: current || "unset",
      message: current
        ? `${feature} is included from the ${minimum} plan up; this account is on ${current}.`
        : `${feature} is included from the ${minimum} plan up. This account has no plan set, so it is refused by default -- set wplan in GHL and re-provision the tenant.`
    }
  };
}
