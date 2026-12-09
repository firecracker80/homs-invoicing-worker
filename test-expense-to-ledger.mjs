// An owner's expense reaches the owner's statement.
// Run: node test-expense-to-ledger.mjs
//
// Phase 4 of EXPENSE-ATTRIBUTION-SCOPE.md. Before this, an expense the OWNER
// bore appeared on exactly one page -- the MANAGER's -- because the owner
// statement is built from the ledger and the ledger had no expense entry type.
// The person paying for the fridge repair never saw the fridge repair.
//
// The webhook carries no record id. Yari, 2026-10-07: "record.id is not exposed
// on the object workflow." So the POST is a nudge, and the Worker reconciles the
// whole location: post what qualifies, remove what no longer does.
import assert from "node:assert";

const { ownerLedgerRowFor, reconcileOwnerExpenses, handleExpenseApproved } =
  await import("./src/expenses.js");

const expense = (props, id = "exp1") => ({ id, properties: props });
const owned = {
  paid_by: "owner", review_status: "approved", paid_on: "2026-07-15",
  amount: { value: 250, currency: "DOP" }, currency: "dop", expense_name: "Fridge repair",
};

// A ledger stub that behaves like the real table: keyed on
// (booking_id, entry_type, reference), upserting rather than duplicating.
function fakeLedger(seed = []) {
  const rows = new Map(seed.map((r) => [r.reference, { ...r }]));
  return {
    rows,
    sql: [],
    prepare(sql) {
      this.sql.push(sql);
      const db = this;
      return {
        bind(...args) {
          return {
            async run() {
              if (/^INSERT INTO ledger_entries/.test(sql)) {
                const [, bookingId, , recipientName, , , amountMinor, currency, description, reference, createdAt] = args;
                // Model the real table rather than a Map. The unique index on
                // (booking_id, entry_type, reference) means a second write for
                // the same expense only CHANGES anything if the statement says
                // DO UPDATE; an INSERT OR IGNORE silently keeps the old row.
                // A stub that always overwrites cannot tell those apart, and
                // "leaves an owner charged the old amount after a correction"
                // is precisely the bug worth catching.
                if (rows.has(reference) && !/DO UPDATE SET/.test(sql)) return;
                rows.set(reference, { reference, bookingId, recipientName, amountMinor, currency, description, createdAt });
              } else if (/^DELETE FROM ledger_entries/.test(sql)) {
                rows.delete(args[1]);
              } else throw new Error(`unexpected write: ${sql}`);
            },
            async all() {
              if (!/^SELECT reference/.test(sql)) throw new Error(`unexpected read: ${sql}`);
              return { results: [...rows.values()].map((r) => ({ reference: r.reference })) };
            },
          };
        },
      };
    },
  };
}

// ---- 1. an owner's approved expense becomes one ledger row ----------
{
  const { row, skip } = ownerLedgerRowFor(expense(owned), "exp1");
  assert.strictEqual(skip, undefined);
  assert.strictEqual(row.recipient, "owner");
  assert.strictEqual(row.entryType, "expense_owner");
  assert.strictEqual(row.category, "expense");
  assert.strictEqual(row.amountMinor, -25000, "negative: it reduces what the owner is owed");
  assert.strictEqual(row.currency, "DOP", "in the currency it was incurred in");
  assert.strictEqual(row.description, "Fridge repair");
  console.log("1) An owner's approved expense becomes one negative ledger row, in its own currency");
}

// ---- 2. the key is the expense record, so a correction corrects -----
{
  const a = ownerLedgerRowFor(expense(owned, "exp1"), "exp1").row;
  const b = ownerLedgerRowFor(expense({ ...owned, amount: { value: 400 } }, "exp1"), "exp1").row;
  assert.strictEqual(a.bookingId, b.bookingId, "same record, same key");
  // Asserted against the record id, not just against each other -- two rows both
  // carrying an empty reference are also "equal", and that would merge every
  // expense on the account into one row.
  assert.strictEqual(a.reference, "exp1");
  assert.strictEqual(b.amountMinor, -40000, "and the corrected amount, not an extra row");

  const other = ownerLedgerRowFor(expense(owned, "exp2"), "exp2").row;
  assert.notStrictEqual(other.bookingId, a.bookingId, "a different expense is a different row");
  assert.notStrictEqual(other.reference, a.reference, "on both halves of the key");

  // Namespaced so it can never collide with a real booking id, which shares
  // this column and this index.
  assert.strictEqual(a.bookingId, "expense:exp1");
  console.log("2) The row is keyed on the expense record, so re-posting corrects rather than duplicates");
}

