// An owner's expense has to reach the GHL Payments object, not only D1.
// Run: node test-expense-objects.mjs
//
// Why (Yari, 2026-12-01 "the object is the source of truth", 2026-12-03 finish
// it): the owner statement is being moved onto the GHL objects. ledger.js
// already mirrors every settlement row into custom_objects.payments, but an
// owner-borne EXPENSE only ever reached D1. An objects-based owner statement
// therefore showed the owner's income and none of their costs -- worse than
// showing nothing, because it reads as a complete statement.
//
// It also decides visibility. The dashboard scopes an owner by the
// payment_owner association (owner-scope-reference.mjs). A Payments row with no
// association is invisible to a correctly scoped owner view however right the
// statement code is, so the LINK is as load-bearing as the record.
import assert from "node:assert";

const { syncOwnerExpensePayments, ownerLedgerRowFor, EXPENSE_PAYMENT_PREFIX } =
  await import("./src/expenses.js");

// A GHL stand-in that records every call, so the test asserts on what would
// have been sent rather than on a return value the real API picks.
function makeGhl(existingRecords = []) {
  const calls = { created: [], updated: [], links: [], reads: 0 };
  let nextId = 1;
  return {
    calls,
    deps: {
      async fetchAllObjectRecords() { calls.reads += 1; return existingRecords; },
      async createObjectRecord(pit, locationId, objectKey, properties) {
        const rec = { id: `PAY${nextId++}`, properties };
        calls.created.push({ objectKey, properties });
        existingRecords.push(rec);
        return rec;
      },
      async updateObjectRecord(pit, locationId, objectKey, recordId, properties) {
        calls.updated.push({ recordId, properties });
        return { id: recordId, properties };
      },
      async fetchAssociations() { return [{ key: "payment_owner" }]; },
      async linkIfPossible(pit, locationId, assoc, keyA, idA, keyB, idB, key) {
        calls.links.push({ from: idA, to: idB, key });
        return { linked: true };
      },
    },
  };
}

const expense = (id, props) => ({
  id,
  properties: { paid_by: "owner", review_status: "approved", paid_on: "2026-06-15",
    expense_name: "Roof repair", amount: 250, currency: "USD", ...props },
  relations: [{ objectKey: "contact", recordId: "CONTACT-CARLOS" }],
});

const wantFrom = (records, base = "USD") => {
  const want = new Map();
  for (const r of records) {
    const { row, skip } = ownerLedgerRowFor(r, r.id, "Carlos Mendoza", base);
    if (!skip) want.set(r.id, row);
  }
  return want;
};

// ---- 1. a qualifying expense becomes a Payments record, linked to its owner --
{
  const ghl = makeGhl();
  const want = wantFrom([expense("REC-1")]);
  const out = await syncOwnerExpensePayments("pit", "L1", want,
    { ownerContactIds: new Map([["REC-1", "CONTACT-CARLOS"]]), deps: ghl.deps });

  assert.strictEqual(out.written, 1);
  assert.strictEqual(ghl.calls.created.length, 1);
  const p = ghl.calls.created[0].properties;
  assert.strictEqual(ghl.calls.created[0].objectKey, "custom_objects.payments");
  assert.strictEqual(p.payment_reference, `${EXPENSE_PAYMENT_PREFIX}REC-1`,
    "the reference is the natural key, so a retry finds the row instead of duplicating it");
  assert.strictEqual(p.payment_type, "expense_owner");
  assert.strictEqual(p.category, "expense");
  assert.strictEqual(p.recipient, "owner");
  assert.strictEqual(p.recipient_name, "Carlos Mendoza");
  assert.deepStrictEqual(p.amount, { value: 250, currency: "default" });
  assert.strictEqual(p.cleared_for_payout, "no", "an expense is never payable income");
  assert.strictEqual(p.processed_at, "2026-06-15", "dated by when it was PAID, not by the webhook");

  assert.deepStrictEqual(ghl.calls.links[0],
    { from: "PAY1", to: "CONTACT-CARLOS", key: "payment_owner" },
    "without this link no correctly scoped owner view can see the row");
  console.log("1) A qualifying expense becomes a linked Payments record");
}

// ---- 2. THE TRAP: a second run must not create a second row ----------------
// Statements SUM these rows. A duplicate is not untidiness, it is the cost
// deducted from the owner twice. The webhook is a nudge that fires repeatedly.
{
  const ghl = makeGhl();
  const want = wantFrom([expense("REC-1")]);
  const opts = { ownerContactIds: new Map([["REC-1", "CONTACT-CARLOS"]]), deps: ghl.deps };
  await syncOwnerExpensePayments("pit", "L1", want, opts);
  const second = await syncOwnerExpensePayments("pit", "L1", want, opts);

  assert.strictEqual(ghl.calls.created.length, 1, "the second run creates nothing");
  assert.strictEqual(second.written, 1, "it still reports the row as present");
  assert.strictEqual(ghl.calls.updated.length, 1, "it updates the existing row instead");
  console.log("2) Running twice updates one row -- it never creates a second");
}

