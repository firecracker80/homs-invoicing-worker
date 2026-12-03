// Local mock tests for the portfolio intake importer. No network, no GHL.
// Run: node test-portfolio-import.mjs
//
// The .xlsx reader is tested against a real ZIP built here (stored, not
// deflated, so the test needs no compressor) rather than a binary fixture —
// a fixture nobody can read is a fixture nobody maintains.
import assert from "node:assert";

const { readWorkbook, rowsByHeader } = await import("./src/xlsx.js");
const {
  mapPropertiesSheet, accountSettingsFrom, calendarChecklist,
  parsePortfolio, importProperties, CANCELLATION_PRESETS, LISTING_COLUMNS,
  POLICY_NAME_ALIASES, ACCOUNT_COLUMNS,
} = await import("./src/portfolio-import.js");

import { book, EXAMPLE, sheetXml, zip, HEADERS } from "./test-workbook.mjs";

// ---- 1. the reader: real ZIP, sheets resolved through the rels ---------------
{
  const wb = await readWorkbook(book([{ A: "Casa Uno", O: 120 }]));
  assert.deepEqual(wb.sheets.map((s) => s.name), ["Instructions", "Properties"],
    "sheets come back in workbook order, not file order");
  // sheet9/sheet4 deliberately do not match sheet1/sheet2 -- resolved via rels.
  const props = wb.sheets[1];
  const { records } = rowsByHeader(props);
  assert.equal(records.length, 1);
  assert.equal(records[0].values["Listing Name"], "Casa Uno");
  assert.equal(records[0].rowNumber, 2);
  console.log("1) .xlsx read with no dependencies: ZIP directory, rels-resolved sheet paths, header mapping");
}

// ---- 2. the shipped example row is detected, not imported --------------------
{
  const wb = await readWorkbook(book([EXAMPLE, { A: "Casa Dos", B: "Active", C: "Villa", O: 150, N: "USD", W: "Moderate" }]));
  const { rows } = mapPropertiesSheet(wb.sheets[1]);
  assert.ok(rows[0].issues.includes("example_row"), "the template's own row carries placeholder markers");
  assert.equal(rows[0].include, false, "and must never be imported into a client's account");
  assert.equal(rows[1].include, true, "a real row beside it is unaffected");
  console.log("2) The template example row is caught by its placeholders and unticked");
}

// ---- 3. field mapping, including the two type mismatches ---------------------
{
  const wb = await readWorkbook(book([{ A: "Casa Uno", B: "Active", C: "Apartment", D: "Calle 1",
    F: 6, G: "3 bedrooms, 2 king + 1 bunk", H: 2.5, O: 120, Q: 30, R: 25, N: "USD", W: "Moderate", P: "Day" }]));
  const { rows } = mapPropertiesSheet(wb.sheets[1]);
  const p = rows[0].properties;
  assert.equal(p.property_name, "Casa Uno");
  assert.equal(p.status, "active", "the label is stored as the option key");
  assert.equal(p.property_type, "apartment");
  assert.equal(p.max_occupancy, 6);
  assert.equal(p.bedrooms, 3, "the object stores a number; the workbook asks for a description");
  assert.equal(rows[0].carried["bed configuration"], "3 bedrooms, 2 king + 1 bunk", "...and the prose is kept for the reviewer");
  assert.equal(p.bathrooms, 2.5);
  assert.deepEqual(p.base_nightly_rate, { value: 120, currency: "default" });
  assert.deepEqual(p.pet_fee, { value: 25, currency: "default" });
  assert.equal(rows[0].include, true);
  console.log("3) Ten object fields mapped; a bed description becomes a count and the prose is not lost");
}

// ---- 4. listing detail is not a gap; only genuinely unknown columns are -----
{
  const wb = await readWorkbook(book([{ A: "Casa Uno", O: 120, N: "USD", W: "Moderate", S: 200, T: "15:00", Z: "https://drive.google.com/folders/abc" }]));
  const out = mapPropertiesSheet(wb.sheets[1]);
  const unrecognised = Object.keys(out.rows[0].unrecognised);
  // Security Deposit and Check-in Time belong to the rental listing, which no
  // API can create. They are gathered for the checklist, not reported as
  // missing fields -- reporting them would read as a defect in the object.
  assert.ok(!unrecognised.includes("Security Deposit"), "listing detail is expected, not a gap: " + unrecognised);
  assert.ok(!unrecognised.includes("Check-in Time"));
  assert.ok(!unrecognised.includes("Currency"), "account-level columns are handled separately");
  assert.deepEqual(unrecognised, [], "a workbook matching the template has nothing unaccounted for");
  assert.ok(LISTING_COLUMNS.includes("House Rules"));
  console.log("4) Listing-facing columns are checklist detail, not gaps; unrecognised stays empty on the real template");
}

