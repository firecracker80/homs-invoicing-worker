// An owner's expense reaches the owner's statement.
//
// Phase 4 of EXPENSE-ATTRIBUTION-SCOPE.md. Before this, an expense the OWNER
// bore existed only in GHL's Expenses object and showed up on exactly one page:
// the manager's. The owner -- the person actually paying for it -- never saw it,
// because the owner statement is built from the ledger and the ledger had no
// expense entry type at all.
//
// GHL is the trigger surface, as it already is for a paid invoice: a workflow on
// the Expenses object POSTs here when Review Status becomes Approved.
//
// But the webhook carries no record id. Yari, 2026-10-07: "record.id is not
// exposed on the object workflow" -- GHL offers no merge tag for the triggering
// record's own id, so the call cannot say WHICH expense changed.
//
// So it does not try. The POST is a nudge meaning "something about this
// location's expenses changed", and this reconciles the whole location: every
// qualifying expense is posted, and every ledger row whose expense no longer
// qualifies is removed. That turns out to be better than the design it replaces
// rather than a concession to it -- a missed webhook heals on the next one, and
// un-approving an expense actually stops the deduction, which a per-record call
// could never have done because nothing fires for a record that stopped
// qualifying.
import { moneyOf, fetchExpenseRecords } from "./manager-pl.js";
import { planAtLeast, planDenial } from "./plan.js";
import {
  fetchAllObjectRecords, fetchContactName, createObjectRecord, updateObjectRecord,
  fetchAssociations, linkIfPossible,
} from "./ghl.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A merge tag GHL failed to resolve arrives as the literal "{{...}}", or as the
// string "null". Same guard the invoice-paid path uses, for the same reason.
const unresolved = (v) =>
  v == null || /^\s*$|^\s*(null|undefined)\s*$|\{\{/i.test(String(v));

const toMinor = (n) => Math.round(Number(n) * 100);

// What, if anything, belongs on the owner's statement for this record.
//
// Every refusal is named rather than returned as a bare null, because this runs
// from a webhook nobody watches: a reason is the only trace of why an expense
// never reached a statement.
// Which owner an expense belongs to.
//
// There is no owner field on an expense, and the first version of this read a
// `p.owner_name` that does not exist -- so every row carried a null name. On a
// single-owner account nothing showed, which is exactly why it survived review.
// On an account with several owners it would have put one owner's repair on
// another owner's statement.
//
// The expense knows its PROPERTY, and the tenant record knows each property's
// owner, which is the same chain composeBooking already walks for a rent split.
// Resolved the same way deliberately: an expense and a booking on the same
// property must never disagree about whose it is.
// The contact ids this expense could resolve an owner from, best first.
//
// Yari, 2026-10-07: "since the custom values only capture 1 owner name, did the
// merger fix how to capture various owner names? my suggestion would be to tag
// them." It did not, and tags turn out not to be needed: GHL already carries
// this as two LABELLED associations, which beats a tag because it is a typed
// relation to a real contact rather than a string somebody has to keep spelling
// the same way.
//
//   expense_owner    contact <-> expenses, labelled "Owner"
//   property_owner   contact <-> properties, labelled "Owner"
//
// The expense's own link comes first because it is the more specific statement
// and because handleCreateExpense already sets it. The property's is the
// fallback for an expense created anywhere else -- the GHL form, an import, a
// workflow -- which is most of them.
export function ownerContactIdsFor(record, propertyOwners) {
  const ids = [];
  const own = (record?.relations || []).find((r) => r.objectKey === "contact");
  if (own?.recordId) ids.push(own.recordId);
  const propLink = (record?.relations || []).find((r) => r.objectKey === "custom_objects.properties");
  const viaProperty = propLink && propertyOwners.get(propLink.recordId);
  if (viaProperty && !ids.includes(viaProperty)) ids.push(viaProperty);
  return ids;
}

export function ownerNameFor(record, propertyNames, tenant, contactNames = new Map(), propertyOwners = new Map()) {
  // A real contact on the record beats anything configured, because it is what
  // somebody actually linked rather than what was typed into a custom value
  // once at provisioning.
  for (const id of ownerContactIdsFor(record, propertyOwners)) {
    const name = contactNames.get(id);
    if (name) return name;
  }

  const link = (record?.relations || []).find((r) => r.objectKey === "custom_objects.properties");
  const propertyName = link && propertyNames.get(link.recordId);
  const byProperty = propertyName && tenant?.propertyOwnerNames?.[propertyName];
  if (byProperty) return byProperty;

  // The account-wide name is a fallback ONLY on an account that has one owner.
  //
  // Found 2026-12-03 on a test record with no owner relation: this returned
  // tenant.ownerName, so the row went to the ledger named "Carlos Mendoza" -- a
  // REAL owner who had nothing to do with it. On DEMO-HOMS, with one owner, that
  // is invisible and harmless. On an account with several, an expense that
  // nobody linked is charged to whichever name provisioning happened to put in
  // tenant.ownerName, and the owner statement scopes by relation while the row
  // carries a name that disagrees with it.
  //
  // Refusing to name it is the better failure. queryStatement's name clause is
  // `recipientName ? " AND recipient_name = ?6" : ""`, so an unnamed row is
  // excluded from every NAMED statement rather than appearing on all of them --
  // the cost goes unallocated instead of being billed to the wrong person, and
  // queryOwnerNames still returns it in a null bucket with its count, so it is
  // visible as unattributed rather than lost. An unallocated cost is a question
  // somebody asks; a misallocated one is a number they trust.
  return accountOwnerCount(tenant, propertyOwners) > 1 ? null : (tenant?.ownerName || null);
}

/**
 * How many distinct owners this ACCOUNT has, from its configuration rather than
 * from the record in hand. Used only to decide whether the account-wide name is
 * a safe fallback.
 *
 * Both signals are counted and the larger wins, because either can be the only
 * one present: `propertyOwners` is built from live property->contact relations,
 * while `propertyOwnerNames` is the hand-kept map for accounts whose owners are
 * not contacts. Zero or one means the account-wide name cannot name the wrong
 * person. Two or more means it can.
 */
export function accountOwnerCount(tenant, propertyOwners = new Map()) {
  const ids = new Set([...propertyOwners.values()].filter(Boolean));
  const names = new Set(
    Object.values(tenant?.propertyOwnerNames || {})
      .map((n) => String(n ?? "").trim())
      .filter(Boolean));
  return Math.max(ids.size, names.size);
}

export function ownerLedgerRowFor(record, recordId, ownerName = null, baseCurrency = "USD") {
  const p = record?.properties || {};

  const paidBy = String(p.paid_by || "").toLowerCase();
  if (paidBy !== "owner") {
    // The manager's own cost belongs in the manager's P&L, which reads the GHL
    // object directly and needs nothing from the ledger. An unattributed one is
    // already reported on the manager statement; posting it to an owner would
    // be guessing at exactly the thing Paid By exists to stop guessing about.
    return { skip: paidBy === "manager" ? "manager_borne" : "not_attributed" };
  }
  if (String(p.review_status || "").toLowerCase() !== "approved") return { skip: "not_approved" };

  const gross = moneyOf(p.amount);
  if (gross === null) return { skip: "no_amount" };
  if (gross === 0) return { skip: "zero_amount" };

  const paidOn = p.paid_on ? String(p.paid_on).slice(0, 10) : null;
  if (!paidOn) return { skip: "no_paid_on" };

  // Stored in the currency it was incurred in, with no conversion here, PLUS
  // the rate to convert it by. The statement converts at read time, where one
  // wrong rate is corrected by fixing the GHL record and re-reading rather than
  // by rewriting history (Yari, 2026-12-03, choosing this over storing the
  // converted amount).
  //
  // Until 2026-12-03 the comment here claimed the statement already converted
  // "where the rate on the record is still available". It was not available:
  // the statement reads D1, the rate lived only on the GHL expense record, and
  // nothing carried it across. So three DOP rows were summed into a total
  // labelled USD -- 365 against a true 6.20. The rate now travels with the row,
  // which is what makes that sentence true.
  const currency = (p.currency ? String(p.currency) : "USD").toUpperCase();
  const base = String(baseCurrency || "USD").toUpperCase();

  // Same derivation as managerExpenseOf in manager-pl.js, and deliberately the
  // same order: converted_amount first, exchange_rate as the fallback. The two
  // statements must never disagree about what one expense is worth, and they
  // can only be sure of that by computing it the same way from the same fields.
  //
  // null is NOT 1. A foreign row with no rate is left unrated so the statement
  // refuses to fold it into a total; treating it as parity is exactly how
  // 150 DOP became 150 USD.
  let exchangeRate = null;
  if (currency === base) {
    exchangeRate = 1;
  } else {
    const convertedGross = moneyOf(p.converted_amount);
    if (convertedGross !== null && gross) exchangeRate = convertedGross / gross;
    else if (Number.isFinite(Number(p.exchange_rate)) && Number(p.exchange_rate) > 0) {
      exchangeRate = Number(p.exchange_rate);
    }
  }

  return {
    row: {
      bookingId: `expense:${recordId}`,
      reference: recordId,
      entryType: "expense_owner",
      category: "expense",
      recipient: "owner",
      recipientName: ownerName,
      amountMinor: -Math.abs(toMinor(gross)),
      currency,
      exchangeRate,
      description: p.expense_name || p.line_item_description || "Expense",
      paidOn,
    },
  };
}

const UPSERT = `INSERT INTO ledger_entries
    (location_id, booking_id, invoice_number, invoice_id, recipient, recipient_name,
     category, entry_type, amount_minor, currency, description, source, reference, created_at,
     exchange_rate)
  VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'expense_approved', ?10, ?11, ?12)
  ON CONFLICT(booking_id, entry_type, reference) DO UPDATE SET
    amount_minor = excluded.amount_minor,
    currency     = excluded.currency,
    description  = excluded.description,
    recipient_name = excluded.recipient_name,
    created_at   = excluded.created_at,
    exchange_rate = excluded.exchange_rate`;

// ---- the GHL object row ----------------------------------------------------
//
// Why this exists (Yari, 2026-12-01: "the object is the source of truth", and
// 2026-12-03: finish it): the owner statement is to be built from the GHL
// objects, not from D1. Every other money row already lands in
// custom_objects.payments -- ledger.js writes one per entry type on settlement
// -- but an owner-borne EXPENSE only ever reached D1. So an owner statement
// read from the objects showed the owner's income and none of their costs,
// which is worse than showing nothing: it reads as a complete statement.
//
// It also matters for the dashboard's owner isolation, which scopes by the
// payment_owner association (owner-scope-reference.mjs). A row with no
// Payments record has no association, so it is invisible to a correctly
// scoped owner view no matter what the statement code does.
//
// PREREQUISITE, and it is a hard one. The Payments object's SINGLE_OPTIONS
// fields do not yet carry the values this writes (checked live on DEMO-HOMS,
// 2026-12-03):
//
//   payment_type (Entry Type)  has 26 options, none of them expense_owner
//   category (Category)        has income/liability/pass_through/shadow, no expense
//
// GHL STORES an off-list value on a SINGLE_OPTIONS field rather than rejecting
// it (reference_ghl_field_value_validation), so writing these before the
// options exist would appear to work and then silently fail every GHL-side
// filter and dropdown on those fields -- the failure shape that has cost this
// system the most. Both options must be added to the Payments object, and
// carried in the DEMO-HOMS snapshot so client accounts inherit them, BEFORE
// this is deployed.
export const EXPENSE_PAYMENT_PREFIX = "expense:";

// The amount that goes on the object row.
//
// D1 keeps the native amount plus a rate, because a rate can be corrected and
// re-read. The Payments object has nowhere to put a rate -- amount is a bare
// MONETORY field with no currency companion -- so the object row has to carry
// the value already converted into the account's currency, or it misrepresents
// a DOP cost as the same number of dollars.
//
// An unrated foreign expense is therefore SKIPPED, not written at a guessed
// rate and not written at its face value. Reported as `unconverted` so it shows
// up as a gap somebody can fix on the record, which is the same refusal
// manager-pl.js makes for the same reason.
function objectAmountFor(row) {
  if (row.exchangeRate == null) return null;
  return Math.abs(Math.round(row.amountMinor * row.exchangeRate) / 100);
}

/**
 * Make custom_objects.payments agree with the qualifying owner expenses.
 *
 * Same contract as the D1 half: not "apply this change" but "end up correct",
 * because the webhook that triggers it cannot say what changed.
 *
 * `want` is the Map<recordId, row> the D1 pass built, so the two halves can
 * never disagree about which expenses qualify.
 */
export async function syncOwnerExpensePayments(pit, locationId, want, {
  ownerContactIds = new Map(), associations = null,
  // Injected so this is testable without the network. Same shape as the real
  // ghl.js exports, and defaulted to them -- a caller passes nothing.
  deps = { fetchAllObjectRecords, createObjectRecord, updateObjectRecord, fetchAssociations, linkIfPossible },
} = {}) {
  const {
    fetchAllObjectRecords: readAll, createObjectRecord: create,
    updateObjectRecord: update, fetchAssociations: readAssoc, linkIfPossible: link,
  } = deps;
  // Read the records themselves, NOT records/search: that index runs 4-8s
  // behind a confirmed write, so a retry moments later would find nothing and
  // create a second row for the same expense. Statements SUM these, so a
  // duplicate is not untidiness, it is twice the cost deducted from an owner.
  const existing = new Map();
  for (const rec of await readAll(pit, locationId, "custom_objects.payments")) {
    const ref = rec?.properties?.payment_reference;
    if (ref && String(ref).startsWith(EXPENSE_PAYMENT_PREFIX)) existing.set(ref, rec);
  }

  const assoc = associations ?? await readAssoc(pit, locationId).catch(() => null);
  const written = [];
  const unconverted = [];
  const unlinked = [];

  for (const [recordId, row] of want) {
    const reference = `${EXPENSE_PAYMENT_PREFIX}${recordId}`;
    const amount = objectAmountFor(row);
    if (amount === null) {
      unconverted.push({ recordId, currency: row.currency,
        reason: "no converted_amount or exchange_rate on the expense record" });
      continue;
    }

    const properties = {
      payment_reference: reference,
      payment_type: row.entryType,          // expense_owner -- see PREREQUISITE
      recipient: row.recipient,
      recipient_name: row.recipientName || "",
      category: row.category,               // expense -- see PREREQUISITE
      amount: { value: amount, currency: "default" },
      payment_status: "paid",
      // An expense is never payable income, so it never clears for payout.
      cleared_for_payout: "no",
      processed_at: row.paidOn,
      notes: row.description,
    };

    const already = existing.get(reference);
    if (already) {
      // Updated rather than skipped: an approved expense can still have its
      // amount or date corrected, and the object row has to follow or the two
      // statements disagree.
      await update(pit, locationId, "custom_objects.payments", already.id, properties);
      written.push({ recordId, paymentId: already.id, action: "updated" });
      continue;
    }

    const payment = await create(pit, locationId, "custom_objects.payments", properties);
    written.push({ recordId, paymentId: payment.id, action: "created" });

    // Without this link the row exists and no owner can see it: the dashboard
    // scopes by relation, and a correctly scoped owner view shows only what is
    // linked to them.
    const ownerContactId = ownerContactIds.get(recordId);
    if (ownerContactId && assoc) {
      const linked = await link(pit, locationId, assoc,
        "custom_objects.payments", payment.id, "contact", ownerContactId, "payment_owner");
      if (!linked.linked) unlinked.push({ recordId, paymentId: payment.id, reason: linked.reason,
        consequence: "this expense will not appear on the owner's objects-based statement" });
    } else if (!ownerContactId) {
      unlinked.push({ recordId, paymentId: payment.id, reason: "no owner contact resolved",
        consequence: "this expense will not appear on the owner's objects-based statement" });
    }
  }

  // An expense un-approved, re-attributed to the manager, or emptied of its
  // amount. The row is zeroed rather than deleted: a SUM over a 0 is correct,
  // and the Worker has no delete path for object records on purpose -- an
  // automated webhook deleting records in a client's account is a much bigger
  // capability than retracting a figure. The row stays visible, which is a real
  // cost (a 0.00 line an owner can see) and the reason it is worth telling Yari
  // about rather than deciding quietly.
  const retracted = [];
  for (const [ref, rec] of existing) {
    const recordId = ref.slice(EXPENSE_PAYMENT_PREFIX.length);
    if (want.has(recordId)) continue;
    if (Number(rec?.properties?.amount?.value ?? rec?.properties?.amount ?? 0) === 0) continue;
    await update(pit, locationId, "custom_objects.payments", rec.id, {
      amount: { value: 0, currency: "default" },
      notes: `RETRACTED - this expense no longer qualifies. ${rec?.properties?.notes || ""}`.trim(),
    });
    retracted.push({ recordId, paymentId: rec.id });
  }

  return { written: written.length, retracted: retracted.length, unconverted, unlinked, detail: written };
}

// Make the ledger match what the Expenses object currently says, for one
// location. Not "apply this change" -- there is no way to know what changed --
// but "end up correct either way", which is the only thing a nudge can promise.
export async function reconcileOwnerExpenses(env, locationId, records, {
  propertyNames = new Map(), propertyOwners = new Map(), contactNames = new Map(), tenant = null,
  pit = null, associations = null,
} = {}) {
  // The account's own currency is the base every row converts to. Not a
  // request parameter: the rate is stored at write time and has to mean one
  // fixed thing, or the same row converts differently depending on who reads it.
  const baseCurrency = String(tenant?.currency || "USD").toUpperCase();
  const want = new Map();
  const ownerContactIds = new Map();
  const skipped = {};
  for (const rec of records) {
    const id = rec?.id;
    if (!id) continue;
    const { row, skip } = ownerLedgerRowFor(
      rec, id, ownerNameFor(rec, propertyNames, tenant, contactNames, propertyOwners), baseCurrency);
    if (skip) { skipped[skip] = (skipped[skip] || 0) + 1; continue; }
    want.set(id, row);
    const ownerId = ownerContactIdsFor(rec, propertyOwners)[0];
    if (ownerId) ownerContactIds.set(id, ownerId);
  }

  for (const row of want.values()) {
    // created_at carries the expense's own Paid On, not the moment the webhook
    // fired. A receipt entered in October for a repair paid in July belongs in
    // July, or every statement period is decided by when somebody got round to
    // typing it in.
    await env.LEDGER_DB.prepare(UPSERT).bind(
      locationId, row.bookingId, row.recipient, row.recipientName,
      row.category, row.entryType, row.amountMinor, row.currency,
      row.description, row.reference, `${row.paidOn}T00:00:00.000Z`,
      row.exchangeRate
    ).run();
  }

  // Anything this location has posted that no longer qualifies: an expense
  // un-approved, re-attributed to the manager, deleted, or emptied of its
  // amount. Leaving those would keep deducting from an owner for something that
  // has been retracted -- and nothing fires a webhook for a record that stopped
  // qualifying, so this is the only moment it can be noticed.
  const existing = await env.LEDGER_DB.prepare(
    `SELECT reference FROM ledger_entries WHERE location_id = ?1 AND entry_type = 'expense_owner'`
  ).bind(locationId).all();

  const stale = (existing?.results || [])
    .map((r) => r.reference)
    .filter((ref) => ref && !want.has(ref));

  for (const ref of stale) {
    await env.LEDGER_DB.prepare(
      `DELETE FROM ledger_entries WHERE location_id = ?1 AND entry_type = 'expense_owner' AND reference = ?2`
    ).bind(locationId, ref).run();
  }

  // The objects half. Second, deliberately: D1 is what the manager statement
  // and /reports already read, so it must be correct even if GHL is refusing
  // writes. A failure here is reported, not thrown -- the ledger write has
  // already succeeded and throwing would mark the workflow run failed and
  // invite a retry that redoes work which did land.
  let objects = null;
  if (pit) {
    try {
      objects = await syncOwnerExpensePayments(pit, locationId, want, { ownerContactIds, associations });
    } catch (err) {
      objects = { error: err.message };
    }
  }

  return { posted: want.size, removed: stale.length, skipped, baseCurrency, ...(objects ? { objects } : {}) };
}

export async function handleExpenseApproved(request, env) {
  let body = {};
  try { body = await request.json(); } catch { /* a nudge needs no body */ }

  // Three places, because the caller is a GHL workflow and which of them it
  // can use depends on which action it was built with. GHL has two:
  //
  //   Custom webhook  -- premium, charged per execution, can set headers and
  //                      a raw JSON body. Header is the right choice here.
  //   Webhook         -- free, but it posts its own fixed payload and cannot
  //                      add headers, so the URL is the only place left.
  //
  // Reading the query string too is what lets the FREE action drive this.
  // Every expense change in every client account fires one of these, so the
  // difference is a per-execution charge on the most frequent call we have.
  //
  // Header first, then body, then query -- least exposed first. A secret in a
  // query string is visible in logs and in the workflow config, so prefer the
  // Custom webhook where the extra cent is worth it. The secret is a shared
  // snapshot value either way, never a per-client credential.
  let query = null;
  try { query = new URL(request.url).searchParams; } catch { /* non-absolute URL in a test */ }

  const locationId = (request.headers?.get?.("X-Location-Id")
    || body.locationId || query?.get("locationId") || "").trim();
  const secret = (request.headers?.get?.("X-Webhook-Secret")
    || body.secret || query?.get("secret") || "").trim();
  if (unresolved(locationId)) return json({ error: "locationId is required" }, 400);

  const tenant = await env.TENANTS.get(locationId, { type: "json" });
  if (!tenant) return json({ error: `Unknown locationId: ${locationId}` }, 404);
  if (tenant.webhookSecret && secret !== tenant.webhookSecret) return json({ error: "Unauthorized" }, 401);
  // Expense approval is a Report-tier feature (published split). Deny-by-default.
  const gate = await planAtLeast(env, locationId, "report");
  const denial = planDenial(gate, "Expense approval");
  if (denial) return json(denial.body, denial.status);
  if (!env.LEDGER_DB) return json({ error: "Ledger not configured (LEDGER_DB binding missing)" }, 500);

  const pit = tenant.ghlPit || (tenant.ghlPitSecretName && env[tenant.ghlPitSecretName]);
  if (!pit) return json({ error: "No GHL PIT configured for this tenant" }, 500);

  // Read from GHL rather than from the request. The body is a nudge and carries
  // nothing this trusts: a workflow sends whatever merge tags it was configured
  // with, and this writes money.
  let records;
  try {
    records = await fetchExpenseRecords(pit, locationId);
  } catch (err) {
    if (err.status === 404) return json({ ok: true, skipped: "no_expenses_object", locationId });
    return json({ error: err.message }, 502);
  }

  // Property names, so each expense can be traced to its owner. Only worth
  // fetching when something actually needs attributing; an account whose
  // expenses are all the manager's pays nothing for this.
  let propertyNames = new Map();
  let propertyOwners = new Map();
  let contactNames = new Map();

  const ownerBorne = records.filter((r) => String(r?.properties?.paid_by || "").toLowerCase() === "owner");
  if (ownerBorne.length) {
    try {
      const props = await fetchAllObjectRecords(pit, locationId, "custom_objects.properties");
      // The filter is defensive, not load-bearing: a nameless property mapped to
      // its own id would still miss propertyOwnerNames, which is keyed by name,
      // and fall back identically. No test can tell the two apart and none
      // pretends to -- it is here so the map never claims a name it does not
      // have, which would mislead anyone reading it later.
      propertyNames = new Map(props.map((r) => [r.id, r?.properties?.property_name]).filter(([, n]) => n));
      propertyOwners = new Map(props
        .map((r) => [r.id, (r?.relations || []).find((x) => x.objectKey === "contact")?.recordId])
        .filter(([, c]) => c));
    } catch {
      // A name nobody can resolve is better than no statement at all: the rows
      // still post, carrying the account-wide owner, which is correct on every
      // account that has one.
    }

    // Only the contacts actually referenced, which on a real account is a
    // handful however many contacts it holds. Fetched in parallel because each
    // is an independent lookup and a statement should not wait on them in turn.
    const ids = [...new Set(ownerBorne.flatMap((r) => ownerContactIdsFor(r, propertyOwners)))];
    const names = await Promise.all(ids.map((id) => fetchContactName(pit, id)));
    contactNames = new Map(ids.map((id, i) => [id, names[i]]).filter(([, n]) => n));
  }

  const result = await reconcileOwnerExpenses(env, locationId, records,
    { propertyNames, propertyOwners, contactNames, tenant, pit });
  // 200 even when nothing was posted, deliberately. This is a workflow step: a
  // non-2xx marks the run failed in GHL and invites a retry that would do the
  // same work to the same effect.
  return json({ ok: true, locationId, read: records.length, ...result });
}
