// ledger.js
// Materializes money movements into D1 ledger_entries rows, and syncs the
// same rows into the tenant's own GHL account. Two entry points:
//   writeLedgerEntries()  -- settlement (called from payment.js's settle())
//   writeAndSyncRows()    -- shared writer, also called directly by
//                            cancellation.js/reschedule.js for refunds,
//                            cancellation charges, and reschedule adjustments
//
// amount_minor is an INTEGER in minor currency units (cents) -- D1/SQLite
// has no fixed-point decimal type, and floats drift under repeated
// aggregation across a statement period.
//
// Non-blocking by design: a D1 or GHL write failure must never roll back or
// fail money that has already moved. Every caller logs and moves on.
//
// GHL sync (added 2026-09-11): the same rows written to D1 are also written
// into custom_objects.payments (labeled "Revenue" in GHL since 2026-09-21) in
// the tenant's own GHL account, linked to a
// custom_objects.transactions record for the booking. D1 stays the durable
// ledger; GHL is what feeds the admin dashboard's Owner Statement, since the
// dashboard already reads GHL objects and already has the Property/OTA/
// Guest associations in place.
//
// `reference` (added 2026-09-12, schema/002_ledger_add_reference.sql): the
// original (booking_id, entry_type) unique index could tell whether *a* row
// of that type existed for a booking, but not which specific event it was --
// fine for settlement (happens once per booking) but not for refunds/
// reschedules, which can recur on the same booking. Every row now carries a
// `reference` -- ideally the gateway capture/refund id, since that's a real,
// naturally-unique idempotency key; callers without one fall back to a
// caller-supplied constant. Rows that omit it entirely default to their own
// entry_type, preserving the original settlement behavior untouched.

import {
  fetchAllObjectRecords, createObjectRecord, fetchAssociations, linkIfPossible, findRecordByName,
  propertyContactsFor, fetchContactName, fetchContactPayout,
} from "./ghl.js";
import { adminAuthorized } from "./provision.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const toMinor = n => Math.round(Number(n) * 100);
const round2 = n => Math.round(n * 100) / 100;

// The bookingSource values that mean "no platform was involved". composeBooking
// defaults to "Direct"; the others are what a hand-entered or imported booking
// tends to carry for the same thing.
const DIRECT_SOURCES = new Set(["direct", "direct booking", "directo", "website", "manual", ""]);
const isDirectSource = (source) => DIRECT_SOURCES.has(String(source ?? "").trim().toLowerCase());

// "15.5%", and "15%" rather than "15.0%". This is read by prospects.

// What the Transaction record's booking_total and net_payout hold.
//
// Rent, the pet fee and cleaning, and deliberately NOT the processing fee or
// the deposit: the fee is the guest paying the gateway's cut and the deposit is
// the guest's own money held, so neither is revenue. The pet fee is (Yari,
// 2026-09-29: it is part of the rent price), and was missing from this for as
// long as this existed -- a booking with one reported a total lower than the
// guest had paid, on the record everybody reads.
//
// Exported because a reschedule has to recompute it and settlement has to write
// it, and those two being separate expressions of the same rule is exactly how
// the record went stale in the first place -- a duration change moved the dates
// on the Transaction and left the money at whatever the original booking cost.
// petFee is the name this held for the day between the pet fee becoming
// revenue and every add-on becoming revenue. A snapshot has one or the other,
// never both, so summing both is how bookings already in KV keep their totals.
export const bookingTotalOf = (snapshot) =>
  round2(snapshot.charges.rentTotal + earnedAddOns(snapshot) + snapshot.charges.cleaningFee);

export const earnedAddOns = (snapshot) =>
  round2((snapshot.charges?.addOns || 0) + (snapshot.charges?.petFee || 0));

function resolveSecret(tenant, env, nameKey, inlineKey) {
  if (tenant[nameKey] && env[tenant[nameKey]]) return env[tenant[nameKey]];
  return tenant[inlineKey];
}

