// The two catalogue sheets of the intake workbook: Services and Experiences.
//
// A SERVICE HERE IS A PRODUCT, NOT A SERVICE REQUEST. Yari, 2026-12-08:
// "this service is for when a service like refrigerator stocking is offered.
// this service is a product. the service request is when a repair or
// maintenance needs doing." Case 1 is that distinction, pinned, because the
// two nouns share a word and wiring them together would be invisible until a
// manager's repair queue filled up with things for sale.
//
// Run: node test-catalogue-sheets.mjs
import assert from "node:assert";
import { zip, sheetXml } from "./test-workbook.mjs";

const {
  parsePortfolio, mapCatalogueSheet, importCatalogue, canonicalHeader,
  SERVICE_OBJECT, EXPERIENCE_OBJECT, PROPERTY_OBJECT,
} = await import("./src/portfolio-import.js");

const PROP_EN = { A: "Listing Name", B: "Status", C: "Property Type", F: "Max Occupancy",
  N: "Currency", O: "Base Price", W: "Cancellation Policy" };
const PROP_ES = { A: "Nombre de la propiedad", B: "Estado", C: "Tipo de propiedad",
  F: "Capacidad máxima", N: "Moneda", O: "Precio base", W: "Política de cancelación" };
const PROP_ROW_EN = { A: "Casa Uno", B: "Active", C: "Villa", F: 6, N: "USD", O: 100, W: "Moderate" };
const PROP_ROW_ES = { A: "Casa Uno", B: "Activa", C: "Villa", F: 6, N: "USD", O: 100, W: "Moderada" };

const SERV_EN = { A: "Service Name", B: "Status", C: "Category", D: "Description", E: "Duration",
  F: "Price", G: "Price Unit", J: "Location", K: 'Applies To (Property Names or "All")' };
const SERV_ES = { A: "Nombre del servicio", B: "Estado", C: "Categoría", D: "Descripción",
  E: "Duración", F: "Precio", G: "Unidad de precio", J: "Lugar",
  K: 'Aplica a (nombres de propiedades o "Todas")' };
const SERV_ROW_EN = { A: "Fridge Stocking", B: "Active", C: "Concierge", D: "We stock the fridge",
  E: "1 hour", F: 50, G: "Flat", J: "Guest's unit", K: "All" };
const SERV_ROW_ES = { ...SERV_ROW_EN, A: "Abastecimiento de nevera", B: "Activo", C: "Conserjería",
  D: "Llenamos la nevera", E: "1 hora", G: "Fijo", J: "Unidad del huésped", K: "Todas" };

const EXP_EN = { A: "Experience Name", B: "Status", E: "Max Capacity", F: "Min Participants",
  G: "Price", H: "Price Unit", J: "Difficulty" };
const EXP_ES = { A: "Nombre de la experiencia", B: "Estado", E: "Capacidad máxima",
  F: "Participantes mínimos", G: "Precio", H: "Unidad de precio", J: "Dificultad" };
const EXP_ROW_EN = { A: "Catamaran Tour", B: "Active", E: 20, F: 4, G: 65, H: "Per person", J: "Easy" };
const EXP_ROW_ES = { ...EXP_ROW_EN, A: "Tour en catamarán", B: "Activa", H: "Por persona", J: "Fácil" };