// ---- 3. the period is the expense's, not the webhook's --------------
{
  const db = fakeLedger();
  await reconcileOwnerExpenses({ LEDGER_DB: db }, "L1", [expense(owned)]);
  assert.ok(db.rows.get("exp1").createdAt.startsWith("2026-07-15"),
    "a receipt entered in October for a July repair belongs in July");
  assert.ok(!db.rows.get("exp1").createdAt.startsWith(new Date().toISOString().slice(0, 10)));
  console.log("3) The ledger date is the expense's Paid On, not the moment the webhook fired");
}

// ---- 4. everything it refuses, and why ------------------------------
{
  const cases = [
    ["manager's own cost", { ...owned, paid_by: "manager" }, "manager_borne"],
    ["nobody said whose", { ...owned, paid_by: undefined }, "not_attributed"],
    ["still Needs Review", { ...owned, review_status: "needs_review" }, "not_approved"],
    ["no amount", { ...owned, amount: null }, "no_amount"],
    ["zero amount", { ...owned, amount: { value: 0 } }, "zero_amount"],
    ["no Paid On", { ...owned, paid_on: null }, "no_paid_on"],
  ];
  for (const [what, props, expected] of cases) {
    const { row, skip } = ownerLedgerRowFor(expense(props), "exp1");
    assert.strictEqual(skip, expected, `${what} -> ${expected}`);
    assert.strictEqual(row, undefined, `${what} writes nothing`);
  }
  console.log(`4) All ${cases.length} refusals are named, and none of them writes a row`);
}

// ---- 5. a nudge reconciles the whole location -----------------------
// The webhook cannot say which record changed, so this posts what qualifies and
// counts what did not, from whatever the account currently holds.
{
  const db = fakeLedger();
  const out = await reconcileOwnerExpenses({ LEDGER_DB: db }, "L1", [
    expense(owned, "a"),
    expense({ ...owned, amount: { value: 100 }, expense_name: "Paint" }, "b"),
    expense({ ...owned, paid_by: "manager" }, "c"),
    expense({ ...owned, review_status: "needs_review" }, "d"),
  ]);
  assert.strictEqual(out.posted, 2);
  assert.deepStrictEqual(out.skipped, { manager_borne: 1, not_approved: 1 });
  assert.deepStrictEqual([...db.rows.keys()].sort(), ["a", "b"]);
  assert.strictEqual(db.rows.get("b").amountMinor, -10000);
  console.log("5) A nudge posts every qualifying expense on the location and counts the rest");
}

// ---- 6. and removes what stopped qualifying -------------------------
// The case a per-record webhook could never have handled: nothing fires for a
// record that stopped qualifying, so un-approving an expense would have left
// the deduction in place forever, taking money off an owner for something
// retracted.
{
  const db = fakeLedger([{ reference: "a" }, { reference: "b" }, { reference: "gone" }]);
  const out = await reconcileOwnerExpenses({ LEDGER_DB: db }, "L1", [
    expense(owned, "a"),
    expense({ ...owned, review_status: "needs_review" }, "b"), // un-approved
    // "gone" was deleted in GHL and is not in the account at all any more
  ]);
  assert.strictEqual(out.posted, 1);
  assert.strictEqual(out.removed, 2, "the un-approved one and the deleted one both stop deducting");
  assert.deepStrictEqual([...db.rows.keys()], ["a"]);
  console.log("6) An expense that stops qualifying stops deducting, including one deleted in GHL");
}