// ---- 5. account settings: first row wins, disagreement is loud ---------------
{
  const wb = await readWorkbook(book([
    EXAMPLE,
    { A: "Casa Uno", O: 100, N: "USD", W: "Moderate" },
    { A: "Casa Dos", O: 110, N: "DOP", W: "Moderate" },
    { A: "Casa Tres", O: 120, N: "DOP", W: "Moderate" },
  ]));
  const sheet = wb.sheets[1];
  const { rows } = mapPropertiesSheet(sheet);
  const { settings, disagreements } = accountSettingsFrom(sheet, rows);

  assert.equal(settings.currency, "USD", "taken from the first real row, not the example row");
  assert.equal(settings.cancellationPolicy, CANCELLATION_PRESETS.moderate, "the label is stored as the sentence the parser reads");
  assert.equal(settings.cancellationPolicyLabel, "Moderate");

  const conflict = disagreements.find((d) => d.field === "currency");
  assert.ok(conflict, "a mixed-currency workbook must not pass silently");
  assert.deepEqual(conflict.rows, [4, 5], "and it names the rows that disagree");
  assert.deepEqual(conflict.alsoSeen, ["DOP"]);
  assert.equal(conflict.used, "USD");
  console.log("5) First row wins; the rows that disagree are named, never quietly reconciled");
}

// ---- 6. an unrecognised policy is held for review, never provisioned ---------
{
  const wb = await readWorkbook(book([{ A: "Casa Uno", O: 100, N: "usd", W: "Other" }]));
  const sheet = wb.sheets[1];
  const { settings, disagreements } = accountSettingsFrom(sheet, mapPropertiesSheet(sheet).rows);
  assert.equal(settings.currency, "USD", "currency is upper-cased, so 'usd' and a stray space both land");
  assert.equal(settings.cancellationPolicy, "Other", "left as written, NOT guessed into a preset");
  assert.ok(disagreements.some((d) => d.kind === "needs_review"), "and flagged for a human: " + JSON.stringify(disagreements));
  console.log("6) 'Other' is never mapped to a preset -- a guessed policy is a wrong refund");
}

// ---- 7. duplicates against the account and within the file -------------------
{
  const wb = await readWorkbook(book([
    { A: "Casa Uno", O: 100, N: "USD", W: "Moderate" },
    { A: "casa uno", O: 105, N: "USD", W: "Moderate" },
    { A: "Casa Dos", O: 110, N: "USD", W: "Moderate" },
  ]));
  const { rows } = mapPropertiesSheet(wb.sheets[1], { existingNames: ["Casa Dos"] });
  assert.ok(rows[1].issues.includes("duplicate_in_file"), "case-insensitive within the file");
  assert.ok(rows[2].issues.includes("already_in_account"), "and against what the account already holds");
  assert.deepEqual(rows.map((r) => r.include), [true, false, false]);
  console.log("7) Re-importing a workbook cannot create the same property twice");
}

// ---- 8. a property priced per week is flagged, not silently made nightly -----
{
  const wb = await readWorkbook(book([{ A: "Casa Larga", O: 900, P: "Week", N: "USD", W: "Moderate" }]));
  const { rows } = mapPropertiesSheet(wb.sheets[1]);
  assert.ok(rows[0].issues.includes("not_priced_per_night"), "the object field is a NIGHTLY rate");
  assert.equal(rows[0].include, false, "900 a week stored as 900 a night is a 7x error");
  console.log("8) Weekly/monthly pricing held back -- the object stores a nightly rate");
}