// ---- 3. a corrected amount follows through -------------------------------
{
  const ghl = makeGhl();
  const opts = { ownerContactIds: new Map([["REC-1", "CONTACT-CARLOS"]]), deps: ghl.deps };
  await syncOwnerExpensePayments("pit", "L1", wantFrom([expense("REC-1")]), opts);
  await syncOwnerExpensePayments("pit", "L1", wantFrom([expense("REC-1", { amount: 410 })]), opts);
  assert.deepStrictEqual(ghl.calls.updated.at(-1).properties.amount, { value: 410, currency: "default" },
    "an approved expense can still be corrected, and the object row has to follow");
  console.log("3) A corrected amount reaches the existing row");
}

// ---- 4. an expense that stops qualifying is retracted, not left deducting --
// Nothing fires a webhook for a record that stopped qualifying, so this run is
// the only moment it can be noticed.
{
  const ghl = makeGhl();
  const opts = { ownerContactIds: new Map([["REC-1", "CONTACT-CARLOS"]]), deps: ghl.deps };
  await syncOwnerExpensePayments("pit", "L1", wantFrom([expense("REC-1")]), opts);
  ghl.calls.updated.length = 0;

  // Un-approved: ownerLedgerRowFor now skips it, so `want` is empty.
  const out = await syncOwnerExpensePayments("pit", "L1",
    wantFrom([expense("REC-1", { review_status: "needs review" })]), opts);

  assert.strictEqual(out.retracted, 1);
  assert.deepStrictEqual(ghl.calls.updated[0].properties.amount, { value: 0, currency: "default" },
    "zeroed, so a SUM over it is correct");
  assert.match(ghl.calls.updated[0].properties.notes, /^RETRACTED/,
    "and said so, because the row stays visible");
  console.log("4) Un-approving an expense zeroes its row instead of leaving it deducting");
}

// ---- 5. a manager-borne expense never reaches an owner's statement --------
{
  const ghl = makeGhl();
  const want = wantFrom([expense("REC-1", { paid_by: "manager" })]);
  assert.strictEqual(want.size, 0, "paid_by manager does not qualify at all");
  const out = await syncOwnerExpensePayments("pit", "L1", want, { deps: ghl.deps });
  assert.strictEqual(out.written, 0);
  assert.strictEqual(ghl.calls.created.length, 0);
  console.log("5) A manager-borne expense creates no owner Payments row");
}

// ---- 6. a foreign expense with no rate is SKIPPED, not written wrong ------
// The Payments object has nowhere to put a rate -- amount is a bare MONETORY
// field with no currency companion -- so the row has to carry the converted
// value or it states a DOP cost as the same number of dollars. With no rate
// there is no honest number to write, so none is written and it is reported.
{
  const ghl = makeGhl();
  const want = wantFrom([expense("REC-1", { amount: 150, currency: "DOP" })]);
  assert.strictEqual(want.size, 1, "it is still a real ledger row");
  const out = await syncOwnerExpensePayments("pit", "L1", want, { deps: ghl.deps });

  assert.strictEqual(ghl.calls.created.length, 0, "nothing is written at a guessed rate");
  assert.strictEqual(out.unconverted.length, 1, "and the gap is reported, not swallowed");
  assert.strictEqual(out.unconverted[0].currency, "DOP");
  console.log("6) A foreign expense with no rate is reported, never written at face value");
}

// ---- 7. a foreign expense WITH a rate is written in the account's currency -
{
  const ghl = makeGhl();
  const want = wantFrom([expense("REC-1", { amount: 150, currency: "DOP", converted_amount: 2.55 })]);
  await syncOwnerExpensePayments("pit", "L1", want,
    { ownerContactIds: new Map([["REC-1", "CONTACT-CARLOS"]]), deps: ghl.deps });
  assert.deepStrictEqual(ghl.calls.created[0].properties.amount, { value: 2.55, currency: "default" },
    "150 DOP reaches the object as 2.55, the account's currency -- not as 150");
  console.log("7) A DOP expense reaches the object converted, not at face value");
}

// ---- 8. an unlinkable row is reported rather than quietly invisible -------
{
  const ghl = makeGhl();
  const out = await syncOwnerExpensePayments("pit", "L1", wantFrom([expense("REC-1")]),
    { ownerContactIds: new Map(), deps: ghl.deps });   // no owner contact resolved
  assert.strictEqual(out.written, 1, "the row is still written");
  assert.strictEqual(out.unlinked.length, 1, "but the missing link is named");
  assert.match(out.unlinked[0].consequence, /owner/,
    "and so is what it costs: the owner cannot see it");
  console.log("8) A row with no owner link is written AND flagged");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " owner expenses reach custom_objects.payments once, linked, converted, and retractable.");
