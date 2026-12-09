// Guest deposits a manager is holding: a BALANCE, not a sum.
// Run: node test-deposits-held.mjs
//
// Why this exists (Yari, 2026-12-01): nothing told a manager how much of other
// people's money was sitting in their account. All three deposit entry types
// appeared on NO statement -- deposit_held and deposit_refund_inspection are
// recipient "guest" so a manager statement never showed them, and an owner
// statement only ever sees the retained slice.
//
// The trap this guards: all three types are stored POSITIVE. Summing them
// reports a deposit taken once and returned as TWICE the money. The figure has
// to subtract.
import assert from "node:assert";

const { handleManagerStatement, handleOwnerStatement } = await import("./src/reports.js");

// A D1 that answers the two query shapes reports.js issues, and nothing else --
// so a change to either query shows up here as a failure rather than as a
// quietly empty result.
function makeD1(ledger) {
  return {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async all() {
              if (sql.includes("deposit_held")) {
                const inLoc = ledger.filter(r => r.location_id === params[0]);
                const sum = (types) => inLoc.filter(r => types.includes(r.entry_type))
                  .reduce((s, r) => s + r.amount_minor, 0);
                return { results: [{
                  held_minor: sum(["deposit_held"]),
                  returned_minor: sum(["deposit_refund_inspection", "cancellation_deposit_refund"]),
                  retained_minor: sum(["deposit_claim_retained"]),
                }] };
              }
              if (sql.includes("GROUP BY entry_type")) {
                const rows = ledger.filter(r => r.location_id === params[0] && r.recipient === params[1]);
                const g = new Map();
                for (const r of rows) {
                  const k = `${r.entry_type}|${r.category}`;
                  const cur = g.get(k) || { entry_type: r.entry_type, category: r.category, currency: "USD", total_minor: 0, entry_count: 0 };
                  cur.total_minor += r.amount_minor; cur.entry_count += 1;
                  g.set(k, cur);
                }
                return { results: [...g.values()] };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

const TENANT = { plan: "report", brandName: "Casa Bonita", adminSecret: "admin-secret", statementLocale: "en" };
const kv = {
  async get(k, o) { return k === "L1" ? (o?.type === "json" ? TENANT : JSON.stringify(TENANT)) : null; },
};
const row = (entry_type, recipient, category, amount) =>
  ({ location_id: "L1", entry_type, recipient, category, amount_minor: Math.round(amount * 100) });

const call = async (handler, ledger, qs = "") => {
  const env = { TENANTS: kv, LEDGER_DB: makeD1(ledger) };
  const res = await handler({
    url: `https://w.dev/reports/x?locationId=L1&format=json&from=2026-01-01&to=2026-12-31${qs}`,
    headers: { get: (k) => (k === "X-Admin-Secret" ? "admin-secret" : null) },
  }, env);
  return await res.json();
};

// ---- 1. THE TRAP: taken and returned nets to zero, not double --------------
{
  const ledger = [
    row("deposit_held", "guest", "liability", 350),
    row("deposit_refund_inspection", "guest", "liability", 350),
  ];
  const d = await call(handleManagerStatement, ledger);
  assert.strictEqual(d.depositsHeld.balance, 0,
    `a deposit taken once and returned must net to 0, got ${d.depositsHeld.balance} ` +
    "-- summing the two positive rows would report 700");
  assert.strictEqual(d.depositsHeld.held, 350);
  assert.strictEqual(d.depositsHeld.returned, 350);
  console.log("1) A deposit taken and returned nets to 0, not 700");
}

// ---- 2. a retained slice reduces the balance too --------------------------
// It stopped being the guest's money, so the client is no longer holding it --
// it became the owner's income. Counting it as still held would overstate the
// liability by exactly the amount that was kept.
{
  const ledger = [
    row("deposit_held", "guest", "liability", 350),
    row("deposit_refund_inspection", "guest", "liability", 230),
    row("deposit_claim_retained", "owner", "income", 120),
  ];
  const d = await call(handleManagerStatement, ledger);
  assert.strictEqual(d.depositsHeld.balance, 0, "350 held, 230 back, 120 kept -> nothing still held");
  assert.strictEqual(d.depositsHeld.retained, 120);
  console.log("2) A retained slice reduces the balance -- it is income now, not held money");
}

// ---- 3. a deposit returned during a CANCELLATION also counts as returned ---
{
  const ledger = [
    row("deposit_held", "guest", "liability", 350),
    row("cancellation_deposit_refund", "guest", "liability", 350),
  ];
  const d = await call(handleManagerStatement, ledger);
  assert.strictEqual(d.depositsHeld.balance, 0,
    "a deposit given back during a cancellation has still left the account");
  console.log("3) cancellation_deposit_refund counts as returned");
}

// ---- 4. the real-world mix: only what is genuinely still held -------------
{
  const ledger = [
    row("deposit_held", "guest", "liability", 200),
    row("deposit_held", "guest", "liability", 200),
    row("deposit_held", "guest", "liability", 350),
    row("deposit_held", "guest", "liability", 350),
    row("deposit_held", "guest", "liability", 350),
    row("deposit_refund_inspection", "guest", "liability", 350),
    row("deposit_refund_inspection", "guest", "liability", 230),
    row("deposit_claim_retained", "owner", "income", 120),
    row("cancellation_deposit_refund", "guest", "liability", 350),
  ];
  const d = await call(handleManagerStatement, ledger);
  assert.strictEqual(d.depositsHeld.balance, 400,
    "1450 taken, 930 returned, 120 kept -> 400 still held (the two 200s)");
  console.log("4) The live DEMO-HOMS shape reports 400 still held");
}

// ---- 5. owners do not get it ----------------------------------------------
// An owner sees the slice that became theirs via deposit_claim_retained. The
// rest is the guest's money in the MANAGER's account and is not an owner's
// balance to read.
{
  const ledger = [row("deposit_held", "guest", "liability", 350)];
  const d = await call(handleOwnerStatement, ledger, "&recipientName=Carlos");
  assert.strictEqual(d.depositsHeld, undefined, "an owner statement carries no deposits-held balance");
  console.log("5) The figure is manager-only");
}

// ---- 6. the parts are returned so the number can be checked ---------------
{
  const ledger = [
    row("deposit_held", "guest", "liability", 500),
    row("deposit_refund_inspection", "guest", "liability", 100),
  ];
  const d = await call(handleManagerStatement, ledger);
  assert.deepStrictEqual(
    { held: d.depositsHeld.held, returned: d.depositsHeld.returned, retained: d.depositsHeld.retained, balance: d.depositsHeld.balance },
    { held: 500, returned: 100, retained: 0, balance: 400 },
    "held/returned/retained are all reported -- a number nobody can decompose is a number nobody can check");
  console.log("6) held, returned and retained are reported alongside the balance");
}

console.log("\nPASS " + String.fromCharCode(8212) + " deposits held is a balance: taken minus returned minus retained, manager only.");
