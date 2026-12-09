// The plan gate. The published split (bookhoms.com/checkout) puts statements,
// the P&L view and expense approval at Report and up.
//
// THE SOURCE OF TRUTH IS THE LIVE SUBSCRIPTION. This file's first version
// gated on a stored `tenant.plan` while the dashboard gated on the
// subscription -- two answers to one question, which disagree the moment a
// client upgrades or lapses. Case 4 below is the one that pins the fix: a
// stored plan cannot raise OR lower what the subscription says.
//
// The policy itself lives in src/plan-policy.js and is imported by BOTH
// Workers, so the product map and the meaning of a lapsed subscription cannot
// drift apart. Cases 2-3 cover that shared policy; the dashboard's
// test-plan-gating.mjs covers its own plumbing over the same module.
import assert from "node:assert";
import { planOf, planAtLeast, planDenial, resolveTenantPlan, clearPlanCache } from "./src/plan.js";
import { planFromLocation, PLAN_BY_STRIPE_PRODUCT, PLANS } from "./src/plan-policy.js";
import { handleOwnerStatement } from "./src/reports.js";
import { handleSetPlan } from "./src/provision.js";

const loc = (saasSettings) => ({ id: "L1", settings: { saasSettings } });
const subscribed = (productId, subscriptionStatus = "active") => loc({
  saasMode: "activated",
  planDetails: { productId, subscriptionStatus, priceId: "price_x", subscriptionId: "sub_x" },
});
// A tenant the gate can resolve: has a PIT, so the subscription gets read.
const tenantWith = (extra = {}) => ({ ghlPit: "pit", ...extra });
const envFor = (tenant) => ({ TENANTS: { get: async () => tenant } });
const resolve = (tenant, location, extra = {}) => {
  clearPlanCache();
  return resolveTenantPlan(envFor(tenant), "L1", {
    tenant, noCache: true, fetchLocation: async () => location, ...extra,
  });
};

{
  assert.equal(planOf({ plan: "report" }), "report", "a known plan reads back");
  assert.equal(planOf({ plan: "  CONTROL " }), "control", "case and padding are normalized");
  assert.equal(planOf({}), null, "an absent plan is null, not a default");
  assert.equal(planOf({ plan: "pro" }), null, "an unrecognized plan is null, not the nearest match");
  console.log("1) planOf normalizes what it knows and refuses to guess what it doesn't");
}

{
  assert.deepEqual(PLANS, ["operate", "report", "control"], "order IS the comparison");
  for (const k of Object.keys(PLAN_BY_STRIPE_PRODUCT)) {
    assert.ok(k.startsWith("prod_"), `${k} must be a Stripe PRODUCT id, not a price id`);
  }
  assert.equal(planFromLocation(subscribed("prod_Vex1k1bjvv40dI")).plan, "operate");
  assert.equal(planFromLocation(subscribed("prod_VexLcVjcq98VFz")).plan, "report");
  assert.equal(planFromLocation(subscribed("prod_VexU1CINuAU0tr")).plan, "control");
  console.log("2) the shared policy maps each Stripe product to its tier");
}

{
  // A subscription that stopped paying drops to the floor, not to nothing:
  // they still have data, and cutting a past_due account off from its own
  // bookings mid-dunning helps nobody.
  const dead = planFromLocation(subscribed("prod_VexU1CINuAU0tr", "canceled"));
  assert.equal(dead.plan, "operate", "a canceled Control subscription falls to the floor");
  assert.equal(dead.source, "status:canceled", "and says why");

  // A real subscription on a product nobody mapped also falls to the floor.
  // The other direction would grant an unpaid tier silently and forever.
  const unmapped = planFromLocation(subscribed("prod_NOBODY_MAPPED_THIS"));
  assert.equal(unmapped.plan, "operate");
  assert.ok(unmapped.source.startsWith("unmapped-product:"));
  console.log("3) a lapsed or unmapped subscription falls to the floor, never the ceiling");
}