// Who this booking's property belongs to, read from GHL rather than from
// configuration.
//
// propertyOwnerNames and propertyManagerNames are maps in the tenant record that
// nothing populates, so an account with several owners or several managers meant
// hand-editing KV. GHL already carries both as labelled associations to real
// contacts -- property_owner, and property_manager since 2026-10-07 -- which is
// better than a configured string because somebody maintains it as part of
// running the business rather than as a deployment chore.
//
// Returns only what it is sure of. Every failure here falls back to the
// configured names, which is what every account uses today.
export async function resolvePayoutNamesFromGhl(pit, locationId, propertyCode) {
  if (!pit || !locationId || !propertyCode) return {};
  try {
    const [properties, associations] = await Promise.all([
      fetchAllObjectRecords(pit, locationId, "custom_objects.properties"),
      fetchAssociations(pit, locationId),
    ]);
    const property = findRecordByName(properties, "property_name", propertyCode);
    if (!property) return {};

    const { ownerContactId, managerContactId } = propertyContactsFor(property, associations);
    const [owner, managerName] = await Promise.all([
      ownerContactId ? fetchContactPayout(pit, locationId, ownerContactId) : null,
      managerContactId ? fetchContactName(pit, managerContactId) : null,
    ]);
    return {
      ownerName: owner?.name || undefined,
      managerName: managerName || undefined,
      // Undefined, not null, so `??` in the caller falls through to the
      // account value. A null here would read as a deliberate 0%.
      ownerPct: owner?.ownerPct ?? undefined,
      splitNote: owner?.note || undefined,
    };
  } catch {
    return {};
  }
}

export async function writeLedgerEntries(env, tenant, snapshot, captures) {
  const basis = snapshot.payout.basis;
  const rows = [];

  // Which named individual each role resolves to for this booking's property
  // -- a tenant with several owners/managers needs this to tell their
  // statements apart; a tenant with just one of each can leave it unset and
  // every row for that role just carries a null recipient_name.
  //
  // A contact linked on the property wins over a configured name: somebody
  // linked it while running the business, where a custom value was typed once at
  // provisioning and never revisited.
  //
  // Looked up every time, not only when the configured names are missing. The
  // first version skipped it whenever both were already set, which saved two
  // calls and defeated the entire point -- a configured name can only be
  // overridden by something that bothers to look. The lookup returns {} without
  // a request when there is no PIT or no property, and every failure inside it
  // falls back, so the cost is two reads on a path that already makes many and
  // the risk to a settlement is none.
  const fromGhl = await resolvePayoutNamesFromGhl(
    resolveSecret(tenant, env, "ghlPitSecretName", "ghlPit"), snapshot.locationId, snapshot.propertyCode);

  const ownerName = fromGhl.ownerName ?? snapshot.payout.ownerName ?? null;
  const managerName = fromGhl.managerName ?? snapshot.payout.managerName ?? null;

  // Per-owner split. The account-level pct was written onto the snapshot at
  // booking time; a split on the owner's own contact overrides it here, for the
  // same reason the name does. Only the OWNER percentage is read and the
  // manager's is derived -- `revenue_split_manager_` also exists and the two can
  // contradict each other (85 and 20 are both accepted by the form), so trusting
  // one and deriving the other is the only way the pair cannot disagree.
  if (fromGhl.splitNote) console.warn(`Ledger: ${fromGhl.splitNote}`);
  const resolvedPct = fromGhl.ownerPct ?? snapshot.payout.ownerPct;
  if (resolvedPct !== snapshot.payout.ownerPct) {
    // Written back, not just used locally: cancellation.js and reschedule.js
    // both read snapshot.payout.ownerPct later, and a split applied only to
    // these rows would make a refund reverse a different share than the income
    // it is reversing.
    snapshot.payout.ownerPct = resolvedPct;
    snapshot.payout.owner = round2(basis * resolvedPct);
    snapshot.payout.manager = round2(basis - snapshot.payout.owner);
  }

  // Written back onto the snapshot, not just held locally. nameFor() fills any
  // row that did not set a name of its own from snapshot.payout -- so a resolved
  // name that stayed a local would reach the rows named explicitly below and
  // none of the others, putting two different names on one statement.
  snapshot.payout.ownerName = ownerName;
  snapshot.payout.managerName = managerName;

  // 1. Owner's rent split -- income
  rows.push({
    recipient: "owner", recipientName: ownerName, category: "income", entry_type: "rent_split_owner",
    amount: snapshot.payout.owner, source: "payment_confirmed",
    description: `Rent split ${Math.round(snapshot.payout.ownerPct * 100)}% of $${basis.toFixed(2)}`
  });

  // 2. Manager's rent split -- income
  rows.push({
    recipient: "manager", recipientName: managerName, category: "income", entry_type: "rent_split_manager",
    amount: snapshot.payout.manager, source: "payment_confirmed",
    description: `Rent split ${Math.round((1 - snapshot.payout.ownerPct) * 100)}% of $${basis.toFixed(2)}`
  });

  // 3. Cleaning fee -- income to whoever the profile says (owner or manager)
  if (snapshot.charges.cleaningFee > 0) {
    const cleaningTo = snapshot.payout.cleaningFeeTo === "owner" ? "owner" : "manager";
    rows.push({
      recipient: cleaningTo, recipientName: cleaningTo === "owner" ? ownerName : managerName,
      category: "income", entry_type: "cleaning_fee", source: "payment_confirmed",
      amount: snapshot.charges.cleaningFee,
      description: "Cleaning fee"
    });
  }

  // 4. Security deposit -- liability, held pending inspection, never split,
  // excluded from income. Only if a deposit was actually captured.
  if (captures?.DEP && snapshot.securityDeposit.total > 0) {
    rows.push({
      recipient: "guest", category: "liability", entry_type: "deposit_held", source: "payment_confirmed",
      amount: snapshot.securityDeposit.total,
      description: "Security deposit held pending inspection"
    });
  }

  // 5. Processing fee -- pass-through, retained by whoever received the
  // funds (the tenant's own gateway account), never split, excluded from income.
  if (snapshot.charges.processingFee > 0) {
    const feePct = snapshot.charges.feePct ?? tenant.processingFeePct ?? 0;
    rows.push({
      recipient: "platform", category: "pass_through", entry_type: "processing_fee", source: "payment_confirmed",
      amount: snapshot.charges.processingFee,
      description: `Guest-paid processing fee (${(feePct * 100).toFixed(1)}%)`
    });
  }

  // A "shadow OTA commission" row lived here until 2026-10-15 -- an
  // informational "what Airbnb would have charged" line, written only when a
  // tenant set otaRate. No tenant ever set one, and the ledger holds zero rows
  // in the shadow category, so it never ran. Removed rather than left as config
  // nobody has enabled, which invites someone to trust a number that was never
  // produced.
  //
  // If the comparison is wanted later, the open question is still the one that
  // stopped it: a booking that CAME FROM an OTA has a real commission at that
  // channel's real rate, already recorded on custom_objects.ota_channels, while
  // a DIRECT booking has none at all. The two need different numbers, and
  // booking a commission on a figure that is already net would double-count it.

  return writeAndSyncRows(env, tenant, snapshot, rows);
}

