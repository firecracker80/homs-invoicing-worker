// A Transaction that could not be joined to its Property has to say so.
// Run: node test-unlinked-records.mjs
//
// custom_objects.transactions carries no property name of its own -- the
// dashboard resolves it entirely through the relation. So when the lookup finds
// nothing, the booking shows a blank property and there is no other clue. On
// 2026-09-26 that took two sessions to trace back to an inbound webhook putting
// the guest's name in the property field.
//
// The behaviour is deliberately unchanged: linking to a guessed property would
// be worse than not linking. What changes is that the miss is recorded.
import assert from "node:assert";

const { writeLedgerEntries } = await import("./src/ledger.js");

const tenant = { ghlPit: "pit", brandName: "Casa Bonita" };
const captures = { RENT: { gross: 335.1 } };

function makeD1() {
  const rows = [];
  return {
    _rows: rows,
    prepare: () => ({ bind: () => ({ run: async () => ({ changes: 1 }), all: async () => ({ results: [] }) }) }),
    batch: async () => [],
  };
}

// DEMO-HOMS's real association set, read live 2026-10-16.
//
// The two that matter are both contact-to-Transaction: "transaction_guest"
// and "assigned_cleaner". That pair is why findAssociationId refuses to guess,
// and why the guest link had been failing on every booking. A mock with no
// associations at all -- which is what this file used to pass -- cannot
// express the difference between "no association" and "two, so which one".
const ASSOCIATIONS = [
  { id: "a-booked-at", key: "booked_at", firstObjectKey: "custom_objects.properties", secondObjectKey: "custom_objects.transactions" },
  { id: "a-booked-via", key: "booked_via", firstObjectKey: "custom_objects.ota_channels", secondObjectKey: "custom_objects.transactions" },
  { id: "a-job", key: "booking", firstObjectKey: "custom_objects.jobs_tmpl", secondObjectKey: "custom_objects.transactions" },
  { id: "a-cleaner", key: "assigned_cleaner", firstObjectKey: "contact", secondObjectKey: "custom_objects.transactions" },
  { id: "a-guest", key: "transaction_guest", firstObjectKey: "contact", secondObjectKey: "custom_objects.transactions" },
  { id: "a-payment", key: "payment_transaction", firstObjectKey: "custom_objects.payments", secondObjectKey: "custom_objects.transactions" },
  // Added 2026-11-30 with the client-portal owner statement. property_owner is
  // how the owner is found; the other two are the links that let the portal
  // show the booking and its ledger rows to that owner at all.
  { id: "a-prop-owner", key: "property_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.properties" },
  { id: "a-txn-owner", key: "transaction_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.transactions" },
  { id: "a-pay-owner", key: "payment_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.payments" },
];

// GHL with one property record, named exactly as the workbook names it.
// `relations` collects what actually got linked -- the whole bug was that
// nothing looked.
// ownerContactId: the contact the property is owned by. Defaults to a real one
// because a property with no owner is the exception, not the norm -- and since
// 2026-11-30 an ownerless property is itself reported.
function mockGhl(calls, { properties = ["Test Villa 2"], associations = ASSOCIATIONS, relations = [], ownerContactId = "owner-1" } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    const body = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (u.includes("/associations/relations")) {
      relations.push(JSON.parse(init.body || "{}"));
      return body({ id: "rel-" + relations.length });
    }
    if (u.includes("custom_objects.properties/records/search")) {
      return body({ records: properties.map((name, i) => ({
        id: "prop-" + i,
        properties: { property_name: name },
        relations: ownerContactId
          ? [{ associationId: "a-prop-owner", objectKey: "contact", recordId: ownerContactId }]
          : [],
      })) });
    }
    if (u.includes("custom_objects.ota_channels/records/search")) return body({ records: [] });
    if (u.includes("/associations")) return body({ associations });
    if (u.includes("/records/search")) return body({ records: [] });
    if (u.includes("/records")) return body({ record: { id: "rec-" + calls.length } });
    return body({});
  };
}