// ---- 7. it reconciles to the same place however often it runs -------
// A workflow that fires on every record update will nudge this far more often
// than anything changes. Running twice must not post twice, remove anything, or
// move a figure.
{
  const db = fakeLedger();
  const env = { LEDGER_DB: db };
  const first = await reconcileOwnerExpenses(env, "L1", [expense(owned, "a"), expense(owned, "b")]);
  const snapshot = JSON.stringify([...db.rows.entries()].sort());
  const second = await reconcileOwnerExpenses(env, "L1", [expense(owned, "a"), expense(owned, "b")]);
  assert.deepStrictEqual(second, first, "the same account reconciles to the same report");
  assert.strictEqual(second.removed, 0, "and removes nothing it just wrote");
  assert.strictEqual(JSON.stringify([...db.rows.entries()].sort()), snapshot, "the ledger is unchanged");

  // But an expense that DID change must reach the stored row. Idempotent is not
  // the same as inert, and INSERT OR IGNORE would pass every assertion above
  // while leaving an owner charged the old amount forever after a correction.
  await reconcileOwnerExpenses(env, "L1", [
    expense({ ...owned, amount: { value: 999 }, expense_name: "Fridge repair, corrected" }, "a"),
    expense(owned, "b"),
  ]);
  assert.strictEqual(db.rows.get("a").amountMinor, -99900, "a correction reaches the ledger");
  assert.strictEqual(db.rows.get("a").description, "Fridge repair, corrected");
  assert.strictEqual(db.rows.size, 2, "and does not add a second row for the same expense");
  console.log("7) Reconciling twice changes nothing, but a corrected expense still corrects");
}