// ---- 9. the calendar checklist covers what the API cannot create -------------
{
  const wb = await readWorkbook(book([EXAMPLE, { A: "Casa Uno", O: 100, N: "USD", W: "Moderate",
    P: "Day", T: "14:00", X: "Airbnb, VRBO", Y: "https://airbnb.com/ical/real.ics" }]));
  const sheet = wb.sheets[1];
  const { rows } = mapPropertiesSheet(sheet);
  const list = calendarChecklist(sheet, rows);
  assert.equal(list.length, 1, "only rows that will actually be imported");
  assert.equal(list[0].listing, "Casa Uno");
  assert.equal(list[0].currency, "USD");
  assert.equal(list[0].detail["Calendar Export Links (.ics)"], "https://airbnb.com/ical/real.ics");
  assert.equal(list[0].detail["Check-in Time"], "14:00");
  assert.equal(list[0].detail["Calendar Platform(s)"], "Airbnb, VRBO");
  assert.ok(!("Listing Name" in list[0].detail), "the name is the heading, not a detail line");
  console.log("9) Checklist carries every listing-facing answer, so creating the listing needs no lookups");
}

// ---- 10. end to end, and the writer --------------------------------------
{
  const buf = book([EXAMPLE, { A: "Casa Uno", B: "Active", C: "Villa", O: 100, N: "USD", W: "Strict" }]);
  const out = await parsePortfolio(buf, { existingNames: [] });
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.ready, 1, "the example row is not ready, the real one is");
  assert.equal(out.accountSettings.cancellationPolicy, CANCELLATION_PRESETS.strict);
  assert.deepEqual(out.unrecognisedColumns, [], "nothing unaccounted for in a template-shaped workbook");
  assert.equal(out.calendarChecklist.length, 1);

  const writes = [];
  globalThis.fetch = async (url, init) => {
    writes.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ record: { id: "p" + writes.length } }) };
  };
  const res = await importProperties("pit", "loc", out.rows.filter((r) => r.include));
  assert.equal(res.created.length, 1);
  assert.equal(res.failed.length, 0);
  assert.equal(writes[0].properties.property_name, "Casa Uno");
  assert.equal(writes.length, 1, "only the ticked row is written");
  console.log("10) End to end: parse -> review -> write only what was ticked");
}

// ---- 11. the routes: gated, client accounts only, nothing written on parse ---
{
  const HOMS = "dytwzgmOP5v0Jh7gop4y";      // a vendor book
  const DEMO = "ZghxU8I60bEm39JUbtCm";      // a client account
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    const body = { records: [], record: { id: "p1" }, total: 0 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  const makeKv = (o) => ({ get: async (k, opt) => (o[k] == null ? null : (opt?.type === "json" ? o[k] : JSON.stringify(o[k]))) });
  const env = {
    ADMIN_KEY: "admin", GHL_PIT_DEMO_HOMS: "pit-demo", GHL_PIT_HOMS: "pit-homs",
    DASHBOARD_TENANTS: makeKv({
      [DEMO]: { label: "DEMO-HOMS", ghlPitSecretName: "GHL_PIT_DEMO_HOMS" },
      [HOMS]: { label: "HOMS", kind: "vendor", ghlPitSecretName: "GHL_PIT_HOMS" },
    }),
  };
  const { default: worker } = await import("./src/index.js");
  const call = (path, payload, key = "admin") => worker.fetch(new Request("https://d.dev" + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
    body: JSON.stringify(payload),
  }), env);

  const b64 = Buffer.from(new Uint8Array(book([EXAMPLE, { A: "Casa Uno", O: 100, N: "USD", W: "Moderate" }]))).toString("base64");

  assert.equal((await call("/api/portfolio/parse", { locationId: DEMO, data: b64 }, null)).status, 401, "no bearer");
  assert.equal((await call("/api/portfolio/parse", { locationId: HOMS, data: b64 })).status, 400, "a vendor book has no properties");
  assert.equal((await call("/api/portfolio/parse", { locationId: DEMO })).status, 400, "no file");

  calls.length = 0;
  const res = await call("/api/portfolio/parse", { locationId: DEMO, data: b64 });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.summary.ready, 1);
  assert.equal(out.accountSettings.currency, "USD");
  assert.equal(calls.filter((c) => c.method === "POST" && /\/records$/.test(c.url)).length, 0, "parse creates nothing");

  const imported = await (await call("/api/portfolio/import", { locationId: DEMO, rows: out.rows.filter((r) => r.include) })).json();
  assert.equal(imported.imported, 1);
  console.log("11) Routes gated by bearer, client accounts only; parse writes nothing, import writes the ticked rows");
}