// Shared writer: takes fully-built rows ({ recipient, recipientName?,
// category, entry_type, amount, description, source, reference? }) and
// writes them to D1 + syncs them to GHL. `reference` should be the gateway
// capture/refund id when one exists (the natural idempotency key); rows that
// omit it default to their own entry_type, which is exactly the original
// (booking_id, entry_type) behavior for settlement's one-row-per-type rows.
// What real payment a Revenue row came from: a refund's own id when the row
// carries one, otherwise the settlement capture -- GHL's native payment id for
// an invoice paid in GHL, the PayPal capture id for our own links.
function gatewayRefFor(snapshot, r) {
  if (r.source && r.source !== "payment_confirmed") {
    return r.reference && r.reference !== r.entry_type && !/^(cancellation|reschedule)$/.test(r.reference) ? r.reference : "";
  }
  const cap = r.entry_type === "deposit_held" ? (snapshot.captures?.DEP || snapshot.captures?.RENT) : snapshot.captures?.RENT;
  return cap?.gatewayTransactionId || cap?.captureId || cap?.invoiceId || "";
}

// The name on a row, filled in here rather than at each of the fifteen places
// that build one.
//
// Settlement sets recipientName explicitly. Nothing else did -- every row from
// cancellation.js and reschedule.js went in with it null. That did not matter
// while propertyOwnerNames was broken (fixed in #89), because nobody could
// scope a statement by name. The moment they could, it mattered a great deal:
// queryStatement filters with `recipient_name = ?`, a SQL equality, and NULL
// matches nothing. So Elena's statement showed her 629.00 of rent and neither
// the 629.00 reversal nor the 157.25 cancellation charge -- she would have read
// it as owed 629.00 when she was owed 157.25.
//
// Filled at the boundary instead of at the call sites on purpose: it covers
// every row type that exists and every one added later, and there is no
// sixteenth place to forget.
//
// guest and platform rows stay unnamed. Neither is a statement recipient, and
// giving them a name would put the deposit and the gateway's cut on somebody's
// statement.
const nameFor = (row, snapshot) => row.recipientName ?? (
  row.recipient === "owner" ? snapshot.payout?.ownerName :
  row.recipient === "manager" ? snapshot.payout?.managerName : null
) ?? null;

