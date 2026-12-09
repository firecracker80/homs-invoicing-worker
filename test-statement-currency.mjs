// A statement must not add two currencies together and name the result one of
// them. Run: node test-statement-currency.mjs
//
// The bug this pins (Forge, found 2026-12-02, fixed 2026-12-03 on Yari's
// decision): DEMO-HOMS carried three owner expenses of 150, 180 and 35 DOP.
// The owner statement reported expenseTotal 365 with currency "USD". Every row
// honestly stored currency "DOP"; the aggregation summed the groups and the
// heading took its currency from the first row it happened to see. The real
// value of those three rows is about 6.20, so the owner's costs read roughly
// 59x too high and netIncome was understated by the difference.
//
// ownerLedgerRowFor's own comment claimed the statement "converts at read time,
// where the rate on the record is still available". It was not available: the
// statement reads D1 and the rate lived only on the GHL expense record. The
// comment described an intention nobody had implemented.
//
// Chosen fix (Yari, 2026-12-03): store the RATE on the ledger row and convert
// at read, so correcting a wrong rate on the GHL record and re-reading fixes
// the statement, rather than baking a converted amount into history.
import assert from "node:assert";

const round2 = (n) => Math.round(n * 100) / 100;

const { handleOwnerStatement } = await import("./src/reports.js");
const { ownerLedgerRowFor } = await import("./src/expenses.js");

// A D1 that implements the real query's conversion semantics -- including the
// COALESCE/CASE, which is the load-bearing part: a NULL rate on a row already
// in the account's currency means "no conversion needed", while a NULL rate on
// a FOREIGN row means the rate is unknown and must not count as parity.
function makeD1(ledger) {
  return {
    prepare(sql) {
      return {
        bind(...params) {
          const [locationId, recipient, from, to, base] = params;
          const rateOf = (r) =>
            r.exchange_rate != null ? r.exchange_rate : (r.currency === base ? 1 : null);
          const rows = () => ledger.filter(
            (r) => r.location_id === locationId && r.recipient === recipient
              && r.created_at >= from && r.created_at < to);
          return {
            async all() {
              if (sql.includes("deposit_held")) {
                return { results: [{ held_minor: 0, returned_minor: 0, retained_minor: 0 }] };
              }
              if (sql.includes("recipient = 'manager'")) return { results: [{ total_minor: 0, n: 0 }] };
              if (sql.includes("GROUP BY recipient_name")) return { results: [] };
              if (sql.includes("GROUP BY entry_type")) {
                const g = new Map();
                for (const r of rows()) {
                  const k = `${r.entry_type}|${r.category}|${r.currency}`;
                  const cur = g.get(k) || { entry_type: r.entry_type, category: r.category,
                    currency: r.currency, total_minor: 0, base_minor: 0, unrated: 0, entry_count: 0 };
                  const rate = rateOf(r);
                  cur.total_minor += r.amount_minor;
                  cur.base_minor += r.amount_minor * (rate ?? 0);
                  if (rate === null) cur.unrated += 1;
                  cur.entry_count += 1;
                  g.set(k, cur);
                }
                return { results: [...g.values()] };
              }
              // detail
              return { results: rows().map((r) => ({ ...r, rate: rateOf(r) })) };
            },
          };
        },
      };
    },
  };
}

const TENANT = { plan: "report", brandName: "Casa Bonita", adminSecret: "s", statementLocale: "en", currency: "USD" };
const kv = { async get(k, o) { return k === "L1" ? (o?.type === "json" ? TENANT : JSON.stringify(TENANT)) : null; } };

const row = (entry_type, category, amount, currency, exchange_rate = null) => ({
  location_id: "L1", recipient: "owner", recipient_name: "Carlos Mendoza",
  entry_type, category, currency, exchange_rate,
  amount_minor: Math.round(amount * 100),
  created_at: "2026-06-01T00:00:00.000Z",
  booking_id: `${entry_type}-${amount}`, invoice_number: null, invoice_id: null,
  description: "x",
});

const call = async (ledger) => {
  const env = { TENANTS: kv, LEDGER_DB: makeD1(ledger) };
  const res = await handleOwnerStatement({
    url: "https://w.dev/reports/owner?locationId=L1&format=json&from=2026-01-01&to=2026-12-31&recipientName=Carlos%20Mendoza",
    headers: { get: (k) => (k === "X-Admin-Secret" ? "s" : null) },
  }, env);
  return await res.json();
};

// ---- 1. THE BUG: the live DEMO-HOMS shape ---------------------------------
// 150 + 180 + 35 DOP against a USD account. Before the fix this reported 365.
{
  const RATE = 0.017;   // ~58.8 DOP to the dollar
  const d = await call([
    row("expense_owner", "expense", -150, "DOP", RATE),
    row("expense_owner", "expense", -180, "DOP", RATE),
    row("expense_owner", "expense", -35, "DOP", RATE),
  ]);
  assert.notStrictEqual(d.expenseTotal, 365,
    "365 is the three DOP amounts added together as though they were dollars -- the bug");
  assert.strictEqual(d.expenseTotal, 6.2,
    `three DOP expenses totalling 365 DOP are worth 6.20 in a USD account, got ${d.expenseTotal}`);
  assert.strictEqual(d.currency, "USD", "the heading names the ACCOUNT's currency");
  console.log("1) 365 DOP of expenses reads as 6.20 on a USD statement, not 365");
}