// ---- 8. the endpoint: auth, and what it refuses to trust ------------
{
  const RECORDS = [expense(owned, "a")];
  let fetched = [];
  const serve = (status, body) => {
    fetched = [];
    globalThis.fetch = async (url, init) => {
      // The plan gate reads the account's live subscription before doing any
      // work. That is a different upstream and is deliberately NOT recorded:
      // `fetched` exists to assert what this handler does with the EXPENSE
      // data, and counting the gate's lookup would shift every index.
      if (String(url).includes("/locations/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({
          location: { settings: { saasSettings: { saasMode: "none" } } } }) };
      }
      fetched.push({ url: String(url), auth: init?.headers?.Authorization });
      return { ok: status < 400, status, text: async () => JSON.stringify(body) };
    };
  };

  let db;
  const env = (tenant = {}) => {
    db = fakeLedger();
    return {
      TENANTS: { get: async () => ({ plan: "report", brandName: "B", currency: "USD", ghlPit: "pit", ...tenant }) },
      LEDGER_DB: db,
    };
  };
  const post = async (body, e = env(), headers = {}) => {
    const res = await handleExpenseApproved(
      new Request("https://w.dev/ghl-expense-approved", { method: "POST", headers, body: JSON.stringify(body) }), e);
    return { status: res.status, body: await res.json() };
  };

  serve(200, { records: RECORDS });
  const ok = await post({ locationId: "L1" });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.posted, 1);
  assert.strictEqual(db.rows.get("a").amountMinor, -25000);
  assert.ok(fetched[0].url.includes("custom_objects.expenses/records/search"), "read from GHL");

  // The body is a nudge and is trusted for nothing but the location and secret.
  serve(200, { records: RECORDS });
  const spoofed = await post({ locationId: "L1", amount: 999999, paid_by: "owner", recordId: "attacker" });
  assert.strictEqual(spoofed.body.posted, 1);
  assert.strictEqual(db.rows.get("a").amountMinor, -25000, "the body's own figures are ignored entirely");
  assert.strictEqual(db.rows.get("attacker"), undefined);

  // A nudge with no body at all still works -- GHL may send nothing useful.
  serve(200, { records: RECORDS });
  const bare = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", { method: "POST", headers: { "X-Location-Id": "L1" } }), env());
  assert.strictEqual(bare.status, 200);
  assert.strictEqual((await bare.json()).posted, 1, "the location can come from a header alone");

  // Auth, when the tenant sets a secret.
  serve(200, { records: RECORDS });
  const guarded = env({ webhookSecret: "s3cret" });
  assert.strictEqual((await post({ locationId: "L1" }, guarded)).status, 401);
  assert.strictEqual(guarded.LEDGER_DB.rows.size, 0, "and nothing is written on a refused call");
  assert.strictEqual((await post({ locationId: "L1", secret: "s3cret" }, guarded)).status, 200);

  // A secret carrying a stray space still authenticates -- on the paths where a
  // stray space can actually survive.
  //
  // 2026-11-26: a rotated secret went into WF-R2's X-Webhook-Secret header with
  // one trailing space, 33 characters against KV's 32. The only symptom of a
  // mismatch here is a bare 401, indistinguishable from a wrong key, a revoked
  // PIT or a missing scope, and it cost an hour to tell apart once.
  //
  // A HEADER cannot carry that space: Headers normalises the value, so
  // handleExpenseApproved is handed "s3cret" however many spaces were typed, and
  // asserting on a padded header proves nothing about the trim -- that version
  // of this test passed with the trim deleted. The BODY and the QUERY STRING do
  // carry it, and those are the paths a hand-built payload and the free Webhook
  // action use.
  serve(200, { records: RECORDS });
  const padded = env({ webhookSecret: "s3cret" });
  const paddedRes = await post({ locationId: " L1 ", secret: "s3cret " }, padded);
  assert.strictEqual(paddedRes.status, 200, "a pasted-in space is not a wrong key");
  assert.ok(padded.LEDGER_DB.rows.size > 0, "and the call does its work, not merely pass auth");

  serve(200, { records: RECORDS });
  const paddedUrl = env({ webhookSecret: "s3cret" });
  const paddedUrlRes = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved?locationId=L1&secret=%20s3cret%20",
      { method: "POST" }), paddedUrl);
  assert.strictEqual(paddedUrlRes.status, 200, "and the same holds for the URL the free action must use");

  // The control: the trim strips OUTER whitespace and nothing else, so a secret
  // that merely looks similar is still refused. Without this, a looser
  // comparison would satisfy both assertions above.
  serve(200, { records: RECORDS });
  const nearMiss = env({ webhookSecret: "s3cret" });
  const nearMissRes = await post({ locationId: "L1", secret: "s3c ret" }, nearMiss);
  assert.strictEqual(nearMissRes.status, 401, "trimming is not a licence to ignore inner whitespace");
  assert.strictEqual(nearMiss.LEDGER_DB.rows.size, 0, "and nothing is written on a refused call");

  // The query string, because of which GHL action can call this.
  //
  // GHL has two webhook actions. Custom webhook is PREMIUM and can set
  // headers; plain Webhook is FREE but posts its own fixed payload and cannot
  // add a header or a body of ours. Every expense change in every client
  // account fires one of these, so being callable by the free one is the
  // difference between this costing nothing and costing a cent a time.
  //
  // The URL is the only channel that action leaves us.
  const qs = async (search, e) => {
    const res = await handleExpenseApproved(
      new Request(`https://w.dev/ghl-expense-approved${search}`, { method: "POST" }), e);
    return { status: res.status, body: await res.json() };
  };

  serve(200, { records: RECORDS });
  const viaUrl = await qs("?locationId=L1", env());
  assert.strictEqual(viaUrl.status, 200, "the free Webhook action has nowhere but the URL");
  assert.strictEqual(viaUrl.body.posted, 1);

  serve(200, { records: RECORDS });
  const guardedUrl = env({ webhookSecret: "s3cret" });
  assert.strictEqual((await qs("?locationId=L1", guardedUrl)).status, 401,
    "a query-string call is still refused without the secret");
  assert.strictEqual(guardedUrl.LEDGER_DB.rows.size, 0);
  assert.strictEqual((await qs("?locationId=L1&secret=s3cret", guardedUrl)).status, 200);

  // A header still wins over a query string, so a Custom webhook that sets
  // both does not get authenticated by the more exposed of the two.
  serve(200, { records: RECORDS });
  const bothEnv = env({ webhookSecret: "s3cret" });
  const both = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved?locationId=WRONG&secret=wrong",
      { method: "POST", headers: { "X-Location-Id": "L1", "X-Webhook-Secret": "s3cret" } }), bothEnv);
  assert.strictEqual(both.status, 200, "the header is read first, not the URL");

  console.log("8) The endpoint reads from GHL, ignores the body's figures, and authenticates by header, body or URL");
}

// ---- 9. an account with no Expenses object is not an outage ---------
// Every client account today, per the 2026-10-06 sweep. A workflow pointed at
// one must not mark its run failed.
{
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => '{"message":"not found"}' });
  const res = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", { method: "POST", body: JSON.stringify({ locationId: "L1" }) }),
    { TENANTS: { get: async () => ({ plan: "report", ghlPit: "pit" }) }, LEDGER_DB: fakeLedger() });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).skipped, "no_expenses_object");
  console.log("9) An account without the Expenses object answers 200, not a failed workflow run");
}