const snapshotFor = (propertyCode) => ({
  bookingId: "BK-UNLINKED", locationId: "L1",
  propertyCode, bookingSource: null,
  guest: { name: "PetFee Retest" },
  stay: { checkIn: "2026-09-28", checkOut: "2026-09-30", nights: 2, nightlyRate: 135 },
  charges: { rentTotal: 270, cleaningFee: 65, processingFee: 20.1 },
  securityDeposit: { total: 0 },
  payout: { basis: 270, ownerPct: 0.85, owner: 229.5, manager: 40.5, cleaningFeeTo: "manager" },
});

// ---- 1. a property that does not exist is reported ------------------------
// The real case: the webhook sent the guest's name in the property field, so
// the Worker looked up a property called "PetFee Retest".
{
  const calls = [];
  globalThis.fetch = mockGhl(calls);
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("PetFee Retest"), captures);

  assert.strictEqual(res.ghl.ok, true, "the sync still succeeds -- the rows and Transaction are real");
  assert.ok(res.ghl.transactionId, "and the Transaction was created");

  const miss = (res.ghl.unlinked || []).find((u) => u.object === "custom_objects.properties");
  assert.ok(miss, "the missing property link is reported");
  assert.strictEqual(miss.lookedFor, "PetFee Retest", "and says exactly what it searched for");
  assert.strictEqual(miss.reason, "no_property_record_with_that_name");
  assert.match(miss.consequence, /blank|no property/i);
  assert.match(miss.consequence, /owner\/manager|default/i,
    "and names the quieter consequence -- statements falling back to the account default");
  console.log("1) A property name that matches nothing is reported, with what was searched for");
}

// ---- 2. a booking with no propertyCode at all reports differently --------
// "Nothing was sent" and "what was sent matched nothing" need different fixes.
{
  globalThis.fetch = mockGhl([]);
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor(null), captures);
  const miss = res.ghl.unlinked.find((u) => u.object === "custom_objects.properties");
  assert.strictEqual(miss.reason, "no_propertyCode_on_booking");
  assert.strictEqual(miss.lookedFor, null);
  console.log("2) A booking with no property name at all is a different report from one that matched nothing");
}

// ---- 3. a match reports nothing ------------------------------------------
{
  globalThis.fetch = mockGhl([], { properties: ["Test Villa 2"] });
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);
  assert.deepStrictEqual(res.ghl.unlinked, [], "a booking that links cleanly reports nothing");
  console.log("3) A property that resolves reports no problem");
}

// ---- 4. the miss never fails the settlement -----------------------------
// Money has already moved. A missing relation is a reporting defect, not a
// reason to fail the write that records the payment.
{
  globalThis.fetch = mockGhl([]);
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Nonexistent"), captures);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.ghl.ok, true);
  console.log("4) An unlinked record never fails the settlement it belongs to");
}

// ---- 5. the Transaction is created with four money-bearing fields -------
// Added 2026-10-16, when platform_fee and net_payout were retired.
//
// Both were GHL's vocabulary for a marketplace that takes a cut and pays
// out, and neither was ever computed here: platform_fee went out as a
// hardcoded 0 beside a real processing fee, and net_payout went out equal to
// booking_total -- so the dashboard's "Revenue by property" table reported
// the gross under a "Net Payout" heading, cancelled bookings included. What
// each recipient is owed is computed in the ledger and the statements.
//
// This asserts the create payload the way test-reschedule-transaction-money
// case 5 asserts the update payload: nothing in this file read a request
// BODY before, so re-adding either field would have gone unnoticed on the
// settlement side while the reschedule side was guarded.
{
  const bodies = [];
  const recording = async (url, init = {}) => {
    const u = String(url);
    const body = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (u.includes("/records/search") || u.includes("/associations")) return body({ records: [], associations: [] });
    if (u.includes("/records")) {
      if (init.body) bodies.push({ url: u, props: JSON.parse(init.body).properties || {} });
      return body({ record: { id: "rec-" + bodies.length } });
    }
    return body({});
  };
  globalThis.fetch = recording;
  await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);

  const created = bodies.find((b) => b.url.includes("custom_objects.transactions"));
  assert.ok(created, "the settlement creates a Transaction record");
  assert.deepStrictEqual(Object.keys(created.props).sort(), [
    "booking_reference", "booking_total", "checkin_date", "checkout_date",
    "guest_name", "payment_status", "transaction_name",
  ], "an exact list on purpose -- it is meant to fail when the write grows a field");
  assert.strictEqual("platform_fee" in created.props, false, "HOMS takes no platform cut");
  assert.strictEqual("net_payout" in created.props, false, "and makes no payout from this record");
  assert.deepStrictEqual(created.props.booking_total, { value: 335, currency: "default" },
    "booking_total stays, and is real: 270 rent + 65 cleaning, no fee and no deposit");
  console.log("5) The Transaction is created without platform_fee or net_payout, and booking_total is still real");
}

