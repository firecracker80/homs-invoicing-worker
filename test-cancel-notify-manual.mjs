// The cancellation notification has to say what somebody has to do about it.
// Run: node test-cancel-notify-manual.mjs
//
// GHL shipped native guest cancellation on 2026-09-28. The booking is released
// immediately and, by GHL's own design, "refund amounts stay a manual
// decision". So a cancellation is not finished when it fires -- it is finished
// when a person has moved the money.
//
// Yari went to build the workflow that tells the manager and found there was
// nothing to tell them with: manualRefunds lived only on the HTTP response, and
// this notify is a separate outbound POST that nothing reads the response of.
// The workflow could announce that a booking was cancelled and could not
// mention the 132.50 owed to the guest, which is the only actionable part.
import assert from "node:assert";

global.Response = class { constructor(b, i = {}) { this.body = b; this.status = i.status || 200; } async json() { return JSON.parse(this.body); } };

const LOC = "ZghxU8I60bEm39JUbtCm";
const BOOKING = "1Iq3gDIB2V3MTZnP6zco";
const HOOK = "https://services.leadconnectorhq.com/hooks/cancel";

const store = new Map();
const kv = {
  async get(k, o) { const v = store.get(k); return v == null ? null : (o?.type === "json" ? JSON.parse(v) : v); },
  async put(k, v) { store.set(k, v); },
};
const hdr = (s) => ({ get: (n) => (n === "X-Admin-Secret" ? s : null) });

const tenant = {
  brandName: "Casa Bonita", currency: "USD", ownerPct: 0.85, adminSecret: "admin123",
  cancellationPolicy: { tiers: [{ underHours: 120, nights: 1, remainderPct: 0.5 }], checkedInChargePct: 1 },
  ghlCancellationUrl: HOOK, ghlPit: "pit", tzOffsetHours: -4, checkInHour: 15,
};

// Paid by GHL invoice: settled, no captureId, so refunds are manual by design.
const paidSnapshot = (over = {}) => ({
  bookingId: BOOKING, locationId: LOC, ghlContactId: "c1", propertyCode: "Test Villa 2",
  createdAt: "2026-09-28T14:46:20.973Z",
  guest: { name: "Native Cancel Test", email: "guest@example.com" },
  stay: { checkIn: "2026-09-30", checkOut: "2026-10-02", nights: 2, nightlyRate: 135 },
  charges: { rentTotal: 270, cleaningFee: 65, processingFee: 20.1, feePct: 0.06, grandTotal: 355.1 },
  securityDeposit: { total: 0, blocks: [], status: "none" },
  payout: { basis: 270, ownerPct: 0.85, owner: 229.5, manager: 40.5, cleaningFeeTo: "manager", status: "paid" },
  gateway: "ghl_invoice", settled: true,
  captures: { RENT: { gross: 355.1, source: "ghl_invoice", invoiceNumber: "000014" } },
  ghl: { transactionId: "tx-1", paymentIds: [] },
  ...over,
});

let notified = [];
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const ok = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  if (u.includes("/hooks/")) { notified.push(JSON.parse(opts.body || "{}")); return ok({}); }
  if (u.includes("stripe.com") || u.includes("/refund")) return ok({ id: "REF-1" });
  return ok({ records: [], record: { id: "r" }, associations: [] });
};

const { handleCancel } = await import("./src/cancellation.js");
const env = { TENANTS: kv, BOOKINGS: kv, ADMIN_SECRET: "admin123" };
await kv.put(LOC, JSON.stringify(tenant));

// The clock this file was written against. Its comment below says "cancellations
// now (2026-09-29)", and its check-in is 2026-09-30 -- so every case meant "the
// day before check-in". Nothing pinned that, so the tests quietly became
// "two months after check-out" as the calendar moved, and the 2026-12-03
// cleaning-fee change is what exposed it: a checked-in cancellation with no
// deposit refunds nothing, so manualRefundRequired flipped to "no" and the
// assertions failed for a reason that had nothing to do with notifications.
//
// Pinned with asOf, which handleCancel already supports for exactly this --
// pricing a cancellation at the moment it actually happened. The file now tests
// what it was written to test, on any day it is run.
const PINNED_NOW = "2026-09-29T18:00:00.000Z";

