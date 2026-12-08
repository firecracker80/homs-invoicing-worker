// The client states their own processing-fee rate in the workbook.
// Run: node test-processing-fee-column.mjs
//
// Optional on purpose: every workbook ever submitted lacks this column, and
// none of them may change behaviour. Blank means provisioning derives the rate
// the way it always has. Filled in, the client's figure wins.
//
// The cross-repo check matters here the same way it does for the long-stay
// columns: this repo writes a string into a GHL custom value and the WORKER
// reads it back with its own transform. A value that looks fine here and reads
// as 100% there is a guest charged the price of their stay twice.
import assert from "node:assert";
import { EXAMPLE, HEADERS } from "./test-workbook.mjs";

const { readWorkbook } = await import("./src/xlsx.js");
const { mapPropertiesSheet, accountSettingsFrom, ACCOUNT_COLUMNS } =
  await import("./src/portfolio-import.js");
// The real transform, from the other repo.
const { buildTenantFromCustomValues } = await import("../src/provision.js");

const FEE = "Processing Fee %";
const HEAD = { ...HEADERS, Q: FEE };

async function settingsFor(answers) {
  const { zip, sheetXml } = await import("./test-workbook.mjs");
  const data = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Instructions" sheetId="1" r:id="rId1"/><sheet name="Properties" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet9.xml"/><Relationship Id="rId2" Target="worksheets/sheet4.xml"/></Relationships>',
    "xl/worksheets/sheet9.xml": sheetXml([{ B: "HOMS Portfolio Intake" }]),
    "xl/worksheets/sheet4.xml": sheetXml([HEAD, EXAMPLE,
      { A: "Casa Uno", B: "Active", C: "Villa", O: 100, N: "USD", W: "Moderate", ...answers }]),
  });
  const wb = await readWorkbook(data);
  const sheet = wb.sheets[1];
  const { rows } = mapPropertiesSheet(sheet);
  return accountSettingsFrom(sheet, rows);
}
const find = (ds, field, kind) => ds.find((d) => d.field === field && (!kind || d.kind === kind));

// What the Worker makes of what this repo wrote.
const cv = (name, key, value) => ({ name, fieldKey: `{{ custom_values.${key} }}`, value });
const asWorkerRate = (stated) => buildTenantFromCustomValues(
  [cv("WCancellation Policy", "wcancellation_policy", "moderate"),
   cv("WProcessing Fee Pct", "wprocessing_fee_pct", stated)], "pit", null).tenant.processingFeePct;

// ---- 1. a stated rate survives the trip to the Worker -------------------
{
  const { settings, disagreements } = await settingsFor({ Q: 6 });
  assert.strictEqual(settings.processingFeePct, "6");
  assert.deepStrictEqual(disagreements.filter((d) => d.field === "processingFeePct"), []);
  assert.strictEqual(asWorkerRate(settings.processingFeePct), 0.06, "THE CROSS-REPO CHECK");
  console.log("1) A stated 6 reaches the Worker as 0.06");
}

// ---- 2. zero is an answer -----------------------------------------------
{
  const { settings, disagreements } = await settingsFor({ Q: 0 });
  assert.strictEqual(settings.processingFeePct, "0", "the owner absorbs the gateway's cut");
  assert.deepStrictEqual(disagreements.filter((d) => d.kind === "blocker"), []);
  assert.strictEqual(asWorkerRate(settings.processingFeePct), 0);
  console.log("2) A stated 0 is accepted, not read as a blank");
}

// ---- 3. a fraction typed where a percent was meant is caught ------------
{
  const { settings, disagreements } = await settingsFor({ Q: 0.06 });
  const d = find(disagreements, "processingFeePct", "needs_review");
  assert.ok(d, "0.06 is surfaced, because as a PERCENT it collects almost nothing");
  assert.ok(d.detail.includes("6"), "and says what to write instead: " + d.detail);
  console.log("3) 0.06 is surfaced as probably-a-fraction, with the figure to use");
}

// ---- 4. an impossible rate blocks and is not provisioned ---------------
{
  for (const bad of [150, -2, "abc"]) {
    const { settings, disagreements } = await settingsFor({ Q: bad });
    assert.ok(find(disagreements, "processingFeePct", "blocker"), `"${bad}" blocks`);
    assert.strictEqual(settings.processingFeePct, undefined,
      `"${bad}" is dropped rather than carried to provisioning`);
  }
  console.log("4) An impossible rate blocks and never reaches a custom value");
}

// ---- 5. an OLD workbook without the column is untouched ----------------
{
  const { settings, disagreements } = await settingsFor({});
  assert.strictEqual(settings.processingFeePct, undefined);
  assert.ok(!find(disagreements, "processingFeePct", "missing"),
    "optional and silent when absent, so it never buries the column that IS required");
  console.log("5) A workbook without the column behaves exactly as before");
}

// ---- 6. the column is recognised, not flagged as a stray ---------------
{
  const { zip, sheetXml } = await import("./test-workbook.mjs");
  const data = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Properties" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet4.xml"/></Relationships>',
    "xl/worksheets/sheet4.xml": sheetXml([HEAD, EXAMPLE, { A: "Casa Uno", B: "Active", C: "Villa", O: 100, Q: 6 }]),
  });
  const wb = await readWorkbook(data);
  const { unknownColumns = [] } = mapPropertiesSheet(wb.sheets[0]);
  assert.ok(!unknownColumns.includes(FEE), FEE + " is a known column");
  console.log("6) The column is recognised, not reported as an unknown header");
}

console.log("\nPASS " + String.fromCharCode(8212) +
  " the client states their fee rate, and what they state is what the Worker charges.");