// ---- 6. the guest IS linked, and by name ---------------------------------
// The bug this file now exists for as much as for the property miss.
//
// Two associations join contact to Transaction -- "transaction_guest" and
// "assigned_cleaner" -- so findAssociationId found two, refused to guess, and
// returned null. linkIfPossible reported that refusal and the caller threw the
// report away, so every Transaction was created with no guest relation and
// nothing said so. The live Villa Azul record of 2026-10-16 had eleven
// relations and not one of them was its guest.
//
// It matters because that relation is the ONLY route to a booking. Search
// Object Records matches a custom object's primary field only, so a
// Transaction cannot be found by booking_reference -- verified live, 0 results.
// An assistant told to read the contact's relations had nothing to follow.
{
  const relations = [];
  globalThis.fetch = mockGhl([], { relations });
  const snapshot = { ...snapshotFor("Test Villa 2"), ghlContactId: "contact-99" };
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshot, captures);

  const guest = relations.find((r) => r.associationId === "a-guest");
  assert.ok(guest, "the Transaction must be linked to its guest -- it is the only way to find the booking");
  assert.strictEqual(guest.firstRecordId, "contact-99", "contact is the first side of transaction_guest");
  assert.strictEqual(guest.secondRecordId, res.ghl.transactionId, "and the Transaction the second");
  assert.ok(!relations.some((r) => r.associationId === "a-cleaner"),
    "and never through assigned_cleaner, which would file the guest as the cleaner");
  assert.deepStrictEqual(res.ghl.unlinked, [], "a booking that links cleanly still reports nothing");
  console.log("6) The guest is linked through transaction_guest, not left to an ambiguity");
}

// ---- 7. a link that is refused is reported -------------------------------
// The other half, and the part that would have caught case 6 on the day.
// unlinked could only say "no record of that name existed"; it could not say
// "the record existed and the link was refused", which is what happened.
//
// Modelled by taking transaction_guest away: the remaining assigned_cleaner is
// not a guest association, and naming a key that no association carries is a
// miss rather than a thing to fall back on.
{
  const relations = [];
  globalThis.fetch = mockGhl([], {
    relations,
    associations: ASSOCIATIONS.filter((a) => a.key !== "transaction_guest"),
  });
  const snapshot = { ...snapshotFor("Test Villa 2"), ghlContactId: "contact-99" };
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshot, captures);

  assert.strictEqual(res.ghl.ok, true, "a refused link still never fails the settlement");
  const miss = (res.ghl.unlinked || []).find((u) => u.object === "contact");
  assert.ok(miss, "the refused guest link has to be reported, got " + JSON.stringify(res.ghl.unlinked));
  assert.strictEqual(miss.association, "transaction_guest", "naming the association it wanted");
  assert.match(miss.consequence, /guest/i, "and what it costs -- the booking cannot be reached from the guest");
  assert.ok(!relations.some((r) => r.associationId === "a-cleaner"),
    "and it does not fall back to the wrong association rather than report");
  console.log("7) A link that is refused lands in unlinked instead of disappearing");
}

