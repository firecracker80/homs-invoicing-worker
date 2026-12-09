// The plan gate. Before this, every tenant got identical behaviour from the
// Worker regardless of what they paid -- an Operate client could open a manager
// P&L. The published split (bookhoms.com/checkout) puts statements, the P&L
// view and expense approval at Report and up.
//
// The point of these cases is the REFUSAL. A gate nobody has seen refuse
// anything is not a gate, so the unset-plan case below is the one that matters:
// it is the state every tenant record is in today.
import assert from "node:assert";
import { planOf, planAllows, planDenial } from "./src/plan.js";
import { handleOwnerStatement } from "./src/reports.js";

{
  assert.equal(planOf({ plan: "report" }), "report", "a known plan reads back");
  assert.equal(planOf({ plan: "  CONTROL " }), "control", "case and padding are normalized");
  assert.equal(planOf({}), null, "an absent plan is null, not a default");
  assert.equal(planOf({ plan: "pro" }), null, "an unrecognized plan is null, not the nearest match");
  console.log("1) planOf normalizes what it knows and refuses to guess what it doesn't");
}

{
  assert.equal(planAllows({ plan: "control" }, "report"), true, "control reaches report-tier features");
  assert.equal(planAllows({ plan: "report" }, "report"), true, "report reaches its own tier");
  assert.equal(planAllows({ plan: "operate" }, "report"), false, "operate does not");
  assert.equal(planAllows({ plan: "operate" }, "operate"), true, "but operate reaches operate");
  assert.equal(planAllows({}, "operate"), false, "an unset plan reaches nothing at all");
  console.log("2) the ranking is ordered, and unset sits below every tier");
}

{
  // The silent-grant failure this module exists to remove.
  const denial = planDenial({}, "report", "Owner statement");
  assert.ok(denial, "an unset plan is DENIED, not waved through");
  assert.equal(denial.status, 402, "402: a billing state, not a forbidden one");
  assert.equal(denial.body.plan, "unset");
  assert.match(denial.body.message, /wplan/, "and it says how to fix it: " + denial.body.message);
  assert.equal(planDenial({ plan: "control" }, "report", "x"), null, "control is allowed through");
  console.log("3) deny-by-default: no plan means refused, with a message naming wplan");
}

// --- end to end, through the real route ------------------------------------
const tenantEnv = (tenant) => ({ TENANTS: { get: async () => tenant } });
const callStatement = (tenant, token) =>
  handleOwnerStatement(
    new Request(`https://w.example/reports/owner-statement?locationId=L1&token=${token}`),
    tenantEnv(tenant)
  );

{
  const res = await callStatement({ ownerReportToken: "tok" }, "tok");
  assert.equal(res.status, 402, "an authorized caller on no plan is still refused the statement");
  const body = await res.json();
  assert.equal(body.error, "plan_required", JSON.stringify(body));
  console.log("4) /reports/owner-statement refuses a tenant with no plan");
}

{
  const res = await callStatement({ ownerReportToken: "tok", plan: "operate" }, "tok");
  assert.equal(res.status, 402, "operate does not include statements");
  console.log("5) and refuses an Operate tenant");
}

{
  // The control that proves the gate is not simply refusing everything: a
  // Report tenant gets PAST it and fails later, on the missing ledger binding.
  const res = await callStatement({ ownerReportToken: "tok", plan: "report" }, "tok");
  assert.notEqual(res.status, 402, "a Report tenant is not stopped by the plan gate");
  const body = await res.json();
  assert.match(body.error, /Ledger not configured/, "it got past the gate to the next check: " + JSON.stringify(body));
  console.log("6) a Report tenant passes the gate (control: the gate is not a blanket refusal)");
}

{
  // Auth is checked before the plan, so an unauthorized caller learns nothing
  // about which plan the account is on.
  const res = await callStatement({ ownerReportToken: "tok", plan: "report" }, "wrong");
  assert.equal(res.status, 401, "a bad token is 401, not a plan hint");
  console.log("7) auth precedes the plan check, so refusals leak no billing state");
}

console.log("\nplan gate: all cases passed");
