// Lengthening a SETTLED stay has to credit somebody.
// Run: node test-reschedule-extension-ledger.mjs
//
// The reschedule ledger block assembled rows for a shortening only -- an admin
// fee, a rent refund reversal. A LENGTHENED settled stay fell through both and
// wrote nothing, while the guest was billed for the extra nights.
//
// Probed 2026-12-14 on a 5 -> 7 night settled stay: rent 675 -> 945, the guest
// asked for 286.20, payout left at basis 675 / owner 573.75, and ZERO ledger
// rows. The owner's 229.50 share of the 270 existed nowhere.
//
// src/reports.js had carried statement labels for reschedule_charge_owner and
// reschedule_charge_manager in both languages the whole time, in English
// "Additional rent from date change". The reader was built; the writer never
// was.
import assert from "node:assert";

global.Response = class { constructor(b, i = {}) { this.body = b; this.status = i.status || 200; } async json() { return JSON.parse(this.body); } };
global.btoa = (s) => Buffer.from(s).toString("base64");

const LOC = "ZghxU8I60bEm39JUbtCm";
const BOOKING = "EXTEND-TEST";

const store = new Map();
const kv = {
  async get(k, o) { const v = store.get(k); return v == null ? null : (o?.type === "json" ? JSON.parse(v) : v); },
  async put(k, v) { store.set(k, v); },
};
const hdr = (s) => ({ get: (n) => (n === "X-Admin-Secret" ? s : null) });

let ledgerRows = [];
const LEDGER_DB = {
  prepare: () => ({
    bind: (...args) => ({
      recipient: args[4], category: args[6], entry_type: args[7],
      amountMinor: args[8], description: args[10], source: args[11], reference: args[12],
    }),
  }),
  batch: async (stmts) => { ledgerRows.push(...stmts); return stmts; },
};

const baseTenant = {
  brandName: "Casa Bonita", currency: "USD", ownerPct: 0.85, processingFeePct: 0.06,
  cleaningFeeRecipient: "manager", bookingWorkerEnabled: true, deposit: { rule: "none" },
  paypalApi: "https://p", paypalClientId: "C", paypalSecret: "S",
  adminSecret: "admin123", ghlPit: "pit", tzOffsetHours: -4, checkInHour: 15,
  ghlRescheduleUrl: "https://ghl.test/rescheduled",
  cancellationPolicy: { tiers: [{ underHours: 120, nights: 1, remainderPct: 0.5 }], checkedInChargePct: 1 },
};

const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const ok = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  if (u === baseTenant.ghlRescheduleUrl) return ok({});
  if (u.includes("oauth2/token")) return ok({ access_token: "T" });
  if (u.includes("backend.leadconnectorhq.com/calendars/bookings/details/")) {
    return ok({ serviceBooking: { contactId: "c1", appointmentTitle: "stay", deleted: false, services: [] } });
  }
  return ok({ ok: true, records: [], record: { id: "r" }, associations: [] });
};

const worker = (await import("./src/index.js")).default;
const env = { WORKER_URL: "https://w.dev", TENANTS: kv, BOOKINGS: kv, ADMIN_SECRET: "admin123", LEDGER_DB };

// Five nights at 135, paid. `basis` is seeded separately so a case can start
// from a figure that does NOT equal the rent -- see case 3.
const move = async ({ toNights, basis = 675 }) => {
  ledgerRows = [];
  await kv.put(LOC, JSON.stringify(baseTenant));
  const startsIn = 60;
  const checkIn = dayOffset(startsIn);
  await kv.put(BOOKING, JSON.stringify({
    bookingId: BOOKING, locationId: LOC, ghlContactId: "c1", propertyCode: "Test Villa 2",
    createdAt: new Date(Date.now() - 30 * 86400000).toISOString(),
    guest: { name: "Extend Test", email: "g@example.com" },
    stay: { checkIn, checkOut: dayOffset(startsIn + 5), nights: 5, nightlyRate: 135 },
    charges: { rentTotal: 675, cleaningFee: 65, processingFee: 44.4, feePct: 0.06, grandTotal: 784.4 },
    securityDeposit: { total: 0, blocks: [], status: "none" },
    payout: {
      basis, ownerPct: 0.85,
      owner: Math.round(basis * 0.85 * 100) / 100,
      manager: Math.round((basis - Math.round(basis * 0.85 * 100) / 100) * 100) / 100,
      cleaningFeeTo: "manager", status: "paid",
    },
    gateway: "ghl_invoice", settled: true,
    captures: { RENT: { gross: 784.4, source: "ghl_invoice" } },
    ghl: { transactionId: "tx-1", paymentIds: [] },
  }));
  const res = await worker.fetch({
    method: "POST", url: "https://w.dev/reschedule",
    json: async () => ({ bookingId: BOOKING, newCheckIn: checkIn, newCheckOut: dayOffset(startsIn + toNights), reason: "test" }),
    headers: hdr("admin123"),
  }, env);
  return { status: res.status, body: await res.json(), after: await kv.get(BOOKING, { type: "json" }) };
};

