// A client fills the intake in their own language. Everything downstream
// matches header text EXACTLY, so the sheet is canonicalised to the English
// names at the boundary (see HEADER_ALIASES). These cases pin that boundary.
//
// Measured 2026-12-08, before the fix: the real Spanish intake
// (homs-owner-property-intake.xlsx) failed at `no_properties_sheet` -- the
// regex wanted "propert", the sheet said "Propiedades" -- and then at
// `no_listing_name_column`. Not one cell of a correctly-filled Spanish
// workbook reached the importer. Cases 2 and 3 are those two failures; revert
// either fix and they fail again.
//
// Run: node test-workbook-language.mjs
import assert from "node:assert";
import { zip, sheetXml } from "./test-workbook.mjs";

const { parsePortfolio, canonicalHeader, HEADER_ALIASES } =
  await import("./src/portfolio-import.js");

// One data definition, emitted under either language's headers, so the two
// workbooks differ in NOTHING but the words. That is what makes case 7 a real
// comparison rather than two hand-written expectations that happen to agree.
const COLS = {
  A: ["Listing Name", "Nombre de la propiedad"],
  B: ["Status", "Estado"],
  C: ["Property Type", "Tipo de propiedad"],
  D: ["Full Address", "Dirección completa"],
  F: ["Max Occupancy", "Capacidad máxima"],
  G: ["Bedrooms / Bed Configuration", "Habitaciones / Configuración de camas"],
  H: ["Bathrooms", "Baños"],
  N: ["Currency", "Moneda"],
  O: ["Base Price", "Precio base"],
  P: ["Booking Unit", "Unidad de reserva"],
  Q: ["Cleaning Fee", "Tarifa de limpieza"],
  R: ["Pet Fee", "Tarifa por mascota"],
  W: ["Cancellation Policy", "Política de cancelación"],
  AA: ["Processing Fee %", "Cargo por procesamiento %"],
  AB: ["Long Stays Accepted", "Acepta estancias largas"],
  AC: ["Long Stay From (nights)", "Estancia larga desde (noches)"],
  AD: ["Free Cancellation Window (days)", "Ventana de cancelación gratuita (días)"],
  AE: ["Keep % Inside Window", "% retenido dentro de la ventana"],
  AF: ["Notice After Check-In (nights)", "Aviso tras el check-in (noches)"],
  AG: ["Grace Hours (long stays)", "Horas de gracia (estancias largas)"],
};
const headersFor = (i) => Object.fromEntries(Object.entries(COLS).map(([c, n]) => [c, n[i]]));

const ROW_EN = { A: "Casa Uno", B: "Active", C: "Apartment", D: "Calle 1", F: 4,
  G: "2 bedrooms, 1 king", H: 1.5, N: "USD", O: 120, P: "Day", Q: 30, R: 25,
  W: "Moderate", AA: 6, AB: "Yes", AC: 28, AD: 30, AE: 20, AF: 30, AG: 48 };
const ROW_ES = { ...ROW_EN, B: "Activa", C: "Apartamento", P: "Noche", W: "Moderada", AB: "Sí" };

const book = (sheetName, headers, rows) => zip({
  "xl/workbook.xml": `<workbook><sheets><sheet name="Instructions" sheetId="1" r:id="rId1"/><sheet name="${sheetName}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/s1.xml"/><Relationship Id="rId2" Target="worksheets/s2.xml"/></Relationships>`,
  "xl/worksheets/s1.xml": sheetXml([{ B: "Intake" }]),
  "xl/worksheets/s2.xml": sheetXml([headers, ...rows]),
});
const EN = (rows) => book("Properties", headersFor(0), rows);
const ES = (rows) => book("Propiedades", headersFor(1), rows);

// ---- 1. the mapping itself --------------------------------------------------
{
  assert.equal(canonicalHeader("Política de cancelación"), "Cancellation Policy");
  assert.equal(canonicalHeader("Politica de cancelacion"), "Cancellation Policy",
    "accents are stripped, so an unaccented sheet maps the same");
  assert.equal(canonicalHeader("  BAÑOS  "), "Bathrooms", "case and padding ignored");
  assert.equal(canonicalHeader("Cancellation Policy"), "Cancellation Policy",
    "an English header passes through unchanged -- the layer must be idempotent");
  assert.equal(canonicalHeader("Owner Phone"), "Owner Phone",
    "an unknown header is returned as-is, never dropped, so it still lands in unrecognised");
  assert.equal(new Set(Object.values(HEADER_ALIASES)).has("Listing Name"), true);
  console.log("1) canonicalHeader: accents, case, padding, idempotent on English, unknown passes through");
}

