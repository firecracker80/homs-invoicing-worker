// An UNPAID reschedule must move the calendar dates BEFORE repricing the
// invoice. Run: node test-reschedule-unpaid-order.mjs
//
// GHL regenerates a calendar-sourced invoice from the booking's own products
// on any date change -- the listing and the deposit, nothing else. So whichever
// of the two runs last wins. Reprice first and GHL's regeneration lands on top,
// silently stripping the cleaning fee, every add-on and the processing fee back
// off the guest's invoice.
//
// ghl-invoice.js has documented that failure since 2026-11-02, and the
// 2026-11-03 fix reordered the SETTLED path -- but not this one.
//
// It stayed hidden for five weeks because the two halves masked each other: on
// a PAID booking the calendar PUT is rejected ("Updated Amount cannot be less
// than amount paid"), GHL never regenerates, and the reprice survives. Unpaid
// is the only path where the move succeeds, and therefore the only one where
// the ordering can bite.
//
// Measured on DEMO-HOMS 2026-12-12: booking npBVpowNIPWJeUass9XW, Villa Azul
// 8-11 Mar -> 1-5 Mar. The Worker computed a correct grandTotal of 1499.90 and
// the invoice ended up at 1050.00 -- rent and deposit only. Short 449.90: the
// 300.00 pet fee, the 65.00 cleaning fee and the 84.90 processing fee.
//
// test-reschedule-unpaid-enrich.mjs could not catch this. It asserts on the
// invoice PUT body, which is correct in BOTH orderings -- the damage is done
// afterwards, by GHL, and is invisible from inside the PUT. Only the order of
// the two calls distinguishes them.
import assert from "node:assert/strict";

const round2 = (n) => Math.round(n * 100) / 100;

global.Response = class {
  constructor(b, i = {}) { this.body = b; this.status = i.status || 200; }
  async json() { return JSON.parse(this.body); }
};

const store = new Map();
const kv = {
  async get(k, o) { const v = store.get(k); return v == null ? null : (o?.type === "json" ? JSON.parse(v) : v); },
  async put(k, v) { store.set(k, v); },
};
const hdr = (s) => ({ get: (n) => (n === "X-Admin-Secret" ? s : null) });

// Every call that matters, in the order it happened.
let calls = [];
let invoicePuts = [];

global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = opts.method || "GET";

  if (u.includes("/invoices/INV-1")) {
    if (method === "PUT") {
      calls.push("invoice:PUT");
      invoicePuts.push(JSON.parse(opts.body));
      return { ok: true, text: async () => JSON.stringify({ _id: "INV-1", status: "sent", amountDue: 900, total: 900 }) };
    }
    calls.push("invoice:GET");
    // GHL regenerates a calendar-sourced invoice from the booking's own
    // products the moment the dates move: the listing, nothing else. Modelling
    // that is the whole point -- a read taken before the move still sees the
    // full invoice, which is exactly why the broken order looked healthy.
    const regenerated = calls.includes("calendar:PUT");
    return { ok: true, text: async () => JSON.stringify({
      _id: "INV-1", invoiceNumber: "000050", status: "sent", currency: "USD", amountDue: 1314.4,
      invoiceItems: regenerated
        ? [{ name: "Villa Azul", amount: 175, qty: 3, currency: "USD" }]
        : [
            { name: "Villa Azul", amount: 175, qty: 3, currency: "USD" },
            { name: "Pet Fee", amount: 300, qty: 1, currency: "USD" },
            { name: "Cleaning Fee", amount: 65, qty: 1, currency: "USD" },
            { name: "Processing fee", amount: 74.4, qty: 1, currency: "USD" },
          ],
    }) };
  }

  if (u.includes("backend.leadconnectorhq.com/calendars/bookings/details/")) {
    return { ok: true, text: async () => JSON.stringify({ serviceBooking: {
      contactId: "c1", appointmentTitle: "stay", deleted: false,
      services: [{ id: "svc1", position: 0, name: "Villa Azul", price: 525, unitPrice: 175, startDate: "o", endDate: "o" }],
    } }) };
  }
  if (u.includes("backend.leadconnectorhq.com/calendars/bookings/manage/")) {
    calls.push("calendar:PUT");
    return { ok: true, text: async () => JSON.stringify({ ok: true }) };
  }

  if (u.includes("/hooks/")) return { ok: true, text: async () => "{}" };
  if (u.includes("leadconnector")) return { ok: true, json: async () => ({ ok: true }), text: async () => "{}" };
  throw new Error("unmocked: " + u);
};

const worker = (await import("./src/index.js")).default;
const env = { WORKER_URL: "https://w.dev", TENANTS: kv, BOOKINGS: kv, ADMIN_SECRET: "admin123" };

await kv.put("L1", JSON.stringify({
  brandName: "Casa Bonita", currency: "USD", ownerPct: 0.85, processingFeePct: 0.06,
  invoiceStrategy: "enrich", gateway: "ghl_invoice",
  ghlPit: "pit", adminSecret: "admin123", tzOffsetHours: -4, checkInHour: 15,
  ghlRescheduleUrl: "https://services.leadconnectorhq.com/hooks/L1/webhook-trigger/abc",
}));