// ---- 10. an unknown tenant is refused before any GHL call -----------
{
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, status: 200, text: async () => "{}" }; };
  const res = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", { method: "POST", body: JSON.stringify({ locationId: "nope" }) }),
    { TENANTS: { get: async () => null } });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(called, false, "and no PIT is used against an account we do not know");
  console.log("10) An unknown locationId is refused before anything is fetched");
}

// ---- 11. an expense knows WHICH owner it belongs to ------------------
// Yari, 2026-10-07: "fix the owner name on expense rows."
//
// There is no owner field on an expense, and the first version read a
// `p.owner_name` that does not exist, so every row carried null. On a
// single-owner account nothing showed -- which is exactly why it survived
// review. On an account with several owners it would have put one owner's
// repair on another owner's statement.
//
// The expense knows its PROPERTY and the tenant record knows each property's
// owner: the same chain a rent split already walks, resolved the same way so an
// expense and a booking on one property can never disagree about whose it is.
{
  const { ownerNameFor } = await import("./src/expenses.js");

  // A contact relation FIRST, because expenses carry one and taking relations[0]
  // would read a contact id as a property id and resolve every owner to the
  // account default without ever looking wrong.
  const linked = (propertyRecordId) => ({
    id: "e1", properties: owned,
    relations: [
      { objectKey: "contact", recordId: "contact-123" },
      { objectKey: "custom_objects.properties", recordId: propertyRecordId },
    ],
  });
  const names = new Map([["p1", "Casa Bonita"], ["p2", "Villa Verde"]]);
  const tenant = {
    ownerName: "Account Owner",
    propertyOwnerNames: { "Casa Bonita": "Carlos Mendoza", "Villa Verde": "Elena Marchetti" },
  };

  assert.strictEqual(ownerNameFor(linked("p1"), names, tenant), "Carlos Mendoza");
  assert.strictEqual(ownerNameFor(linked("p2"), names, tenant), "Elena Marchetti",
    "a second property resolves to a different owner, which is the whole point");

  // An account with one owner has no map, finds nothing, and keeps the name it
  // already had -- the common case, and it must not break to serve the rare one.
  assert.strictEqual(ownerNameFor(linked("p1"), names, { ownerName: "Solo Owner" }), "Solo Owner");

  // An expense linked to no property, or to one whose name cannot be resolved,
  // gets NO name on a multi-owner account. `tenant` here has two owners, so
  // "Account Owner" would be a guess at which of them pays -- and the row would
  // then carry a name that disagrees with the relation the statement scopes by.
  //
  // These two cases asserted "Account Owner" until 2026-12-03. That was the
  // defect, not the contract: the comment said "falls back rather than inventing
  // an owner" while doing exactly that. Re-expressed, not re-baselined.
  assert.strictEqual(ownerNameFor({ id: "e", properties: owned }, names, tenant), null,
    "an expense linked to no property on a two-owner account is unattributed, not the account name");
  assert.strictEqual(ownerNameFor(linked("unknown"), names, tenant), null,
    "and so is one whose property cannot be resolved");
  assert.strictEqual(ownerNameFor(linked("p1"), names, {}), null, "and nothing at all is null, not a guess");

  // It reaches the ledger row, not just the helper.
  const db = fakeLedger();
  await reconcileOwnerExpenses({ LEDGER_DB: db }, "L1", [linked("p1")], { propertyNames: names, tenant });
  assert.strictEqual(db.rows.get("e1").recipientName, "Carlos Mendoza",
    "the name is bound into the row, not merely computed");
  console.log("11) An expense resolves to its property's owner, and falls back to the account's");
}