{
  // THE FIX. A stored plan is not consulted for a paying client, in either
  // direction -- this is what made the Worker and the dashboard disagree.
  const stale = await resolve(tenantWith({ plan: "control" }), subscribed("prod_Vex1k1bjvv40dI"));
  assert.equal(stale.plan, "operate", "a stale stored 'control' cannot LIFT an Operate subscription");
  assert.equal(stale.source, "subscription");

  const under = await resolve(tenantWith({ plan: "operate" }), subscribed("prod_VexU1CINuAU0tr"));
  assert.equal(under.plan, "control", "and a stale stored 'operate' cannot HOLD DOWN a Control one");

  // Including when the record is flagged for demos: the flag is for accounts
  // that are not customers, and must not become a lever on one that is.
  const flagged = await resolve(
    tenantWith({ plan: "operate", demoMode: true }), subscribed("prod_VexU1CINuAU0tr"));
  assert.equal(flagged.plan, "control", "a demoMode flag cannot lower a live subscription either");
  console.log("4) the live subscription decides -- nothing stored can raise or lower it");
}

{
  // The demo override, on an account that is NOT a customer: the agency's own.
  const notCustomer = loc({ saasMode: "none" });
  const plain = await resolve(tenantWith(), notCustomer);
  assert.equal(plain.plan, "control", "an agency account defaults to full access");
  assert.equal(plain.source, "saas:none");

  const demo = await resolve(tenantWith({ plan: "operate", demoMode: true }), notCustomer);
  assert.equal(demo.plan, "operate", "and a demo account can be shown as Operate");
  assert.equal(demo.source, "demo-override");

  const unflagged = await resolve(tenantWith({ plan: "operate" }), notCustomer);
  assert.equal(unflagged.plan, "control", "without demoMode the stored plan is ignored");
  console.log("5) a demo override applies only to a non-customer, and only when flagged");
}

{
  // Fail OPEN when GHL cannot be reached. An outage must not read as "your
  // statements are gone" to a paying client; a brief over-grant is far cheaper.
  const down = await resolve(tenantWith(), null, {
    fetchLocation: async () => { const e = new Error("boom"); e.status = 500; throw e; },
  });
  assert.equal(down.plan, "control", "a failed lookup fails open");
  assert.equal(down.source, "lookup-failed:500", "and records that it did, so an allow is auditable");

  const noPit = await resolve({ plan: "report" }, null);
  assert.equal(noPit.plan, "control", "so does an account with no PIT to ask with");
  assert.equal(noPit.source, "no-pit");
  console.log("6) an unreachable lookup fails open and says so");
}

{
  const gate = await planAtLeast(envFor(tenantWith()), "L1", "report", {
    tenant: tenantWith(), noCache: true,
    fetchLocation: async () => subscribed("prod_Vex1k1bjvv40dI"),
  });
  assert.equal(gate.ok, false, "Operate must NOT reach Report -- this is the whole gate");
  const denial = planDenial(gate, "Owner statement");
  assert.equal(denial.status, 402, "402: a billing state, not a permission error");
  assert.equal(denial.body.error, "plan_required");
  assert.equal(denial.body.requires, "report");
  assert.equal(denial.body.plan, "operate");
  assert.equal(denial.body.planSource, "subscription", "the denial says where the plan came from");
  assert.equal(planDenial({ ok: true }, "x"), null, "an allowed gate yields no denial");
  console.log("7) a refusal is a 402 that names the feature, the tier and the source");
}

{
  // End to end through the real route, with a live Operate subscription.
  clearPlanCache();
  const env = {
    TENANTS: { get: async () => tenantWith({ ownerReportToken: "t", brandName: "B", currency: "USD" }) },
    LEDGER_DB: { prepare: () => { throw new Error("the gate must refuse BEFORE any ledger read"); } },
  };
  globalThis.fetch = async (url) => String(url).includes("/locations/")
    ? { ok: true, status: 200, text: async () => JSON.stringify({ location: subscribed("prod_Vex1k1bjvv40dI") }) }
    : { ok: false, status: 404, text: async () => "{}" };
  const res = await handleOwnerStatement(new Request(
    "https://w.dev/reports/owner-statement?locationId=L1&token=t&format=json"), env);
  assert.equal(res.status, 402, "an Operate client is refused the owner statement");
  const body = await res.json();
  assert.equal(body.error, "plan_required");
  assert.equal(body.feature, "Owner statement");
  console.log("8) the live route refuses an Operate client before touching the ledger");
}