await kv.put("BK-UNPAID", JSON.stringify({
  bookingId: "BK-UNPAID", ghlBookingId: "BK-UNPAID", locationId: "L1", settled: false,
  ghlInvoice: { invoiceId: "INV-1", status: "sent" },
  ghlContactId: "c1", guest: { name: "E2E Control", email: "control@example.invalid" },
  stay: { checkIn: "2030-03-08", checkOut: "2030-03-11", nights: 3, nightlyRate: 175 },
  charges: {
    rentTotal: 525, cleaningFee: 65, processingFee: 74.4, feePct: 0.06, grandTotal: 1314.4,
    // BOTH, because repriceFromInvoice writes both at booking time and
    // earnedAddOns reads `addOns`, not `addOnDetail`. Seeding only the detail
    // left the add-on invisible to every sum in the Worker, so this harness
    // disagreed with the live control booking it is modelling.
    addOns: 300,
    addOnDetail: [{ name: "Pet Fee", amount: 300 }],
  },
  securityDeposit: { total: 350 },
  // basis = rent + earned add-ons, as repriceFromInvoice leaves it: 525 + 300.
  payout: { basis: 825, ownerPct: 0.85, owner: 701.25, manager: 123.75 },
}));

const res = await worker.fetch({
  method: "POST", url: "https://w.dev/reschedule",
  json: async () => ({
    bookingId: "BK-UNPAID", locationId: "L1",
    newCheckIn: "2030-03-01", newCheckOut: "2030-03-05",
  }),
  headers: hdr("admin123"),
}, env);

const body = JSON.parse(res.body);
assert.equal(res.status, 200, JSON.stringify(body));
assert.equal(body.settlement.type, "unpaid_invoice_repriced");

console.log("1) the calendar move happens before the invoice is read");
{
  const calendarAt = calls.indexOf("calendar:PUT");
  const readAt = calls.indexOf("invoice:GET");
  assert.notEqual(calendarAt, -1, "the calendar was never moved");
  assert.notEqual(readAt, -1, "the invoice was never read");
  assert.ok(calendarAt < readAt,
    `the invoice must be read AFTER GHL has regenerated it, or the rebuild restores lines onto a copy that is about to be replaced. Order was: ${calls.join(" -> ")}`);
}

console.log("2) the calendar move happens before the invoice is written");
{
  const calendarAt = calls.indexOf("calendar:PUT");
  const writeAt = calls.indexOf("invoice:PUT");
  assert.notEqual(writeAt, -1, "the invoice was never repriced");
  assert.ok(calendarAt < writeAt,
    `repricing before the date move lets GHL's regeneration overwrite the rebuilt invoice. Order was: ${calls.join(" -> ")}`);
}

console.log("3) the lines GHL stripped on the move are put back");
{
  // Guards the rebuild itself, so a future change cannot satisfy the ordering
  // assertions above while dropping the ensure-present logic that restores
  // what the regeneration removed. The mocked GET returns a listing-only
  // invoice once the calendar has moved, so these lines can only be here
  // because the Worker put them back.
  const items = invoicePuts.at(-1).invoiceItems;
  const named = (n) => items.find((i) => String(i.name).toLowerCase() === n);

  assert.ok(named("cleaning fee"), `cleaning fee not restored. Lines: ${items.map((i) => i.name).join(", ")}`);
  assert.equal(named("cleaning fee").amount, 65);

  assert.ok(named("pet fee"), `the add-on was not restored. Lines: ${items.map((i) => i.name).join(", ")}`);
  assert.equal(named("pet fee").amount, 300);

  const stay = items.find((i) => i.name === "Villa Azul");
  assert.equal(stay.qty, 4, "4 nights");
  assert.equal(stay.amount, 175, "still billed per night");

  // And nothing is billed twice -- ensure-present, never append.
  assert.equal(items.filter((i) => String(i.name).toLowerCase() === "pet fee").length, 1);
  assert.equal(items.filter((i) => String(i.name).toLowerCase() === "cleaning fee").length, 1);
}

console.log("4) the commission basis follows the stay");
{
  // The defect this guards is invisible from the invoice: the guest's bill was
  // already correct while payout.basis still described the old stay, and
  // src/ledger.js reads that stored figure at settlement instead of
  // recomputing it. Measured on the control booking 2026-12-14 -- rent
  // 525 -> 700, basis stayed 825, owner would have been credited 701.25
  // instead of 850.
  const after = await kv.get("BK-UNPAID", { type: "json" });

  assert.equal(after.charges.rentTotal, 700, "rent should be 4 nights");
  assert.equal(after.payout.basis, 1000,
    `basis must be the new rent plus earned add-ons (700 + 300), not the old stay's ${after.payout.basis}`);
  assert.equal(after.payout.owner, 850, "owner is 85% of the new basis");
  assert.equal(after.payout.manager, 150, "manager takes the remainder");
  assert.equal(round2(after.payout.owner + after.payout.manager), after.payout.basis,
    "the split must still add up to the basis");
}

console.log("\nall assertions passed");