// ---- 12. the endpoint resolves owners for real -----------------------
// Case 11 passes the property names in by hand, so it proves the resolution and
// nothing about whether the endpoint ever fetches them. Deleting that fetch
// leaves every row on the account-wide owner -- correct on a single-owner
// account, wrong on exactly the accounts this was built for.
{
  const EXPENSES = [{
    id: "x1", properties: { ...owned, paid_by: "owner" },
    relations: [{ objectKey: "custom_objects.properties", recordId: "prop-a" }],
  }];
  const PROPERTIES = [
    { id: "prop-a", properties: { property_name: "Casa Bonita" } },
    { id: "prop-nameless", properties: {} },
  ];

  let fetchedProperties = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.includes("custom_objects.properties")
      ? (fetchedProperties = true, { records: PROPERTIES })
      : { records: EXPENSES };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };

  const db = fakeLedger();
  const res = await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", {
      method: "POST", body: JSON.stringify({ locationId: "L1" }),
    }),
    {
      TENANTS: {
        get: async () => ({ plan: "report",
          ghlPit: "pit", ownerName: "Account Owner",
          propertyOwnerNames: { "Casa Bonita": "Carlos Mendoza" },
        }),
      },
      LEDGER_DB: db,
    });

  assert.strictEqual(res.status, 200);
  assert.ok(fetchedProperties, "the endpoint actually goes and gets the property names");
  assert.strictEqual(db.rows.get("x1").recipientName, "Carlos Mendoza",
    "and the row carries the property's own owner, not the account default");

  // A property with no name must not become its own id. An id is not a name,
  // and propertyOwnerNames is keyed by name -- a map from id to id would never
  // match anything while looking like it had been populated.
  const { ownerNameFor } = await import("./src/expenses.js");
  const names = new Map(PROPERTIES.map((r) => [r.id, r?.properties?.property_name]).filter(([, n]) => n));
  assert.strictEqual(names.has("prop-nameless"), false, "a nameless property is left out, not faked");
  assert.strictEqual(
    ownerNameFor({ relations: [{ objectKey: "custom_objects.properties", recordId: "prop-nameless" }] },
      names, { ownerName: "Account Owner" }),
    "Account Owner", "and falls back rather than resolving to nonsense");
  console.log("12) The endpoint fetches property names itself, and a nameless property falls back");
}

// ---- 13. several owners, without anybody maintaining a list ----------
// Yari, 2026-10-07: "since the custom values only capture 1 owner name, did the
// merger fix how to capture various owner names? my suggestion would be to tag
// them."
//
// It did not -- propertyOwnerNames is a map nothing populates, so a multi-owner
// account meant hand-editing tenant JSON. Tags turn out not to be needed: GHL
// already carries this as two LABELLED associations, expense_owner and
// property_owner, both to a real contact. That beats a tag because it is a typed
// relation rather than a string somebody has to keep spelling the same way.
{
  const { ownerNameFor, ownerContactIdsFor } = await import("./src/expenses.js");

  const contactNames = new Map([["c-carlos", "Carlos Mendoza"], ["c-elena", "Elena Marchetti"]]);
  const propertyOwners = new Map([["p1", "c-carlos"], ["p2", "c-elena"]]);
  const propertyNames = new Map([["p1", "Casa Bonita"], ["p2", "Villa Verde"]]);
  const tenant = { ownerName: "Account Owner", propertyOwnerNames: { "Casa Bonita": "Stale Config Name" } };

  const viaProperty = (pid) => ({
    properties: owned, relations: [{ objectKey: "custom_objects.properties", recordId: pid }],
  });

  // Two properties, two owners, nothing configured anywhere.
  assert.strictEqual(ownerNameFor(viaProperty("p1"), propertyNames, {}, contactNames, propertyOwners), "Carlos Mendoza");
  assert.strictEqual(ownerNameFor(viaProperty("p2"), propertyNames, {}, contactNames, propertyOwners), "Elena Marchetti",
    "a second owner on the same account, with no map to maintain");

  // The expense's OWN contact link wins: it is the more specific statement, and
  // handleCreateExpense already sets it.
  const direct = {
    properties: owned,
    relations: [
      { objectKey: "contact", recordId: "c-elena" },
      { objectKey: "custom_objects.properties", recordId: "p1" },
    ],
  };
  assert.deepStrictEqual(ownerContactIdsFor(direct, propertyOwners), ["c-elena", "c-carlos"],
    "its own contact first, the property's second");
  assert.strictEqual(ownerNameFor(direct, propertyNames, tenant, contactNames, propertyOwners), "Elena Marchetti");

  // A real linked contact beats a configured name, because somebody linked it
  // and the custom value was typed once at provisioning and never revisited.
  assert.strictEqual(ownerNameFor(viaProperty("p1"), propertyNames, tenant, contactNames, propertyOwners),
    "Carlos Mendoza", "not the stale config name");

  // And the old chain still works where there is no contact to find, so an
  // account that never links one is unaffected.
  assert.strictEqual(ownerNameFor(viaProperty("p1"), propertyNames, tenant, new Map(), new Map()),
    "Stale Config Name");
  // p9 is a property nothing can resolve, on an account with several owners.
  // This asserted "Account Owner" until 2026-12-03 -- the same defect as the
  // cases above, in the contact-linked chain: the account-wide name named a real
  // owner for a cost that was never shown to be theirs.
  assert.strictEqual(ownerNameFor(viaProperty("p9"), propertyNames, tenant, contactNames, propertyOwners),
    null, "an unresolvable property on a multi-owner account leaves the row unattributed");
  console.log("13) Several owners resolve from their own linked contacts, with the configured names as fallback");
}