// ---- 2. the rows keep their own currency, and say what they converted at ---
// A converted total nobody can decompose is a number nobody can check.
{
  const d = await call([row("expense_owner", "expense", -150, "DOP", 0.017)]);
  const line = d.detail[0];
  assert.strictEqual(line.currency, "DOP", "the row is still a DOP row");
  assert.strictEqual(line.amount, -150, "shown as stored, in its own currency");
  assert.strictEqual(line.exchangeRate, 0.017, "and carrying the rate it converted at");
  assert.strictEqual(line.amountBase, -2.55, "150 DOP at 0.017 is 2.55 USD");
  console.log("2) A row shows its own currency, its rate, and its converted value");
}

// ---- 3. netIncome uses the converted expense, not the raw one -------------
// This is what the owner actually reads. Income 1000 USD less 365 DOP of costs
// is 993.80, not 635.
{
  const d = await call([
    row("rent_split_owner", "income", 1000, "USD", 1),
    row("expense_owner", "expense", -150, "DOP", 0.017),
    row("expense_owner", "expense", -180, "DOP", 0.017),
    row("expense_owner", "expense", -35, "DOP", 0.017),
  ]);
  assert.strictEqual(d.incomeTotal, 1000);
  assert.strictEqual(d.netIncome, 993.8,
    `1000 USD less 365 DOP of costs is 993.80, got ${d.netIncome} -- 635 would be the bug`);
  console.log("3) netIncome subtracts the converted cost, not the foreign number");
}

// ---- 4. a foreign row with NO rate is refused, not guessed at -------------
// Adding 3,000 DOP to a USD total produces a number nobody can tell is wrong.
// Leaving it out and SAYING so is the only honest option.
{
  const d = await call([
    row("rent_split_owner", "income", 1000, "USD", 1),
    row("expense_owner", "expense", -500, "DOP", null),
  ]);
  assert.strictEqual(d.expenseTotal, 0, "an unconvertible row contributes nothing");
  assert.strictEqual(d.unratedCount, 1, "and the statement reports that it left one out");
  console.log("4) A foreign row with no rate is excluded AND counted, never treated as parity");
}

// ---- 5. legacy rows: NULL rate in the account's own currency = 1 ----------
// Only expenses.js writes exchange_rate. Every other path leaves it NULL, and
// every row ever written before the migration is NULL. Those must keep working
// untouched -- if NULL meant "unconvertible" rather than "already in this
// currency", every existing statement would read zero.
{
  const d = await call([
    row("rent_split_owner", "income", 1200, "USD", null),
    row("expense_owner", "expense", -200, "USD", null),
  ]);
  assert.strictEqual(d.incomeTotal, 1200, "a USD row with no stored rate still counts in full");
  assert.strictEqual(d.expenseTotal, 200);
  assert.strictEqual(d.unratedCount, undefined, "and is not reported as unconverted");
  console.log("5) A NULL rate on an account-currency row converts at 1, not to zero");
}

// ---- 6. the rate is derived on the WRITE side, the same way manager-pl does
// converted_amount first, exchange_rate as the fallback -- so the owner and
// manager statements can never disagree about what one expense is worth.
{
  const base = (props) => ownerLedgerRowFor(
    { properties: { paid_by: "owner", review_status: "approved", paid_on: "2026-06-01",
      expense_name: "Repair", ...props } }, "REC1", "Carlos", "USD").row;

  assert.strictEqual(base({ amount: 100, currency: "USD" }).exchangeRate, 1,
    "same currency as the account needs no conversion");

  // 150 DOP recorded as 2.55 USD implies a rate of 2.55/150, and the DERIVED
  // rate is stored unrounded on purpose: 150 x it is exactly 2.55 again, where
  // 150 x a rate rounded to 0.017 is 2.5500000000000003. The rate's job is to
  // reproduce the converted amount a person actually checked, so rounding it
  // would make the statement disagree with the record it came from.
  const derived = base({ amount: 150, currency: "DOP", converted_amount: 2.55 }).exchangeRate;
  assert.strictEqual(round2(150 * derived), 2.55,
    "the derived rate reproduces the converted_amount on the record");

  assert.strictEqual(base({ amount: 150, currency: "DOP", exchange_rate: 0.018 }).exchangeRate, 0.018,
    "exchange_rate is the fallback when no converted gross exists, and is stored as given");

  // Both present: converted_amount wins, matching manager-pl.js exactly.
  const bothPresent = base({ amount: 150, currency: "DOP", converted_amount: 2.55, exchange_rate: 0.9 });
  assert.strictEqual(round2(150 * bothPresent.exchangeRate), 2.55,
    "converted_amount beats exchange_rate -- the same precedence manager-pl.js uses");

  assert.strictEqual(base({ amount: 150, currency: "DOP" }).exchangeRate, null,
    "a foreign expense carrying neither is left unrated, NOT defaulted to 1");
  console.log("6) The write side derives the rate the way manager-pl.js does, and null stays null");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " amounts stay in their own currency, the rate travels with the row, and only converted figures are added.");