export async function writeAndSyncRows(env, tenant, snapshot, rows) {
  const cur = tenant.currency || "USD";
  const now = new Date().toISOString();
  const invoiceId = snapshot.ghlInvoice?.invoiceId || null;

  let d1 = { ok: false, reason: "no_ledger_db_binding" };
  if (env.LEDGER_DB) {
    const sql = `INSERT OR IGNORE INTO ledger_entries
      (location_id, booking_id, invoice_number, invoice_id, recipient, recipient_name, category, entry_type, amount_minor, currency, description, source, reference, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    try {
      // OR IGNORE + the (booking_id, entry_type, reference) unique index
      // makes this safe to call more than once for the same event -- a
      // retry just no-ops on rows already written, never double-counts.
      // Different events of the same entry_type on the same booking (e.g.
      // two separate partial refunds) get distinct references instead.
      const stmts = rows.map(r => env.LEDGER_DB.prepare(sql).bind(
        snapshot.locationId, snapshot.bookingId, null, invoiceId,
        r.recipient, nameFor(r, snapshot), r.category, r.entry_type, toMinor(r.amount), cur,
        r.description, r.source || "payment_confirmed", r.reference || r.entry_type, now
      ));
      await env.LEDGER_DB.batch(stmts);
      d1 = { ok: true, rowsWritten: stmts.length };
    } catch (err) {
      d1 = { ok: false, reason: "d1_write_failed", error: err.message };
    }
  }

  const ghl = await syncRowsToGHL(env, tenant, snapshot, rows, now);

  // ok requires BOTH halves (changed 2026-12-01, Yari: "make the ghl object
  // write the record, not a copy"). It was `ok: d1.ok`, which is precisely what
  // made the GHL objects optional -- a failed sync could not make the write
  // not-ok, so nothing downstream had any way to know the record was short.
  //
  // This does NOT roll anything back. A completed settlement stays completed;
  // the guest paid and that is not conditional on our bookkeeping. What changes
  // is that a half-written record now reports itself as one.
  return { ok: d1.ok && ghl.ok, d1, ghl };
}

// Writes the same rows into the tenant's own GHL account: one Transaction
// record per booking (created once at settlement, reused on every later call
// via snapshot.ghl.transactionId), one Payment record per row, each linked
// to that Transaction.
async function syncRowsToGHL(env, tenant, snapshot, rows, now) {
  try {
    const pit = resolveSecret(tenant, env, "ghlPitSecretName", "ghlPit");
    if (!pit) return { ok: false, reason: "no_ghl_pit_configured" };
    const locationId = snapshot.locationId;

    let transactionId = snapshot.ghl?.transactionId || null;
    // True when we arrived with a Transaction already in hand -- i.e. a sync
    // has run before and this one is a retry. It is the only case where
    // Payment rows may already exist, and so the only case worth paying a full
    // Payments read to check.
    const reusedTransaction = Boolean(transactionId);
    let associations = null;
    // Resolved in both branches below: the Payment rows at the end of this
    // function need it whether or not the Transaction was created here.
    let ownerContactId = null;
    const unlinked = [];

    if (!transactionId) {
      const [properties, otaChannels, assocs] = await Promise.all([
        fetchAllObjectRecords(pit, locationId, "custom_objects.properties"),
        fetchAllObjectRecords(pit, locationId, "custom_objects.ota_channels"),
        fetchAssociations(pit, locationId),
      ]);
      associations = assocs;
      const property = findRecordByName(properties, "property_name", snapshot.propertyCode);
      const otaChannel = findRecordByName(otaChannels, "channel_name", snapshot.bookingSource);

      // A Transaction carries no property NAME of its own -- the dashboard
      // resolves it entirely through this relation. So a lookup that finds
      // nothing shows up as a booking with a blank property and no other clue,
      // and on 2026-09-26 that cost two sessions to trace back to a webhook
      // sending the guest's name in the property field.
      //
      // Linking to a guessed property would be worse than not linking, so the
      // behaviour is unchanged: it still skips. What changes is that it says so.
      // The same value keys per-property owner and manager names, so a bad one
      // also silently addresses statements to the account default instead.
      if (!property) {
        unlinked.push({
          object: "custom_objects.properties",
          lookedFor: snapshot.propertyCode ?? null,
          field: "property_name",
          reason: snapshot.propertyCode ? "no_property_record_with_that_name" : "no_propertyCode_on_booking",
          consequence: "dashboard shows no property for this booking, and per-property owner/manager names fall back to the account default",
        });
      }
      // "Direct" is not a channel and never will be: money from a booking
      // platform goes to the client directly and never passes through GHL, so
      // an OTA booking produces no invoice and never reaches this code at all.
      // Every booking that gets here is direct, which made this warn on all of
      // them -- an unlinked report that fires every time is one nobody reads,
      // and it was crowding out the property misses that do matter.
      if (!otaChannel && snapshot.bookingSource && !isDirectSource(snapshot.bookingSource)) {
        unlinked.push({
          object: "custom_objects.ota_channels",
          lookedFor: snapshot.bookingSource,
          field: "channel_name",
          reason: "no_ota_channel_record_with_that_name",
          consequence: "booking is not attributed to a channel",
        });
      }

      // No OTA platform fee applies to a directly-booked, PayPal-settled
      // reservation -- the guest-paid processing fee covers the gateway's own
      // cut, so net payout to the business is the full rent+cleaning total.
      const bookingTotal = bookingTotalOf(snapshot);
      const transaction = await createObjectRecord(pit, locationId, "custom_objects.transactions", {
        transaction_name: `${snapshot.guest?.name || "Guest"} — ${snapshot.stay.checkIn}`,
        guest_name: snapshot.guest?.name || "",
        checkin_date: snapshot.stay.checkIn,
        checkout_date: snapshot.stay.checkOut,
        booking_reference: snapshot.bookingId,
        booking_total: { value: bookingTotal, currency: "default" },
        // platform_fee and net_payout are NOT written, and were retired here on
        // 2026-10-16.
        //
        // They are GHL's vocabulary for a marketplace that takes a cut and pays
        // out, which is not what HOMS does. Neither was ever computed: the fee
        // went out as a hardcoded 0 while the booking carried a real processing
        // fee, and net_payout went out equal to booking_total, so a cancelled
        // booking read as the owner being due the whole thing. The dashboard's
        // "Revenue by property" table had a Net Payout column reading exactly
        // that number.
        //
        // The 85/15 split, the cleaning margin and what each recipient is
        // actually owed live in the ledger and the statements, which compute
        // them. A field on this record that merely looks like a payout invites
        // someone to trust a figure nothing produced.
        payment_status: "paid",
      });
      transactionId = transaction.id;

      // Persisted HERE, not at the end of a successful sync.
      //
      // It used to be written onto the snapshot only by settle(), and only when
      // the whole sync had succeeded. So a sync that created the Transaction and
      // then died -- GHL rate-limited, PIT expired, network gone -- left a real
      // Transaction in the account that nothing on our side knew about. The
      // retry had no id to reuse, created a SECOND Transaction, and the booking
      // ended up with two.
      //
      // Writing it the moment it exists is what makes the retry below safe, and
      // it is the difference between GHL being the record and GHL being a copy:
      // a copy may be half-written and forgotten, a record may not.
      snapshot.ghl = { ...(snapshot.ghl || {}), transactionId };
      if (env?.BOOKINGS) {
        await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot)).catch(() => {});
      }

      // Every link is now CHECKED, and a refused one is reported.
      //
      // All four of these threw their return value away, so a link that did
      // not happen looked exactly like one that did. The guest link had been
      // failing on every booking since a second contact-to-Transaction
      // association ("assigned_cleaner") was created beside "transaction_guest":
      // findAssociationId found two, refused to guess, and returned null. The
      // Villa Azul Transaction of 2026-10-16 carried eleven relations and not
      // one of them was its guest.
      //
      // What that cost: Sofia is instructed to find a booking by reading the
      // contact's relations, which is the only route there is -- Search Object
      // Records matches a custom object's PRIMARY field only, so a Transaction
      // cannot be found by booking_reference (verified live, 0 results). With no
      // guest relation she had nothing to follow, improvised with the booking id
      // from a contact field as though it were a record id, and reported a 404
      // to the manager on a record that was sitting right there.
      //
      // unlinked already reported a property NAME that matched nothing. It could
      // not report a link that was attempted and refused, which is the failure
      // that actually happened and the one nothing would have surfaced.
      const link = async (objectKey, recordId, assocKey, consequence) => {
        const res = await linkIfPossible(
          pit, locationId, associations,
          "custom_objects.transactions", transactionId, objectKey, recordId, assocKey,
        );
        if (!res.linked) unlinked.push({ object: objectKey, association: assocKey, reason: res.reason, consequence });
        return res;
      };

      if (property) await link("custom_objects.properties", property.id, "booked_at",
        "dashboard shows no property for this booking");
      if (otaChannel) await link("custom_objects.ota_channels", otaChannel.id, "booked_via",
        "booking is not attributed to a channel");
      if (snapshot.ghlContactId) await link("contact", snapshot.ghlContactId, "transaction_guest",
        "the booking cannot be reached from the guest, which is the only way an assistant can find it");

      // The owner's OWN link to the booking, added 2026-11-30.
      //
      // booked_at is enough for the dashboard, which reads as staff. It is not
      // enough for the owner: the client portal decides what a signed-in member
      // may see from that record's own link to them, and it will NOT walk
      // booking -> property -> owner. Without this relation an owner's statement
      // shows no bookings at all -- not an error, just silently empty.
      // Only reported when the property WAS found. If it was not, the missing
      // property is already reported above and a second line about its owner is
      // noise on a report that has to stay worth reading.
      if (property) {
        ownerContactId = propertyContactsFor(property, associations).ownerContactId;
        if (!ownerContactId) unlinked.push({
          object: "contact",
          association: "transaction_owner",
          reason: "property_has_no_property_owner_relation",
          consequence: "the owner's client-portal statement will be silently empty for this booking",
        });
      }
      if (ownerContactId) await link("contact", ownerContactId, "transaction_owner",
        "the booking will not appear on the owner's client-portal statement");
    } else {
      associations = await fetchAssociations(pit, locationId);
      // A later call adds Payment rows to a Transaction created earlier, and
      // those rows need the owner link just as much as the first batch did.
      const properties = await fetchAllObjectRecords(pit, locationId, "custom_objects.properties");
      const property = findRecordByName(properties, "property_name", snapshot.propertyCode);
      if (property) ownerContactId = propertyContactsFor(property, associations).ownerContactId;
    }

    // What is already written, so a retry adds nothing twice.
    //
    // Only fetched when a Transaction already existed when we arrived, i.e.
    // this is a retry. A first sync has nothing to dedupe against, and paying
    // for a full Payments read on every settlement would be a cost with no
    // purpose.
    //
    // NOT records/search. That index runs 4-8s behind a confirmed write
    // (reference_ghl_object_search_index_lag), so a retry moments after a
    // partial failure would search, find nothing, and duplicate every row --
    // the exact bug this is here to prevent. fetchAllObjectRecords reads the
    // records themselves.
    const existingPayments = new Map();
    if (reusedTransaction) {
      for (const rec of await fetchAllObjectRecords(pit, locationId, "custom_objects.payments")) {
        const ref = rec?.properties?.payment_reference;
        if (ref && !existingPayments.has(ref)) existingPayments.set(ref, rec.id);
      }
    }

    const paymentIds = [];
    for (const r of rows) {
      // payment_reference has always been a natural key -- bookingId + entry
      // type, unique by construction. Nothing ever checked it before creating.
      const reference = `${snapshot.bookingId}-${r.entry_type}`;
      const already = existingPayments.get(reference);
      if (already) {
        // Already in the account. Keep its id so the caller still gets the full
        // set, and move on. Statements SUM these rows: a second copy is not a
        // tidy-up problem, it is twice the money.
        paymentIds.push(already);
        continue;
      }

      const payment = await createObjectRecord(pit, locationId, "custom_objects.payments", {
        payment_reference: reference,
        payment_type: r.entry_type,
        recipient: r.recipient,
        recipient_name: nameFor(r, snapshot) || "",
        category: r.category,
        // D1 keeps the signed amount (negative = income reversal, for the
        // SUM math statements run on it); GHL just shows how much moved --
        // the entry_type/category already say which direction.
        amount: { value: Math.abs(r.amount), currency: "default" },
        payment_status: "paid",
        // Only real payable income clears for payout -- liabilities (deposit
        // held) and pass-throughs (processing fee)
        // rows never do.
        cleared_for_payout: r.category === "income" ? "yes" : "no",
        processed_at: now.slice(0, 10),
        notes: r.description,
        gateway_transaction_id: gatewayRefFor(snapshot, r),
      });
      paymentIds.push(payment.id);
      const paymentLink = await linkIfPossible(
        pit, locationId, associations,
        "custom_objects.payments", payment.id, "custom_objects.transactions", transactionId,
        "payment_transaction",
      );
      if (!paymentLink.linked) unlinked.push({
        object: "custom_objects.payments", association: "payment_transaction", reason: paymentLink.reason,
        consequence: `the ${r.entry_type} row is not joined to the booking it belongs to`,
      });

      // Same reason as the Transaction's owner link: the portal will not walk
      // payment -> booking -> owner, so every row the statement needs must
      // carry its own link to the owner.
      if (ownerContactId) {
        const ownerPaymentLink = await linkIfPossible(
          pit, locationId, associations,
          "custom_objects.payments", payment.id, "contact", ownerContactId,
          "payment_owner",
        );
        if (!ownerPaymentLink.linked) unlinked.push({
          object: "custom_objects.payments", association: "payment_owner", reason: ownerPaymentLink.reason,
          consequence: `the ${r.entry_type} row will not appear on the owner's client-portal statement`,
        });
      }
    }

    // Reported alongside a successful sync, not instead of one: the rows were
    // written and the Transaction exists. Something just is not joined to it.
    return { ok: true, transactionId, paymentIds, unlinked };
  } catch (err) {
    return { ok: false, reason: "ghl_sync_failed", error: err.message };
  }
}