// ---- 2. THE first failure: the sheet could not be found ---------------------
{
  const res = await parsePortfolio(ES([ROW_ES]));
  assert.notEqual(res.error, "no_properties_sheet",
    '"Propiedades" has no "propert" in it -- propi vs prope. This is the regex.');
  assert.equal(res.error, undefined);
  console.log("2) A sheet named Propiedades is found (was: no_properties_sheet)");
}

// ---- 3. THE second failure: the key column could not be found ---------------
{
  const res = await parsePortfolio(ES([ROW_ES]));
  assert.notEqual(res.error, "no_listing_name_column",
    "Nombre de la propiedad must resolve to Listing Name");
  assert.equal(res.rows[0].name, "Casa Uno");
  assert.deepEqual(res.unrecognisedColumns, [], "every Spanish header is accounted for");
  console.log("3) Spanish headers resolve; nothing falls through to unrecognised");
}

// ---- 4. the VALUES, not just the headers ------------------------------------
{
  const res = await parsePortfolio(ES([ROW_ES]));
  const p = res.rows[0].properties;
  assert.equal(p.status, "active", "Activa");
  assert.equal(p.property_type, "apartment", "Apartamento");
  assert.deepEqual(res.rows[0].issues, [],
    "Noche must not read as not_priced_per_night, nor Activa as unknown_status");
  const acc = await parsePortfolio(ES([{ ...ROW_ES, C: "Habitación" }]));
  assert.equal(acc.rows[0].properties.property_type, "room", "accented value resolves too");
  console.log("4) Spanish option values resolve: Activa, Apartamento, Habitación, Noche");
}

// ---- 5. the policy name, and the long-stay band it composes ------------------
{
  const res = await parsePortfolio(ES([ROW_ES]));
  assert.equal(res.accountSettings.cancellationPolicyLabel, "Moderada");
  assert.ok(res.accountSettings.cancellationPolicy.startsWith("grace 24h/7d"),
    "Moderada resolves to the moderate preset, not needs_review");
  assert.ok(res.accountSettings.longStayBand.includes("30d 20%"),
    'the band carries no inert "spent+" token');
  assert.ok(!res.accountSettings.longStayBand.includes("spent+"));
  assert.deepEqual(res.disagreements, [], "a fully-answered Spanish sheet raises nothing");
  console.log("5) Moderada -> moderate preset; Sí composes the long-stay band");
}

// ---- 6. the example row is still caught in Spanish --------------------------
{
  const ex = { ...ROW_ES, A: "EJEMPLO — borre esta fila" };
  const res = await parsePortfolio(ES([ex, { ...ROW_ES, A: "Casa Dos" }]));
  assert.ok(res.rows[0].issues.includes("example_row"),
    "PLACEHOLDER carries ejemplo, or a Spanish template row imports into a client account");
  assert.equal(res.rows[0].include, false);
  assert.equal(res.rows[1].include, true, "a real row beside it is unaffected");
  console.log("6) A Spanish example row is caught and unticked");
}

// ---- 7. THE POINT: same data, two languages, same behaviour -----------------
//
// Two fields differ BY DESIGN and the test says so rather than hiding it:
// `cancellationPolicyLabel` and `longStays` keep the client's own words, so a
// human reviewing the import sees what they actually chose ("Moderada", "Si"),
// not a back-translation. Everything that DRIVES behaviour must be identical.
{
  const en = await parsePortfolio(EN([ROW_EN]));
  const es = await parsePortfolio(ES([ROW_ES]));

  const verbatim = ["cancellationPolicyLabel", "longStays"];
  const behavioural = (a) => Object.fromEntries(
    Object.entries(a.accountSettings).filter(([k]) => !verbatim.includes(k)));

  assert.deepEqual(behavioural(es), behavioural(en),
    "the composed policy sentence, the fee rate and every long-stay figure must match byte for byte");
  assert.deepEqual(es.rows[0].properties, en.rows[0].properties);
  assert.deepEqual(es.rows[0].issues, en.rows[0].issues);
  assert.equal(es.rows[0].include, en.rows[0].include);
  assert.deepEqual(es.summary, en.summary);

  assert.equal(en.accountSettings.cancellationPolicyLabel, "Moderate");
  assert.equal(es.accountSettings.cancellationPolicyLabel, "Moderada",
    "the label is what the client wrote, kept for the human reviewer");
  assert.equal(es.accountSettings.longStays, "Sí");
  assert.equal(es.accountSettings.cancellationPolicy, en.accountSettings.cancellationPolicy,
    "but the sentence the Worker actually enforces is the same in both");

  console.log("7) Spanish and English workbooks with the same data behave identically");
  console.log("   enforced:", en.accountSettings.cancellationPolicy);
  console.log("   labels kept verbatim:", en.accountSettings.cancellationPolicyLabel,
    "/", es.accountSettings.cancellationPolicyLabel);
}

console.log("\nAll workbook-language cases passed.");
