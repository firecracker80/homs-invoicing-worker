// Writing the ledger twice must not write it twice.
// Run: node test-ledger-idempotency.mjs
//
// Why this file exists (Yari, 2026-12-01): "make the ghl object write the
// record, not a copy." A copy that fails can be shrugged off. A RECORD that
// fails has to be retryable -- and a retry that duplicates rows is worse than
// the failure it is fixing, because statements SUM these rows. A doubled
// Payment set does not look broken; it looks like twice the money.
//
// Three things had to be true before a retry was safe, and none of them were:
//
//   1. Payment creation deduped by payment_reference. The loop created one
//      record per row unconditionally. payment_reference is already a natural
//      key (`${bookingId}-${entry_type}`) -- nothing checked it.
//   2. transactionId persisted the MOMENT it is created, not at the end. It
//      used to be written onto the snapshot only after a fully successful
//      sync, so a partial failure orphaned the Transaction and the retry made
//      a second one.
//   3. ok meaning BOTH halves. It was `ok: d1.ok` -- a failed GHL write could
//      not make the result not-ok, which is precisely "GHL is a copy".
//
// The dedupe CANNOT use records/search: it runs 4-8s behind a confirmed write
// (see reference_ghl_object_search_index_lag), so a retry seconds after a
// partial failure would search, see nothing, and duplicate everything. It has
// to read the records and match in memory.
import assert from "node:assert";

const { writeLedgerEntries } = await import("./src/ledger.js");

const tenant = { ghlPit: "pit", brandName: "Casa Bonita" };
const captures = { RENT: { gross: 335.1 } };

const makeD1 = () => ({
  prepare: () => ({ bind: () => ({ run: async () => ({ changes: 1 }), all: async () => ({ results: [] }) }) }),
  batch: async () => [],
});

const ASSOCIATIONS = [
  { id: "a-booked-at", key: "booked_at", firstObjectKey: "custom_objects.properties", secondObjectKey: "custom_objects.transactions" },
  { id: "a-guest", key: "transaction_guest", firstObjectKey: "contact", secondObjectKey: "custom_objects.transactions" },
  { id: "a-payment", key: "payment_transaction", firstObjectKey: "custom_objects.payments", secondObjectKey: "custom_objects.transactions" },
  { id: "a-prop-owner", key: "property_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.properties" },
  { id: "a-txn-owner", key: "transaction_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.transactions" },
  { id: "a-pay-owner", key: "payment_owner", firstObjectKey: "contact", secondObjectKey: "custom_objects.payments" },
];

// A GHL that REMEMBERS what it was told to create -- which is the whole point.
// The old mock returned a fresh id for every /records POST and kept nothing, so
// a double write was invisible to it. This one keeps a store, and serves it
// back on a records/search, exactly as the real account would on a retry.
function mockGhl({ properties = ["Test Villa 2"], failOnPayments = false } = {}) {
  const store = { transactions: [], payments: [] };
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    const payload = () => { try { return JSON.parse(init.body || "{}"); } catch { return {}; } };

    if (u.includes("/associations/relations")) return body({ id: "rel-" + ++n });
    if (u.includes("custom_objects.properties/records/search")) {
      return body({ records: properties.map((name, i) => ({
        id: "prop-" + i,
        properties: { property_name: name },
        relations: [{ associationId: "a-prop-owner", objectKey: "contact", recordId: "owner-1" }],
      })) });
    }
    if (u.includes("custom_objects.ota_channels/records/search")) return body({ records: [] });
    // The retry's dedupe source. Returns what this mock has actually created.
    if (u.includes("custom_objects.payments/records/search")) {
      return body({ records: store.payments });
    }
    if (u.includes("/associations")) return body({ associations: ASSOCIATIONS });
    if (u.includes("/records/search")) return body({ records: [] });

    if (u.includes("custom_objects.transactions/records")) {
      const rec = { id: "txn-" + ++n, properties: payload().properties || {} };
      store.transactions.push(rec);
      return body({ record: rec });
    }
    if (u.includes("custom_objects.payments/records")) {
      // The realistic orphan: the Transaction landed AND we got its id back,
      // then the sync died partway through the Payments. This is the case the
      // fix has to cover -- we know the id, so we must not lose it.
      //
      // The other partial failure, where the Transaction is written but the
      // RESPONSE never reaches us, is not recoverable and this does not pretend
      // otherwise: an id we never received cannot be persisted, and that retry
      // will create a second Transaction. Narrowing that needs a client-supplied
      // idempotency key on the GHL side, which the objects API does not offer.
      if (failOnPayments) throw new Error("GHL went away during the Payments");
      const rec = { id: "pay-" + ++n, properties: payload().properties || {} };
      store.payments.push(rec);
      return body({ record: rec });
    }
    if (u.includes("/records")) return body({ record: { id: "rec-" + ++n } });
    return body({});
  };
  return { fetchImpl, store };
}