const rowsOfType = (t) => ledgerRows.filter((r) => r.entry_type === t);
const minorOf = (t) => rowsOfType(t).reduce((s, r) => s + r.amountMinor, 0);

// ---- 1. the extra nights are credited, split by ownerPct -----------------
{
  const { status, after } = await move({ toNights: 7 });
  assert.strictEqual(status, 200);
  assert.strictEqual(after.charges.rentTotal, 945, "five nights at 135 becomes seven");

  assert.strictEqual(minorOf("reschedule_charge_owner"), 22950,
    "the owner takes 85% of the 270 of rent the guest did not previously owe");
  assert.strictEqual(minorOf("reschedule_charge_manager"), 4050,
    "and the manager the remaining 15%");
  assert.strictEqual(
    minorOf("reschedule_charge_owner") + minorOf("reschedule_charge_manager"), 27000,
    "together they are the whole rent increase -- no part of it goes uncredited");
  console.log("1) The nights added by a lengthening are credited, split by ownerPct");
}

// ---- 2. the row says the money has not arrived --------------------------
// A statement that reads this as cash received would overstate what is owed to
// the owner today, which is the same failure MANUAL_SUFFIX exists to prevent on
// the refund side.
{
  await move({ toNights: 7 });
  const row = rowsOfType("reschedule_charge_owner")[0];
  assert.match(row.description, /to be collected|not yet paid/,
    `the row must say the charge is still outstanding, got: ${row.description}`);
  assert.strictEqual(row.category, "income");
  assert.strictEqual(row.source, "reschedule");
  console.log("2) The row says the additional charge has not been collected yet");
}

// ---- 3. the snapshot moves by the DELTA, never by a recompute -----------
// The ledger already holds rows written on the old basis, so the snapshot may
// only move by the amount the new rows move. Recomputing from charges would
// absorb earlier drift into a figure the ledger never agreed to -- the unpaid
// path recomputes precisely because nothing has posted there yet.
{
  const { after } = await move({ toNights: 7, basis: 600 });
  assert.strictEqual(after.payout.basis, 870,
    `basis must move by the 270 posted (600 -> 870), not be recomputed to the rent (945). Got ${after.payout.basis}`);
  assert.strictEqual(
    Math.round((after.payout.owner + after.payout.manager) * 100) / 100, after.payout.basis,
    "and the split still adds up to it");

  const posted = (minorOf("reschedule_charge_owner") + minorOf("reschedule_charge_manager")) / 100;
  assert.strictEqual(round2(after.payout.basis - 600), posted,
    "the snapshot and the ledger must move by the same amount, or the two disagree");
  console.log("3) The snapshot moves by exactly what was posted, not by a recompute");
}

// ---- 4. a shortening writes no charge rows ------------------------------
// Guards the direction. These rows must never appear on a change that drops
// nights, where the refund reversal is the correct instrument.
{
  await move({ toNights: 2 });
  assert.strictEqual(rowsOfType("reschedule_charge_owner").length, 0,
    "a shortened stay must not credit anyone for added nights");
  assert.strictEqual(rowsOfType("reschedule_charge_manager").length, 0);
  assert.ok(rowsOfType("reschedule_refund_owner").length > 0,
    "and it must still write the reversal it always did");
  console.log("4) A shortening writes no charge rows, and still writes its reversal");
}

function round2(n) { return Math.round(n * 100) / 100; }

console.log("\nall assertions passed");