const cancel = async (snapshot = paidSnapshot(), body = {}) => {
  notified = [];
  await kv.put(BOOKING, JSON.stringify(snapshot));
  const res = await handleCancel({
    method: "POST", url: "https://w.dev/cancel",
    json: async () => ({ bookingId: BOOKING, locationId: LOC, reason: "guest cancelled",
      asOf: PINNED_NOW, ...body }),
    headers: hdr("admin123"),
  }, env);
  return { status: res.status, body: await res.json(), sent: notified[0] };
};

// ---- 1. the notification names the amount owed ------------------------
{
  const out = await cancel();
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  assert.ok(out.sent, "a notification went out");

  assert.strictEqual(out.sent.manualRefundRequired, "yes",
    "a workflow branches on this -- and on a string, not a number that might read 0.00");
  assert.strictEqual(out.sent.manualRefundTotal, out.body.calculation.totalRefund.toFixed(2),
    "the amount owed matches what the calculation decided, to the cent");
  assert.match(out.sent.manualRefundDetail, /^Rent \d+\.\d{2}$/,
    "and says what it is for, in words a person reads rather than an entry_type");
  console.log("1) The notification carries the amount the manager has to refund by hand");
}

// ---- 2. a task and a fault are not the same thing --------------------
// manualRefundRequired means go and pay someone. refundFailed means the gateway
// refused and something is wrong. A manager reading one as the other either
// pays twice or not at all.
{
  const out = await cancel();
  assert.strictEqual(out.sent.refundFailed, "no",
    "nothing failed -- no refund was attempted, so there was nothing to fail");
  assert.strictEqual(out.sent.manualRefundRequired, "yes");
  console.log("2) An unattempted refund reports as a task, never as a failure");
}

// ---- 3. nothing owed says so plainly --------------------------------
// The notification still fires when no money is owed, and must not leave a
// manager wondering whether a number is missing or genuinely zero.
//
// Getting to zero takes both halves: the guest already checked in, so the rent
// is retained in full, AND there is no cleaning fee. A checked-in cancellation
// on a booking that HAS one still refunds the cleaning -- retaining the rent
// does not mean keeping money for a clean nobody performed. That surprised this
// test before it surprised anyone in production.
{
  const checkedIn = paidSnapshot({
    stay: { checkIn: "2026-09-27", checkOut: "2026-09-29", nights: 2, nightlyRate: 135 },
    charges: { rentTotal: 270, cleaningFee: 0, processingFee: 16.2, feePct: 0.06, grandTotal: 286.2 },
  });
  const out = await cancel(checkedIn);
  assert.strictEqual(out.sent.manualRefundRequired, "no");
  assert.strictEqual(out.sent.manualRefundTotal, "0.00", "zero, written as money, not absent");
  assert.strictEqual(out.sent.manualRefundDetail, "", "and nothing to describe");
  console.log("3) A cancellation that owes nothing says no and 0.00, rather than omitting the field");
}

// ---- 4. the guest is named ------------------------------------------
// The payload carried an email and no name. "Refund guest@example.com" is a
// worse instruction than it looks when a manager is working a list.
{
  const out = await cancel();
  assert.strictEqual(out.sent.guestName, "Native Cancel Test");
  assert.strictEqual(out.sent.email, "guest@example.com", "the email is still there too");
  assert.strictEqual(out.sent.propertyName, "Test Villa 2");
  console.log("4) The notification names the guest, not only their email address");
}

// ---- 5. the existing fields are untouched ---------------------------
// A workflow may already be built against these. Adding to the payload must not
// rename or drop anything in it.
{
  const out = await cancel();
  for (const k of ["event", "bookingId", "contactId", "email", "paid", "tier",
                   "chargePct", "chargeTotal", "refundTotal", "depositRefund",
                   "checkIn", "propertyName"]) {
    assert.ok(k in out.sent, `${k} is still on the payload`);
  }
  assert.strictEqual(out.sent.event, "booking_cancelled");
  assert.strictEqual(out.sent.paid, true);
  console.log("5) Every field a workflow could already be reading is still present");
}

// ---- 6. an unpaid cancellation is not a refund task -----------------
// Nothing was ever captured, so nobody owes anybody anything.
{
  const unpaid = paidSnapshot({ settled: false, captures: undefined, ghl: undefined });
  const out = await cancel(unpaid);
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  assert.strictEqual(out.sent.paid, false);
  assert.ok(!out.sent.manualRefundRequired || out.sent.manualRefundRequired === "no",
    "an unpaid booking never generates a refund to chase");
  console.log("6) Cancelling an unpaid booking raises no manual refund");
}