// ---- 8. and so is a payment row that cannot reach its booking ----------
// Same discarded-result bug, on the loop that runs once per ledger row. A
// Payment with no relation is a Revenue entry that belongs to no booking: it
// still sums into the P&L, it just cannot be traced to anything. Reported per
// row rather than once, because which rows were orphaned is the useful part.
{
  const relations = [];
  globalThis.fetch = mockGhl([], {
    relations,
    associations: ASSOCIATIONS.filter((a) => a.key !== "payment_transaction"),
  });
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);

  assert.strictEqual(res.ghl.ok, true, "still never fails the settlement");
  const misses = (res.ghl.unlinked || []).filter((u) => u.object === "custom_objects.payments");
  assert.strictEqual(misses.length, res.ghl.paymentIds.length,
    "every Payment that could not be joined to its booking is reported, got "
      + misses.length + " for " + res.ghl.paymentIds.length + " payments");
  assert.ok(misses.every((m) => m.association === "payment_transaction"), "naming the association");
  assert.ok(misses.some((m) => /rent_split_owner/.test(m.consequence)),
    "and saying WHICH row is orphaned, which is the part worth reading");
  console.log("8) Each Payment row that cannot reach its booking is reported, by entry type");
}

// ---- 9. the owner is linked to the booking, not just the property -------
// Added 2026-11-30 with the client-portal owner statement.
//
// booked_at already joined the booking to its property, and for the dashboard
// that was enough -- staff see everything. The client portal does not work that
// way: it decides what a signed-in member may see from that record's OWN link
// to them, and it will not walk booking -> property -> owner. Without this
// relation an owner's statement shows no bookings. Not an error. Empty.
{
  const relations = [];
  globalThis.fetch = mockGhl([], { relations });
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);

  const ownerLink = relations.find((r) => r.associationId === "a-txn-owner");
  assert.ok(ownerLink, "the booking carries a transaction_owner relation");
  assert.strictEqual(ownerLink.firstRecordId, "owner-1", "pointing at the property's owner contact");
  assert.strictEqual(ownerLink.secondRecordId, res.ghl.transactionId, "and at this booking");
  console.log("9) The booking is linked to its owner, so the client portal can show it to them");
}

// ---- 10. and so is every ledger row -------------------------------------
// Same reason, once per Payment. A statement missing one row is wrong by that
// row's amount and says nothing about it, which is worse than failing.
{
  const relations = [];
  globalThis.fetch = mockGhl([], { relations });
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);

  const payOwner = relations.filter((r) => r.associationId === "a-pay-owner");
  assert.strictEqual(payOwner.length, res.ghl.paymentIds.length,
    "every Payment row carries a payment_owner relation, got " + payOwner.length
      + " for " + res.ghl.paymentIds.length + " payments");
  assert.ok(payOwner.every((r) => r.firstRecordId === "owner-1"), "all pointing at the owner");
  assert.deepStrictEqual(
    payOwner.map((r) => r.secondRecordId).sort(),
    [...res.ghl.paymentIds].sort(),
    "one per payment, and the same payments",
  );
  console.log("10) Every ledger row is linked to the owner, so no row is silently missing from the statement");
}

// ---- 11. a property with no owner is REPORTED, not skipped quietly ------
// The control for 9 and 10: if this passed silently, those two would pass on an
// account where nothing is linked and the statement is empty for everyone.
{
  const relations = [];
  globalThis.fetch = mockGhl([], { relations, ownerContactId: null });
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor("Test Villa 2"), captures);

  assert.strictEqual(res.ghl.ok, true, "still never fails the settlement");
  const miss = (res.ghl.unlinked || []).find((u) => u.association === "transaction_owner");
  assert.ok(miss, "an ownerless property is reported");
  assert.strictEqual(miss.reason, "property_has_no_property_owner_relation");
  assert.match(miss.consequence, /silently empty/i, "and names the failure mode, which is silence");
  assert.ok(!relations.some((r) => r.associationId === "a-txn-owner" || r.associationId === "a-pay-owner"),
    "and no owner link is invented for a property that has no owner");
  console.log("11) A property with no owner is reported instead of producing a silently empty statement");
}

console.log("\nPASS — a Transaction that could not find its Property says so, instead of showing a blank name.");