// ---- 14. and the endpoint goes and gets those names -----------------
{
  const EXPENSES = [
    { id: "x1", properties: { ...owned, paid_by: "owner" },
      relations: [{ objectKey: "custom_objects.properties", recordId: "p1" }] },
    { id: "x2", properties: { ...owned, paid_by: "owner" },
      relations: [{ objectKey: "custom_objects.properties", recordId: "p2" }] },
  ];
  const PROPERTIES = [
    { id: "p1", properties: { property_name: "Casa Bonita" }, relations: [{ objectKey: "contact", recordId: "c-carlos" }] },
    { id: "p2", properties: { property_name: "Villa Verde" }, relations: [{ objectKey: "contact", recordId: "c-elena" }] },
  ];
  const CONTACTS = { "c-carlos": { firstName: "Carlos", lastName: "Mendoza" }, "c-elena": { name: "Elena Marchetti" } };

  const asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    const contact = u.match(/\/contacts\/([^/?]+)/);
    if (contact) { asked.push(contact[1]); return { ok: true, status: 200, text: async () => JSON.stringify({ contact: CONTACTS[contact[1]] }) }; }
    const body = u.includes("custom_objects.properties") ? { records: PROPERTIES } : { records: EXPENSES };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };

  const db = fakeLedger();
  await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", { method: "POST", body: JSON.stringify({ locationId: "L1" }) }),
    { TENANTS: { get: async () => ({ plan: "report", ghlPit: "pit", ownerName: "Account Owner" }) }, LEDGER_DB: db });

  assert.strictEqual(db.rows.get("x1").recipientName, "Carlos Mendoza", "built from firstName + lastName");
  assert.strictEqual(db.rows.get("x2").recipientName, "Elena Marchetti", "or from name, whichever the contact has");
  assert.deepStrictEqual(asked.sort(), ["c-carlos", "c-elena"], "each referenced contact fetched exactly once");

  // A contact that cannot be read must not cost the row its place in the
  // ledger. It still posts -- but UNATTRIBUTED, not on the account owner.
  // Changed 2026-12-03: these fixtures link two owner contacts, so the account
  // provably has two owners and "Account Owner" would be naming one of them for
  // a cost that could belong to either. The 404 is exactly when the name is
  // least known, which is the worst moment to guess at it.
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (/\/contacts\//.test(u)) return { ok: false, status: 404, text: async () => "{}" };
    return { ok: true, status: 200, text: async () => JSON.stringify(u.includes("custom_objects.properties") ? { records: PROPERTIES } : { records: EXPENSES }) };
  };
  const db2 = fakeLedger();
  await handleExpenseApproved(
    new Request("https://w.dev/ghl-expense-approved", { method: "POST", body: JSON.stringify({ locationId: "L1" }) }),
    { TENANTS: { get: async () => ({ plan: "report", ghlPit: "pit", ownerName: "Account Owner" }) }, LEDGER_DB: db2 });
  assert.strictEqual(db2.rows.size, 2, "the rows still post -- the cost is never dropped");
  assert.strictEqual(db2.rows.get("x1").recipientName, null,
    "unattributed, because the account has two owners and this one could not be read");
  assert.strictEqual(db2.rows.get("x2").recipientName, null);
  console.log("14) The endpoint resolves each owner's real name, and an unreadable contact still posts");
}

console.log("\nPASS — a nudge leaves the ledger matching the account: every owner expense posted once, attributed to the right owner, in its own currency, dated when it was paid, and none that stopped qualifying.");