// `sheets` is [name, headerRow, ...dataRows] per tab.
const makeBook = (sheets) => {
  const files = {
    "xl/workbook.xml": `<workbook><sheets>${sheets.map((s, i) =>
      `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets.map((s, i) =>
      `<Relationship Id="rId${i + 1}" Target="worksheets/w${i}.xml"/>`).join("")}</Relationships>`,
  };
  sheets.forEach((s, i) => { files[`xl/worksheets/w${i}.xml`] = sheetXml([s.headers, ...s.rows]); });
  return zip(files);
};
const EN = (extra = []) => makeBook([
  { name: "Properties", headers: PROP_EN, rows: [PROP_ROW_EN] },
  { name: "Services", headers: SERV_EN, rows: [SERV_ROW_EN] },
  { name: "Experiences", headers: EXP_EN, rows: [EXP_ROW_EN] },
  ...extra]);
const ES = () => makeBook([
  { name: "Propiedades", headers: PROP_ES, rows: [PROP_ROW_ES] },
  { name: "Servicios", headers: SERV_ES, rows: [SERV_ROW_ES] },
  { name: "Experiencias", headers: EXP_ES, rows: [EXP_ROW_ES] }]);

// ---- 1. A SERVICE IS NOT A SERVICE REQUEST ---------------------------------
{
  assert.equal(SERVICE_OBJECT, "custom_objects.service_items");
  assert.notEqual(SERVICE_OBJECT, "custom_objects.service_requests",
    "service_requests is the OPERATIONAL object -- repairs and maintenance raised "
    + "against a property. A sellable service is a different noun and a different object.");
  assert.notEqual(EXPERIENCE_OBJECT, SERVICE_OBJECT);
  assert.notEqual(SERVICE_OBJECT, PROPERTY_OBJECT);

  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ record: { id: "x" } }) }; };
  const out = await parsePortfolio(EN());
  await importCatalogue("pit", "loc", out.services.rows, SERVICE_OBJECT, "service_name");
  assert.ok(urls.length > 0 && urls.every((u) => !u.includes("service_requests")),
    "nothing from the Services sheet may ever be written to service_requests");
  assert.ok(urls.some((u) => u.includes("service_items")));
  console.log("1) A sellable Service writes to service_items, NEVER to service_requests");
}

// ---- 2. the Services sheet maps to the blueprint's fields -------------------
{
  const out = await parsePortfolio(EN());
  const r = out.services.rows[0];
  assert.equal(out.services.sheet, "Services");
  assert.deepEqual(r.issues, []);
  assert.equal(r.include, true);
  assert.equal(r.properties.service_name, "Fridge Stocking");
  assert.equal(r.properties.category, "concierge");
  assert.equal(r.properties.price_unit, "flat");
  assert.equal(r.properties.location, "guest_unit");
  assert.deepEqual(r.properties.price, { value: 50, currency: "default" });
  assert.deepEqual(Object.keys(r.unrecognised), []);
  console.log("2) Services map to service_items fields; Price is money, dropdowns are coded");
}

// ---- 3. the Experiences sheet ----------------------------------------------
{
  const out = await parsePortfolio(EN());
  const r = out.experiences.rows[0];
  assert.equal(r.properties.experience_name, "Catamaran Tour");
  assert.equal(r.properties.max_capacity, 20);
  assert.equal(r.properties.min_participants, 4);
  assert.equal(r.properties.difficulty, "easy");
  assert.equal(r.properties.price_unit, "per_person");
  assert.deepEqual(r.issues, []);
  console.log("3) Experiences map to experience_packages fields");
}

// ---- 4. BOTH SHEETS ARE OPTIONAL -------------------------------------------
//
// A client with no services and no experiences submits the same workbook with
// those tabs deleted. That is not an error and must not read like one.
{
  const only = makeBook([{ name: "Properties", headers: PROP_EN, rows: [PROP_ROW_EN] }]);
  const out = await parsePortfolio(only);
  assert.equal(out.error, undefined);
  assert.equal(out.services, null, "an absent sheet is null, not an error");
  assert.equal(out.experiences, null);
  assert.equal(out.summary.services, null);
  assert.equal(out.summary.total, 1, "the properties import is entirely unaffected");
  console.log("4) A workbook with no catalogue tabs parses cleanly -- absent is not broken");
}

// ---- 5. "Applies To" naming a listing that does not exist -------------------
//
// Flagged, never dropped: a typo'd property name otherwise produces a service
// nobody can book, and nothing says so.
{
  const out = await parsePortfolio(makeBook([
    { name: "Properties", headers: PROP_EN, rows: [PROP_ROW_EN] },
    { name: "Services", headers: SERV_EN, rows: [
      { ...SERV_ROW_EN, A: "Pinned OK", K: "Casa Uno" },
      { ...SERV_ROW_EN, A: "Pinned Typo", K: "Caza Uno" },
      { ...SERV_ROW_EN, A: "Unpinned", K: "All" }] }]));
  const [ok, typo, any] = out.services.rows;
  assert.deepEqual(ok.issues, [], "a name matching a listing in this very workbook is fine");
  assert.ok(typo.issues.includes("applies_to_unknown"));
  assert.deepEqual(typo.unmatchedListings, ["caza uno"]);
  assert.equal(typo.include, false, "flagged rows are unticked for the reviewer, not discarded");
  assert.deepEqual(any.issues, [], '"All" is not a listing name');
  console.log("5) Applies To is checked against real listings; a typo is flagged, not silently booked");
}

// ---- 6. THE COLLISION: "Capacidad máxima" means two different things --------
{
  assert.equal(canonicalHeader("Capacidad máxima"), "Max Occupancy",
    "on a property it is how many guests sleep there");
  assert.equal(canonicalHeader("Capacidad máxima", "experiences"), "Max Capacity",
    "on an experience it is how many can join -- a different field entirely");
  const out = await parsePortfolio(ES());
  assert.equal(out.rows[0].properties.max_occupancy, 6);
  assert.equal(out.experiences.rows[0].properties.max_capacity, 20);
  assert.equal(out.experiences.rows[0].properties.max_occupancy, undefined,
    "a flat alias map would have filed the experience's capacity as occupancy");
  console.log("6) Capacidad máxima resolves per sheet: Max Occupancy vs Max Capacity");
}

// ---- 7. Spanish catalogue sheets behave identically -------------------------
{
  const en = await parsePortfolio(EN());
  const es = await parsePortfolio(ES());
  const coded = (p, drop) => Object.fromEntries(Object.entries(p).filter(([k]) => !drop.includes(k)));
  const sDrop = ["service_name", "description", "duration", "applies_to"];
  const eDrop = ["experience_name"];
  assert.deepEqual(coded(es.services.rows[0].properties, sDrop),
    coded(en.services.rows[0].properties, sDrop),
    "Activo/Conserjería/Fijo/Unidad del huésped must code the same as their English twins");
  assert.deepEqual(coded(es.experiences.rows[0].properties, eDrop),
    coded(en.experiences.rows[0].properties, eDrop));
  assert.deepEqual(es.services.rows[0].issues, []);
  assert.deepEqual(Object.keys(es.experiences.rows[0].unrecognised), []);
  assert.equal(es.services.sheet, "Servicios");
  console.log("7) Spanish catalogue sheets code identically to English");
}

// ---- 8. the writer: right object, and one failure never stops the rest ------
{
  const out = await parsePortfolio(EN());
  let n = 0;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    n += 1;
    if (n === 1) return { ok: false, status: 422, text: async () => "bad field" };
    return { ok: true, status: 200, text: async () => JSON.stringify({ record: { id: "e" + n } }) };
  };
  const rows = [{ rowNumber: 2, properties: { experience_name: "A" } },
                { rowNumber: 3, properties: { experience_name: "B" } },
                { rowNumber: 4, properties: {} }];
  const res = await importCatalogue("pit", "loc", rows, EXPERIENCE_OBJECT, "experience_name");
  assert.equal(res.created.length, 1, "B still written after A failed");
  assert.equal(res.created[0].name, "B");
  assert.equal(res.failed.length, 2, "A's 422, and the nameless row");
  assert.equal(res.failed[1].error, "a name is required");
  assert.ok(seen.every((s) => s.url.includes("experience_packages")));
  assert.equal(seen.length, 2, "the nameless row is never sent");
  console.log("8) importCatalogue writes to the named object; one failure never stops the rest");
}

console.log("\nAll catalogue-sheet cases passed.");