// ---------------------------------------------------------------- resync ----
//
// One place that decides what a sync outcome means, used by settle() and by the
// resync route below. Two copies of this WILL drift, and a drift here is a
// booking whose records say one thing and whose statement says another.
//
// Returns true when the GHL half is now good.
export function recordGhlSync(snapshot, ledger, now, rows = null) {
  if (!ledger.ghl.ok) {
    // RECORDED, not merely logged. Until 2026-12-01 a failed sync left nothing
    // behind but a console.error: the booking looked settled, the D1 rows
    // existed, and the GHL objects -- which are what the owner statement reads
    // -- were simply short, with nothing anywhere saying so. Unqueryable, so
    // nobody could find it; untracked, so nobody could fix it. Defensible while
    // GHL was a copy; not now that it is the record.
    snapshot.ghlSync = {
      ok: false,
      reason: ledger.ghl.reason ?? "unknown",
      error: ledger.ghl.error ?? null,
      at: now,
      attempts: (snapshot.ghlSync?.attempts ?? 0) + 1,
      // The rows that did NOT make it, kept so the resync can replay exactly
      // what failed.
      //
      // A settlement's rows can be rebuilt from snapshot.captures, but a
      // cancellation's and a deposit refund's cannot -- they are computed from
      // the policy, the tier and the claim at the moment it happened, and
      // nothing stores them. Without this, a failed refund sync would be
      // recorded and still unfixable, which is the exact half-a-feature this
      // work exists to remove.
      ...(rows ? { pendingRows: rows } : {}),
    };
    return false;
  }

  snapshot.ghl = {
    transactionId: ledger.ghl.transactionId,
    paymentIds: ledger.ghl.paymentIds,
    // Records the Transaction could not be joined to. A Transaction has no
    // property name of its own, so an unlinked one reads as a booking with a
    // blank property and nothing else to go on. Kept only when non-empty.
    ...(ledger.ghl.unlinked?.length ? { unlinked: ledger.ghl.unlinked } : {}),
  };
  // `attempts` survives a success. A booking that needed three goes still says
  // so afterwards -- a sync that only works sometimes is worth seeing, and a
  // clean success erasing its own history hides exactly that.
  snapshot.ghlSync = {
    ok: true,
    at: now,
    ...(snapshot.ghlSync?.attempts ? { attempts: snapshot.ghlSync.attempts + 1 } : {}),
  };
  // pendingRows is deliberately NOT carried over: they are written now, and a
  // stale copy would be replayed by the next resync.
  return true;
}