// ---- 12. the preset table has not drifted from the Worker's ----
// The dashboard writes the sentence; the Worker parses it. They are two
// separate copies of the same five policies, so a change to one and not the
// other would provision clients on terms nobody chose.
{
  const { AIRBNB_POLICIES } = await import("../src/policy.js");
  assert.deepEqual(
    Object.keys(CANCELLATION_PRESETS).sort(), Object.keys(AIRBNB_POLICIES).sort(),
    "the same five policies in both repos",
  );
  for (const [name, text] of Object.entries(CANCELLATION_PRESETS)) {
    assert.equal(text, AIRBNB_POLICIES[name], name + ": the dashboard and the Worker must store the same sentence");
  }
  // The names the intake workbook actually offers on the answer row.
  for (const offered of ["Flexible", "Moderate", "Limited", "Firm", "Strict"]) {
    assert.ok(CANCELLATION_PRESETS[offered.toLowerCase()], offered + " is on the workbook dropdown but has no preset");
  }
  console.log("12) The five cancellation presets match the Worker's table and the workbook's dropdown");
}

// ---- 13. the alias map has not drifted from the Worker's either -------------
// Same hazard as 12, one step earlier: this map decides which answers are
// RECOGNISED. A name the Worker accepts and the dashboard does not sends a
// correctly answered workbook to needs_review; the reverse provisions a policy
// the Worker will later fail to parse.
{
  const { POLICY_ALIASES } = await import("../src/policy.js");
  assert.deepEqual(POLICY_NAME_ALIASES, POLICY_ALIASES,
    "the dashboard's alias map is a copy of the Worker's and must match it exactly");
  console.log("13) The policy-name aliases match the Worker's, key for key");
}

// ---- 14. the names approved 2026-12-03 resolve, and so do the old ones -----
// Both halves matter. The new names are what the dropdown will offer; the old
// ones are in every workbook already filled in, and a client whose stored
// answer stops resolving has their policy quietly moved to needs_review.
{
  // Through the real reader, exactly as the route does: one workbook per answer,
  // because the answer is what is being tested and a hand-built row would prove
  // the test's own fixture rather than the parser.
  const settingsFor = async (answer) => {
    const wb = await readWorkbook(book([{ A: "Casa Uno", O: 100, N: "USD", W: answer }]));
    const sheet = wb.sheets[1];
    return accountSettingsFrom(sheet, mapPropertiesSheet(sheet).rows);
  };

  const names = {
    // approved 2026-12-03, Spanish then English
    Abierta: "flexible", Open: "flexible",
    Equilibrada: "moderate", Balanced: "moderate",
    Compartida: "limited", Shared: "limited",
    Protegida: "firm", Protected: "firm",
    Fija: "strict", Fixed: "strict",
    // what workbooks already say
    Flexible: "flexible", Moderada: "moderate", Moderate: "moderate",
    Limited: "limited", Firme: "firm", Estricta: "strict",
  };
  for (const [answer, key] of Object.entries(names)) {
    const { settings, disagreements } = await settingsFor(answer);
    assert.equal(settings.cancellationPolicy, CANCELLATION_PRESETS[key],
      answer + " has to resolve to the " + key + " sentence");
    assert.equal(settings.cancellationPolicyLabel, answer,
      "and the reviewer still sees the word the client actually wrote");
    assert.ok(!disagreements.some((d) => d.field === "cancellationPolicy"),
      answer + " is a valid answer, not one for review");
  }

  // And the check still bites: a name nobody defined must NOT provision.
  const { settings, disagreements } = await settingsFor("Whatever we agree");
  assert.equal(settings.cancellationPolicy, "Whatever we agree", "left as written, never turned into a sentence");
  assert.equal(disagreements.find((d) => d.field === "cancellationPolicy").kind, "needs_review");
  console.log("14) Every approved name and every legacy name resolves; an unknown one still stops");
}

console.log("\nPASS — portfolio intake: read without dependencies, example row caught, account settings first-row-and-warn.");