// ---- 7. a booking that still holds a capture is a manual refund too -------
// This used to assert the opposite half of test 2: a refund the GATEWAY
// REFUSED reports as a fault (refundFailed "yes") rather than as a task.
//
// That distinction died with the gateway on 2026-10-16. The Worker issues no
// refunds, so nothing can refuse one, and refundFailed can no longer be "yes".
// What matters now is that a booking carrying a leftover capture id from the
// retired checkout is treated like every other: the money owed is worked out
// and handed to a person, not quietly skipped because a capture is present.
{
  const withCapture = paidSnapshot({
    gateway: "paypal",
    captures: { RENT: { gross: 355.1, captureId: "3AB12345CD678901E", source: "paypal" } },
  });
  const out = await cancel(withCapture);

  assert.strictEqual(out.sent.refundFailed, "no",
    "nothing is attempted, so nothing can be refused");
  assert.strictEqual(out.sent.manualRefundRequired, "yes",
    "a capture id on an old booking must not make the refund invisible -- somebody still owes it");
  assert.notStrictEqual(out.sent.manualRefundTotal, "0.00",
    "and the amount owed is stated, not zero");
  console.log("7) A legacy capture does not exempt a booking from the manual refund it is owed");
}

// ---- 8..10 one payload shape, whichever route sent it ---------------
// Three routes -- unpaid, paid, bundled -- carried three different field sets.
// The unpaid one was thinnest by a long way: nine fields and no tier at all.
// So a workflow branching on tier "unpaid_void" fired on a bundled
// cancellation and silently did nothing on a single-listing one, which is
// nearly every booking. Yari is building the manager notification for unpaid
// cancellations now (2026-09-29), and that is the route it would have hit.
{
  const unpaid = paidSnapshot({ settled: false, captures: undefined, ghl: undefined });
  const out = await cancel(unpaid);

  assert.strictEqual(out.sent.tier, "unpaid_void",
    "the route that sent no tier at all now names one, which is the only thing to branch on");
  assert.strictEqual(out.sent.guestName, "Native Cancel Test", "and names the guest, for an email that reads like one");
  assert.strictEqual(out.sent.checkOut, "2026-10-02", "and the dates the property is free again");
  assert.strictEqual(out.sent.chargePct, "0");
  assert.strictEqual(out.sent.manualRefundRequired, "no", "present and answered, rather than absent");
  assert.strictEqual(out.sent.refundFailed, "no");
  console.log("8) An unpaid cancellation carries everything a manager notification needs");
}

{
  // The drift guard. Every route builds through cancellationNotifyPayload, so
  // a field added to one is added to all three -- which is the thing that
  // cannot be left to discipline, because nothing fails when it drifts. A GHL
  // field mapped on one route just silently writes nothing on the other.
  const paid = await cancel();
  const unpaid = await cancel(paidSnapshot({ settled: false, captures: undefined, ghl: undefined }));

  assert.deepStrictEqual(
    Object.keys(paid.sent).sort(), Object.keys(unpaid.sent).sort(),
    "a paid and an unpaid cancellation present exactly the same fields"
  );
  console.log("9) A paid and an unpaid cancellation send identical field sets");
}

{
  // paid stays a boolean because workflows already read it. wasPaid is the
  // same fact as a string, because GHL If/Else works on strings and every
  // other field on this payload is one for that reason.
  const paid = await cancel();
  assert.strictEqual(paid.sent.paid, true, "unchanged, so nothing already built on it breaks");
  assert.strictEqual(paid.sent.wasPaid, "yes");

  const unpaid = await cancel(paidSnapshot({ settled: false, captures: undefined, ghl: undefined }));
  assert.strictEqual(unpaid.sent.paid, false);
  assert.strictEqual(unpaid.sent.wasPaid, "no",
    "so a condition can branch on a string instead of on a boolean that reads as text");
  console.log("10) paid is still a boolean, and wasPaid is the same fact a condition can use");
}

console.log("\nPASS — the cancellation notification tells the manager what to pay, to whom, and whether anything went wrong.");