{
  // The control: the same request on a Report subscription gets PAST the gate.
  // Without this, case 8 would pass even if the gate refused everything.
  clearPlanCache();
  let ledgerTouched = false;
  const env = {
    TENANTS: { get: async () => tenantWith({ ownerReportToken: "t", brandName: "B", currency: "USD" }) },
    LEDGER_DB: { prepare: () => { ledgerTouched = true; throw new Error("Ledger not configured"); } },
  };
  globalThis.fetch = async (url) => String(url).includes("/locations/")
    ? { ok: true, status: 200, text: async () => JSON.stringify({ location: subscribed("prod_VexLcVjcq98VFz") }) }
    : { ok: false, status: 404, text: async () => "{}" };
  // The ledger stub throws, so the handler either returns non-402 or blows up
  // on the ledger. Either way it got PAST the gate, which is the assertion.
  let status = null;
  try {
    status = (await handleOwnerStatement(new Request(
      "https://w.dev/reports/owner-statement?locationId=L1&token=t&format=json"), env)).status;
  } catch (err) {
    assert.match(err.message, /Ledger not configured/, "it failed on the ledger, not the gate");
  }
  assert.notEqual(status, 402, "a Report client is NOT refused");
  assert.ok(ledgerTouched, "and the handler went on to the ledger, so the gate really passed");
  console.log("9) and lets a Report client through -- the gate discriminates, it does not just block");
}

{
  // The demo switch is admin-only, and refuses any record not flagged demoMode
  // -- so it can never become a way to change a real client's tier.
  const demoTenant = { ghlPit: "pit", plan: "control", demoMode: true, adminSecret: "s3cret" };
  let stored = null;
  const env = {
    TENANTS: { get: async () => demoTenant, put: async (_k, v) => { stored = JSON.parse(v); } },
  };
  const flip = (plan, secret = "s3cret", e = env) => handleSetPlan(new Request(
    `https://w.dev/admin/set-plan?locationId=L1&plan=${plan}`,
    { method: "POST", headers: { "X-Admin-Secret": secret } }), e);

  assert.equal((await flip("operate", "wrong")).status, 401, "the switch needs the admin secret");
  assert.equal(stored, null, "and stores nothing when refused");

  assert.equal((await flip("operate")).status, 200);
  assert.equal(stored.plan, "operate", "an authorized flip is stored");

  assert.equal((await flip("pro")).status, 400, "an unknown plan is refused, not stored");

  const realClient = { ghlPit: "pit", plan: "control", adminSecret: "s3cret" };
  const res = await flip("operate", "s3cret", {
    TENANTS: { get: async () => realClient, put: async () => { throw new Error("must not write"); } } });
  assert.equal(res.status, 403, "a record without demoMode is refused EVEN WITH the admin secret");
  assert.equal((await res.json()).error, "not_a_demo_tenant");
  console.log("10) the demo switch is admin-only and touches demo records only");
}

{
  // A demo override must NOT be cached. The cache is per-isolate, so the POST
  // that flips the plan and the GET that reads it often land in different
  // isolates and clearPlanCache() cannot reach the one serving the next
  // request. (KV's own eventual consistency is a SEPARATE and larger source of
  // staleness -- see the note in src/plan.js. This case pins the cache half,
  // which is the half code can control.)
  const cache = new Map();
  const demoTenant = { ghlPit: "pit", plan: "operate", demoMode: true };
  let calls = 0;
  const ask = (tenant) => resolveTenantPlan(envFor(tenant), "L1", {
    tenant, cache, now: 1000,
    fetchLocation: async () => { calls++; return loc({ saasMode: "none" }); },
  });

  assert.equal((await ask(demoTenant)).plan, "operate");
  assert.equal((await ask(demoTenant)).plan, "operate");
  assert.equal(calls, 2, "a demo account is re-resolved every time, never served from cache");
  assert.equal(cache.size, 0, "and nothing is stored for it");

  // A paying client IS still cached -- a page of panels must not cost one GHL
  // round trip per panel.
  calls = 0;
  const payer = { ghlPit: "pit" };
  const paid = () => resolveTenantPlan(envFor(payer), "L2", {
    tenant: payer, cache, now: 1000,
    fetchLocation: async () => { calls++; return subscribed("prod_VexLcVjcq98VFz"); },
  });
  assert.equal((await paid()).plan, "report");
  assert.equal((await paid()).plan, "report");
  assert.equal(calls, 1, "a subscription is resolved once and cached");
  console.log("11) demo plans are never cached; subscriptions still are");
}

console.log("\nPASS — the plan gate reads the live subscription, nothing stored can override it for a paying client, it fails open when GHL is unreachable, and the demo switch reaches demo records only");