const snapshotFor = () => ({
  bookingId: "BK-IDEM", locationId: "L1",
  propertyCode: "Test Villa 2", bookingSource: null,
  guest: { name: "Retry Guest" },
  stay: { checkIn: "2026-09-28", checkOut: "2026-09-30", nights: 2, nightlyRate: 135 },
  charges: { rentTotal: 270, cleaningFee: 65, processingFee: 20.1 },
  securityDeposit: { total: 0 },
  payout: { basis: 270, ownerPct: 0.85, owner: 229.5, manager: 40.5, cleaningFeeTo: "manager" },
});

const refs = (store) => store.payments.map((p) => p.properties.payment_reference);

// ---- 1. THE DEDUPE TEST -- a second sync must not write a second set ------
// This is the one that had to be written first. Against the old code it fails
// loudly: every Payment row is created again, so the statement doubles.
{
  const { fetchImpl, store } = mockGhl();
  globalThis.fetch = fetchImpl;
  const env = { LEDGER_DB: makeD1() };
  const snapshot = snapshotFor();

  const first = await writeLedgerEntries(env, tenant, snapshot, captures);
  assert.strictEqual(first.ghl.ok, true, "the first sync succeeds");
  const afterFirst = store.payments.length;
  assert.ok(afterFirst > 0, "and it actually created Payment records");

  // The retry. Same snapshot, same rows -- exactly what a resync does.
  const second = await writeLedgerEntries(env, tenant, snapshot, captures);
  assert.strictEqual(second.ghl.ok, true, "the retry reports success");

  assert.strictEqual(store.payments.length, afterFirst,
    `a retry must create NO new Payment records (had ${afterFirst}, now ${store.payments.length}) -- ` +
    "statements SUM these rows, so a duplicate set is doubled money");

  const seen = refs(store);
  assert.strictEqual(new Set(seen).size, seen.length,
    "and no payment_reference appears twice: " + seen.join(", "));

  assert.strictEqual(store.transactions.length, 1,
    "the retry reuses the Transaction rather than creating a second one");

  console.log(`1) A retry writes no duplicate Payments (${afterFirst} rows, still ${store.payments.length} after a second sync)`);
}

// ---- 2. a Transaction that outlived its sync is reused, not re-created ----
// The orphan case. The Transaction is created, the sync then dies. If the id
// was not persisted at the moment of creation, the retry makes a second
// Transaction and the booking has two.
{
  const { fetchImpl, store } = mockGhl({ failOnPayments: true });
  globalThis.fetch = fetchImpl;
  const env = { LEDGER_DB: makeD1() };
  const snapshot = snapshotFor();

  const failed = await writeLedgerEntries(env, tenant, snapshot, captures);
  assert.strictEqual(failed.ghl.ok, false, "the sync failed partway");
  assert.strictEqual(store.transactions.length, 1, "but the Transaction was created before it died");
  assert.strictEqual(store.payments.length, 0, "and no Payment survived");
  assert.ok(snapshot.ghl?.transactionId,
    "its id is on the snapshot ALREADY -- persisted at creation, not at the end, " +
    "or the retry below has nothing to reuse");

  // Now the retry, against a GHL that is working again.
  const { fetchImpl: healthy, store: store2 } = mockGhl();
  store2.transactions.push(...store.transactions);
  globalThis.fetch = healthy;
  const retry = await writeLedgerEntries(env, tenant, snapshot, captures);
  assert.strictEqual(retry.ghl.ok, true, "the retry succeeds");
  assert.strictEqual(store2.transactions.length, 1,
    "and reuses the orphaned Transaction instead of creating a second one");
  assert.ok(store2.payments.length > 0, "finishing the Payments it never got to");

  console.log(`2) A Transaction orphaned by a partial failure is reused on retry (${store2.payments.length} Payments completed, still 1 Transaction)`);
}

