// An expense nobody linked must not be charged to a real owner.
// Run: node test-owner-name-attribution.mjs
//
// Found 2026-12-03 on Mara's test record: it had no owner relation, and the
// ledger row still came out named "Carlos Mendoza" -- a real DEMO-HOMS owner.
// The cause was the last link in ownerNameFor's chain, tenant.ownerName, which
// is correct for an account with ONE owner and a guess for any other.
//
// Why unattributed is the better failure: queryStatement builds its name clause
// as `recipientName ? " AND recipient_name = ?6" : ""`. An unnamed row is
// therefore excluded from every NAMED statement rather than shown on all of
// them, and queryOwnerNames still returns it in a null bucket with its count.
// So the cost goes unallocated and visible instead of billed to the wrong
// person. An unallocated cost is a question somebody asks. A misallocated one
// is a number they trust.
import assert from "node:assert";

const { ownerNameFor, accountOwnerCount, ownerLedgerRowFor } =
  await import("./src/expenses.js");

const owned = { paid_by: "owner", review_status: "approved", paid_on: "2026-06-15",
                expense_name: "Roof repair", amount: 250, currency: "USD" };

const unlinked = { id: "e-unlinked", properties: owned };
const linkedTo = (propertyRecordId, contactId) => ({
  id: "e-linked", properties: owned,
  relations: [
    ...(contactId ? [{ objectKey: "contact", recordId: contactId }] : []),
    { objectKey: "custom_objects.properties", recordId: propertyRecordId },
  ],
});

const propertyNames = new Map([["p1", "Casa Bonita"], ["p2", "Villa Verde"]]);

const ONE_OWNER = { ownerName: "Solo Owner" };
const TWO_OWNERS_BY_NAME = {
  ownerName: "Account Owner",
  propertyOwnerNames: { "Casa Bonita": "Carlos Mendoza", "Villa Verde": "Elena Marchetti" },
};
const TWO_OWNERS_BY_RELATION = new Map([["p1", "c-carlos"], ["p2", "c-elena"]]);

// ---- 1. the common case is untouched ------------------------------------
// Almost every account has one owner. This must not break to serve the rare
// one, or the fix costs more than the defect.
{
  assert.strictEqual(ownerNameFor(unlinked, propertyNames, ONE_OWNER), "Solo Owner",
    "a one-owner account still names its owner on an unlinked expense");
  assert.strictEqual(ownerNameFor(linkedTo("p1"), propertyNames, ONE_OWNER), "Solo Owner");
  console.log("1) A one-owner account still names its owner, linked or not");
}

// ---- 2. THE DEFECT, from the configured map ---------------------------
{
  assert.strictEqual(ownerNameFor(unlinked, propertyNames, TWO_OWNERS_BY_NAME), null,
    "two owners configured and nothing linked: the account name would be a guess");
  assert.notStrictEqual(ownerNameFor(unlinked, propertyNames, TWO_OWNERS_BY_NAME), "Account Owner",
    "which is what it used to return");
  console.log("2) Two configured owners + an unlinked expense = no name invented");
}

// ---- 3. and from live relations, with no configured map at all --------
// This is the shape the real account was in: no propertyOwnerNames, two owner
// contacts linked to two properties. The old code saw an empty map, concluded
// "one owner", and named them.
{
  assert.strictEqual(
    ownerNameFor(unlinked, propertyNames, { ownerName: "Account Owner" }, new Map(), TWO_OWNERS_BY_RELATION),
    null, "two owners are two owners whether they are configured or merely linked");
  console.log("3) Two LINKED owners are detected even with no configured map");
}

// ---- 4. the good path is not collateral damage -----------------------
// The fix must only remove guesses. Every path that actually knows the owner
// has to keep working, or the statements lose rows they used to have.
{
  const contactNames = new Map([["c-carlos", "Carlos Mendoza"], ["c-elena", "Elena Marchetti"]]);
  assert.strictEqual(
    ownerNameFor(linkedTo("p2", "c-elena"), propertyNames, TWO_OWNERS_BY_NAME, contactNames, TWO_OWNERS_BY_RELATION),
    "Elena Marchetti", "a linked contact still wins on a multi-owner account");
  assert.strictEqual(
    ownerNameFor(linkedTo("p1"), propertyNames, TWO_OWNERS_BY_NAME, new Map(), new Map()),
    "Carlos Mendoza", "and so does the per-property configured name");
  console.log("4) Linked contacts and per-property names still resolve on a multi-owner account");
}

// ---- 5. the gate counts owners, not properties ----------------------
// One owner holding three properties is still ONE owner and must keep the
// fallback. Counting properties instead would break the commonest real shape.
{
  const threeProps = new Map([["p1", "c-solo"], ["p2", "c-solo"], ["p3", "c-solo"]]);
  assert.strictEqual(accountOwnerCount({}, threeProps), 1, "three properties, one owner");
  assert.strictEqual(ownerNameFor(unlinked, propertyNames, ONE_OWNER, new Map(), threeProps),
    "Solo Owner", "so the fallback still applies");
  console.log("5) One owner with three properties keeps the fallback");
}

// ---- 6. the count itself ------------------------------------------
{
  assert.strictEqual(accountOwnerCount(undefined, undefined), 0, "no information is not an owner");
  assert.strictEqual(accountOwnerCount({ ownerName: "Solo" }), 0,
    "the account-wide name is not evidence of how many owners there are");
  assert.strictEqual(accountOwnerCount(TWO_OWNERS_BY_NAME), 2);
  assert.strictEqual(accountOwnerCount({}, TWO_OWNERS_BY_RELATION), 2);
  // Blank entries are not owners. A map half-filled in would otherwise read as
  // multi-owner and silently stop naming a single owner's expenses.
  assert.strictEqual(accountOwnerCount({ propertyOwnerNames: { a: "Carlos", b: "   ", c: "" } }), 1,
    "whitespace and empty strings do not count as a second owner");
  console.log("6) The count ignores blanks and does not treat the account name as evidence");
}

// ---- 7. the cost is never DROPPED, only left unattributed ----------
// The whole point of refusing the name is that the row still exists. Skipping
// it instead would hide the cost from the manager too, and an expense nobody
// can see is worse than one nobody has allocated.
{
  const { row, skip } = ownerLedgerRowFor(unlinked, "REC-1", null, "USD");
  assert.strictEqual(skip, undefined, "an unattributed owner expense is still a ledger row");
  assert.strictEqual(row.recipientName, null, "with no name on it");
  assert.strictEqual(row.recipient, "owner", "still an owner cost, just not a named owner's");
  assert.strictEqual(row.amountMinor, -25000);
  console.log("7) An unattributed expense still posts, so the cost is visible rather than lost");
}

console.log(String.fromCharCode(10) + "PASS " + String.fromCharCode(8212) +
  " a cost is attributed to a real owner only where the owner is actually known.");