/**
 * POST /admin/resync-ghl  { bookingId }   header: X-Admin-Secret
 *
 * Finishes a GHL write that did not complete. Without this, a recorded failure
 * was visible and still unfixable: the retry only happened if some later ledger
 * event happened to touch the same booking, which for a settled, uneventful
 * booking is never.
 *
 * Safe to call repeatedly, and that is the whole point -- it is only safe
 * because of the three things added alongside it on 2026-12-01: Payments are
 * deduped by payment_reference, the Transaction id is persisted the moment it
 * exists, and the D1 insert was already `INSERT OR IGNORE` against a unique
 * index. Calling this before those landed would have doubled the money rows.
 */
export async function handleResyncGhl(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Expected JSON body" }, 400); }

  // No credential at all is refused BEFORE anything is looked up.
  //
  // Found by probing the live route on 2026-12-01: without this, an anonymous
  // caller got 400 for a missing id, 404 for an id that does not exist and 401
  // only once a real one was supplied -- which confirms whether a given booking
  // id is real to someone holding no secret. Booking ids are random enough that
  // enumeration is impractical, but confirming an id you already have should
  // not be free.
  //
  // The per-tenant check still has to come after the tenant loads, because the
  // tenant is reached through the snapshot. This closes the anonymous case,
  // which is the one that costs nothing to try.
  if (!request.headers?.get?.("X-Admin-Secret")) return json({ error: "Unauthorized" }, 401);

  const bookingId = String(body.bookingId ?? "").trim();
  if (!bookingId || bookingId.includes("{{")) return json({ error: "bookingId is required" }, 400);

  const snapshot = await env.BOOKINGS.get(bookingId, { type: "json" });
  if (!snapshot) return json({ error: `Unknown bookingId: ${bookingId}` }, 404);

  const tenant = await env.TENANTS.get(snapshot.locationId, { type: "json" });
  if (!tenant) return json({ error: `Unknown locationId: ${snapshot.locationId}` }, 404);

  // Checked after the tenant loads so a per-tenant adminSecret works here as it
  // does everywhere else -- global-only would lock out every account that has
  // one of its own.
  if (!(await adminAuthorized(request, env, tenant))) return json({ error: "Unauthorized" }, 401);

  // Nothing to finish. Reported rather than treated as an error: asking to
  // resync a booking that was never settled is a reasonable thing to do and a
  // 200 saying why is more use than a 4xx.
  // Rows kept from a failed write are reason enough on their own. Checked
  // BEFORE `settled`, because a cancellation or a deposit refund can leave rows
  // pending on a booking that never settled -- and refusing those would mean
  // the refund paths could record a failure and never fix it.
  const pendingRows = snapshot.ghlSync?.pendingRows ?? null;
  if (!pendingRows?.length) {
    if (!snapshot.settled) return json({ ok: true, skipped: "not_settled", bookingId }, 200);
    if (!snapshot.captures) return json({ ok: true, skipped: "nothing_to_resync", bookingId }, 200);
  }
  if (snapshot.ghlSync?.ok) {
    return json({ ok: true, skipped: "already_synced", bookingId, ghlSync: snapshot.ghlSync }, 200);
  }

  const now = new Date().toISOString();
  const before = snapshot.ghlSync ?? null;

  let ledger;
  try {
    // Replay exactly what failed when we kept it. Falls back to rebuilding the
    // settlement rows from captures, which is right for a booking whose
    // settlement sync failed before pendingRows existed.
    ledger = pendingRows?.length
      ? await writeAndSyncRows(env, tenant, snapshot, pendingRows)
      : await writeLedgerEntries(env, tenant, snapshot, snapshot.captures);
  } catch (err) {
    console.error(`Resync threw for ${bookingId}:`, err.message);
    snapshot.ghlSync = {
      ok: false, reason: "resync_threw", error: err.message, at: now,
      attempts: (snapshot.ghlSync?.attempts ?? 0) + 1,
    };
    await env.BOOKINGS.put(bookingId, JSON.stringify(snapshot));
    return json({ ok: false, bookingId, ghlSync: snapshot.ghlSync }, 502);
  }

  const ok = recordGhlSync(snapshot, ledger, now);
  await env.BOOKINGS.put(bookingId, JSON.stringify(snapshot));

  return json({
    ok,
    bookingId,
    was: before,
    ghlSync: snapshot.ghlSync,
    // The D1 half is reported too. It is idempotent, so a resync re-runs it
    // harmlessly -- but if it is ALSO failing, that is a different problem and
    // the caller should not have to infer it from a GHL-shaped answer.
    d1: { ok: ledger.d1.ok, ...(ledger.d1.ok ? {} : { reason: ledger.d1.reason }) },
    ...(snapshot.ghl?.unlinked?.length ? { unlinked: snapshot.ghl.unlinked } : {}),
  }, ok ? 200 : 502);
}