// ---- 3. ok means BOTH halves, not just D1 ---------------------------------
{
  const { fetchImpl } = mockGhl({ failOnPayments: true });
  globalThis.fetch = fetchImpl;
  const res = await writeLedgerEntries({ LEDGER_DB: makeD1() }, tenant, snapshotFor(), captures);

  assert.strictEqual(res.d1.ok, true, "D1 wrote fine");
  assert.strictEqual(res.ghl.ok, false, "GHL did not");
  assert.strictEqual(res.ok, false,
    "so the write is NOT ok -- `ok: d1.ok` was the line that made GHL a copy");

  console.log("3) A failed GHL write makes the whole write not-ok");
}

// ---- 4-6. the resync route ------------------------------------------------
// A recorded failure that cannot be fixed is only half a feature: before this
// route, the retry happened only if some LATER ledger event touched the same
// booking, which for a settled, uneventful booking is never.
{
  const { handleResyncGhl } = await import("./src/ledger.js");

  const BK = "BK-RESYNC";
  const makeKv = () => {
    const m = new Map();
    return { m, async get(k, o) { const v = m.get(k); return v == null ? null : (o?.type === "json" ? JSON.parse(v) : v); },
             async put(k, v) { m.set(k, v); } };
  };
  const req = (bookingId, secret = "admin-secret") => ({
    method: "POST",
    json: async () => ({ bookingId }),
    headers: { get: (k) => (k === "X-Admin-Secret" ? secret : null) },
  });

  const seed = async ({ ghlSync, settled = true }) => {
    const kv = makeKv();
    await kv.put("L1", JSON.stringify({ ...tenant, adminSecret: "admin-secret" }));
    await kv.put(BK, JSON.stringify({
      ...snapshotFor(), bookingId: BK, settled,
      captures: { RENT: { gross: 335.1 } },
      ...(ghlSync ? { ghlSync } : {}),
    }));
    return { BOOKINGS: kv, TENANTS: kv, LEDGER_DB: makeD1() };
  };

  // 4. auth
  {
    const { fetchImpl } = mockGhl();
    globalThis.fetch = fetchImpl;
    const env = await seed({ ghlSync: { ok: false, reason: "ghl_sync_failed", attempts: 1 } });
    const res = await handleResyncGhl(req(BK, "wrong"), env);
    assert.strictEqual(res.status, 401, "a wrong admin secret cannot resync anything");

    // No credential at all is refused BEFORE any lookup, so the route cannot be
    // used to find out whether a booking id is real. Probing the live route on
    // 2026-12-01 showed the difference: 400 for a missing id, 404 for an
    // unknown one, 401 only once a real one was supplied -- which answers the
    // question for free.
    const anon = { method: "POST", json: async () => ({ bookingId: BK }), headers: { get: () => null } };
    assert.strictEqual((await handleResyncGhl(anon, env)).status, 401,
      "an anonymous caller is refused before anything is looked up");
    const anonUnknown = { method: "POST", json: async () => ({ bookingId: "BK-NOPE" }), headers: { get: () => null } };
    assert.strictEqual((await handleResyncGhl(anonUnknown, env)).status, 401,
      "and gets the SAME answer for an id that does not exist -- no existence oracle");
    console.log("4) The resync route refuses a wrong secret, and refuses anonymity before any lookup");
  }

  // 5. it finishes the write, and a second call adds nothing
  {
    const { fetchImpl, store } = mockGhl();
    globalThis.fetch = fetchImpl;
    const env = await seed({ ghlSync: { ok: false, reason: "ghl_sync_failed", attempts: 1 } });

    const res = await handleResyncGhl(req(BK), env);
    const payload = await res.json();
    assert.strictEqual(res.status, 200, "the resync succeeds");
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.ghlSync.ok, true, "and the snapshot now records a good sync");
    assert.strictEqual(payload.ghlSync.attempts, 2, "keeping the attempt count -- this booking needed two goes");
    assert.strictEqual(payload.was.ok, false, "and reports what it was before, so the fix is auditable");
    const afterFirst = store.payments.length;
    assert.ok(afterFirst > 0, "Payments were written");

    // The thing that makes a resync route safe to expose at all.
    const again = await handleResyncGhl(req(BK), env);
    assert.strictEqual((await again.json()).skipped, "already_synced",
      "a second resync does not re-run a completed one");
    assert.strictEqual(store.payments.length, afterFirst,
      "and writes no further Payment records");
    console.log(`5) Resync completes a failed write (${afterFirst} Payments) and a second call is a no-op`);
  }

  // 6. nothing to finish is reported, not treated as an error
  {
    const { fetchImpl } = mockGhl();
    globalThis.fetch = fetchImpl;
    const env = await seed({ settled: false });
    const res = await handleResyncGhl(req(BK), env);
    assert.strictEqual(res.status, 200, "asking to resync an unsettled booking is reasonable");
    assert.strictEqual((await res.json()).skipped, "not_settled", "and says why rather than erroring");

    const missing = await handleResyncGhl(req("BK-NOPE"), env);
    assert.strictEqual(missing.status, 404, "a booking that does not exist is a 404");
    console.log("6) Nothing-to-do is reported with a reason; an unknown booking is a 404");
  }
}

// ---- 7. a refund sync that failed can be finished ------------------------
// The cancellation and deposit-refund paths compute their rows from the tier,
// the policy and the claim AT THE MOMENT it happens, and store them nowhere.
// So a failed refund sync could be recorded and still never fixed: there were
// no captures to rebuild from, and the rows were gone.
//
// This is the worse half of the problem settlement had. A settlement that does
// not reach GHL understates income. A REFUND that does not reach GHL leaves
// money the guest is owed, or a deposit the owner kept, missing from the
// statement with no trace of why.
{
  const { recordGhlSync, writeAndSyncRows, handleResyncGhl } = await import("./src/ledger.js");

  const BK = "BK-REFUND";
  const kvMap = new Map();
  const kv = {
    async get(k, o) { const v = kvMap.get(k); return v == null ? null : (o?.type === "json" ? JSON.parse(v) : v); },
    async put(k, v) { kvMap.set(k, v); },
  };
  // A CANCELLED booking: no captures anywhere on it, which is the whole point.
  const snapshot = { ...snapshotFor(), bookingId: BK, settled: true, cancelled: true };
  delete snapshot.captures;

  const refundRows = [
    { recipient: "owner", category: "income", entry_type: "cancellation_rent_refund_owner",
      amount: -180, reference: "cancellation", source: "cancellation", description: "Rent refunded, owner share" },
    { recipient: "owner", category: "income", entry_type: "deposit_claim_retained",
      amount: 50, reference: "deposit_claim", source: "deposit_refund", description: "Damage claim retained" },
  ];

  // The sync fails.
  const broken = mockGhl({ failOnPayments: true });
  globalThis.fetch = broken.fetchImpl;
  const env = { BOOKINGS: kv, TENANTS: kv, LEDGER_DB: makeD1() };
  await kv.put("L1", JSON.stringify({ ...tenant, adminSecret: "admin-secret" }));

  const failed = await writeAndSyncRows(env, tenant, snapshot, refundRows);
  assert.strictEqual(failed.ghl.ok, false, "the refund sync failed");
  recordGhlSync(snapshot, failed, new Date().toISOString(), refundRows);
  await kv.put(BK, JSON.stringify(snapshot));

  const stored = JSON.parse(kvMap.get(BK));
  assert.strictEqual(stored.ghlSync.ok, false, "the failure is recorded");
  assert.strictEqual(stored.ghlSync.pendingRows.length, 2,
    "and the rows are KEPT -- nothing else in the system can rebuild them");
  assert.ok(stored.ghlSync.pendingRows.some(r => r.entry_type === "deposit_claim_retained"),
    "including the retained deposit, which is the row that reaches gross");

  // The resync replays exactly those rows, on a booking with no captures.
  const healthy = mockGhl();
  globalThis.fetch = healthy.fetchImpl;
  const res = await handleResyncGhl({
    method: "POST", json: async () => ({ bookingId: BK }),
    headers: { get: (k) => (k === "X-Admin-Secret" ? "admin-secret" : null) },
  }, env);
  const payload = await res.json();

  assert.strictEqual(res.status, 200, "the resync succeeds with no captures to fall back on");
  assert.strictEqual(payload.ok, true);
  assert.strictEqual(healthy.store.payments.length, 2, "both refund rows reached GHL");
  const written = healthy.store.payments.map(p => p.properties.payment_type);
  assert.ok(written.includes("deposit_claim_retained"), "the retained deposit among them");
  assert.strictEqual(JSON.parse(kvMap.get(BK)).ghlSync.pendingRows, undefined,
    "and pendingRows is cleared, so the next resync does not replay them again");

  console.log("7) A failed refund sync keeps its rows and can be finished later, with no captures to rebuild from");
}

console.log("\nPASS — the GHL objects are the record: a retry is safe, a half-write is a failure, and a failure can be finished.");
