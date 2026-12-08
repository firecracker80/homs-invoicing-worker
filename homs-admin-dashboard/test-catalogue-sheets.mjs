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
  parsePortfolio, mapCatalogueSheet, importServiceCatalog, canonicalHeader,
  serviceBodyFrom, resolveCategoryId, parseDuration, slugify, detailSentences,
  SERVICE_CATALOG_PATH, CATALOG_KINDS, PROPERTY_OBJECT,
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

// The real category list read live from DEMO-HOMS 2026-12-08 via the
// unauthenticated public booking-options endpoint (industryType=service).
const CATEGORIES = [
  { id: "6a96300849ce75da9ac82ce3", name: "Experiencias", count: 2 },
  { id: "6a96300849ce75da9ac82ce5", name: "Servicios", count: 3 },
];
const SERVICE_CAT = "6a96300849ce75da9ac82ce5";
const EXP_CAT = "6a96300849ce75da9ac82ce3";
const STAFF = ["5cCloAelkJEsvbJAMeus"];

// ---- 1. A SERVICE IS NOT A SERVICE REQUEST ---------------------------------
{
  assert.equal(SERVICE_CATALOG_PATH, "/calendars/services/catalog");
  assert.ok(!SERVICE_CATALOG_PATH.includes("service_requests"));
  assert.ok(!SERVICE_CATALOG_PATH.startsWith("/objects/"),
    "the catalogue is NOT a custom object -- Yari 12/08: services and experiences "
    + "'don't need objects as they will constantly change over time'");

  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ service: { id: "s1" } }) }; };
  const out = await parsePortfolio(EN());
  await importServiceCatalog("pit", "loc", out.services.rows,
    { categoryId: SERVICE_CAT, staffIds: STAFF });

  assert.ok(urls.length > 0);
  assert.ok(urls.every((u) => !u.includes("service_requests")),
    "nothing from a Services sheet may ever reach the OPERATIONAL repair object");
  assert.ok(urls.every((u) => !u.includes("/objects/")), "no custom object is created");
  assert.ok(urls.every((u) => u.endsWith("/calendars/services/catalog")));
  console.log("1) A sellable Service is a service-calendar entry, never service_requests, never an object");
}

// ---- 2. THE CATEGORY IS THE DISTINCTION ------------------------------------
//
// Yari 12/08: "the categories would be service and experience (en/es). that
// will create the distinction and separate booking pages." So the category id
// is the only thing separating the two, and it must never be defaulted.
{
  assert.equal(resolveCategoryId(CATEGORIES, "service"), SERVICE_CAT);
  assert.equal(resolveCategoryId(CATEGORIES, "experience"), EXP_CAT);
  assert.notEqual(resolveCategoryId(CATEGORIES, "service"), resolveCategoryId(CATEGORIES, "experience"));

  // EN/ES both resolve -- the account's categories may be named either way.
  const english = [{ id: "a", name: "Services" }, { id: "b", name: "Experiences" }];
  assert.equal(resolveCategoryId(english, "service"), "a");
  assert.equal(resolveCategoryId(english, "experience"), "b");
  // Accents and case are not a reason to miss.
  assert.equal(resolveCategoryId([{ id: "c", name: "EXPERIENCIAS" }], "experience"), "c");

  // An account with no such category gets null, NOT the first category going.
  assert.equal(resolveCategoryId([{ id: "z", name: "Haircuts" }], "service"), null);
  assert.equal(resolveCategoryId([], "experience"), null);
  const { problems } = serviceBodyFrom({ properties: { service_name: "X" } },
    { categoryId: null, staffIds: STAFF });
  assert.ok(problems.includes("no_category"),
    "defaulting the category would merge Services and Experiences onto one booking page");
  console.log("2) Category carries the distinction; a missing one blocks the row instead of defaulting");
}

// ---- 3. Services map onto the create-service-catalog body ------------------
{
  const out = await parsePortfolio(EN());
  const { body } = serviceBodyFrom(out.services.rows[0],
    { categoryId: SERVICE_CAT, staffIds: STAFF, lang: "en" });
  assert.equal(body.name, "Fridge Stocking");
  assert.equal(body.slug, "fridge-stocking");
  assert.deepEqual(body.staff, [{ id: STAFF[0] }]);
  assert.equal(body.isPrivate, false, "Active -> public");
  assert.deepEqual(body.payment, { amount: 50 });
  assert.equal(body.serviceDuration, 1);
  assert.equal(body.serviceDurationUnit, "hours");
  assert.deepEqual(body.variations, []);
  console.log("3) Services become a service body: name, slug, staff, payment.amount, duration + unit");
}

// ---- 4. Duration: mins or hours, and nothing guessed -----------------------
{
  assert.deepEqual(parseDuration("1 hour"), { serviceDuration: 1, serviceDurationUnit: "hours" });
  assert.deepEqual(parseDuration("1 hora"), { serviceDuration: 1, serviceDurationUnit: "hours" });
  assert.deepEqual(parseDuration("90 mins"), { serviceDuration: 90, serviceDurationUnit: "mins" });
  assert.deepEqual(parseDuration("45 minutos"), { serviceDuration: 45, serviceDurationUnit: "mins" });
  assert.deepEqual(parseDuration("2.5 hrs"), { serviceDuration: 2.5, serviceDurationUnit: "hours" });
  assert.deepEqual(parseDuration(6), { serviceDuration: 6, serviceDurationUnit: "hours" });
  // GHL takes mins|hours only. Anything else is flagged, never rounded.
  assert.equal(parseDuration("half day"), null);
  assert.equal(parseDuration("medio día"), null);
  assert.equal(parseDuration("all day"), null);
  assert.equal(parseDuration(""), null);

  const out = await parsePortfolio(makeBook([
    { name: "Properties", headers: PROP_EN, rows: [PROP_ROW_EN] },
    { name: "Services", headers: SERV_EN, rows: [{ ...SERV_ROW_EN, E: "half day" }] }]));
  assert.ok(out.services.rows[0].issues.includes("bad_duration"));
  assert.equal(out.services.rows[0].include, false,
    "a guessed duration oversells the staff member's day");
  console.log("4) Duration parses mins/hours in both languages; 'half day' is flagged, not guessed");
}

// ---- 5. Columns with no native field become guest-facing prose -------------
//
// This is how Yari's own live records already work: the Catamarán's capacity
// and inclusions are sentences in its description, because the service
// calendar has no field for either.
{
  const en = await parsePortfolio(EN());
  const r = en.experiences.rows[0];
  const { body, details } = serviceBodyFrom(r, { categoryId: EXP_CAT, staffIds: STAFF, lang: "en" });
  assert.ok(details.includes("For 4-20 people."), details.join(" | "));
  assert.ok(body.description.includes("For 4-20 people."));
  assert.ok(body.description.includes("Difficulty: easy."));
  assert.ok(body.description.includes("Priced per person."));
  // Nothing the client typed is dropped on the floor.
  assert.equal(r.properties.max_capacity, 20);
  assert.equal(r.properties.min_participants, 4);
  console.log("5) Capacity, difficulty and price unit become description prose -- not dropped");
}

// ---- 6. THE PROSE FOLLOWS THE WORKBOOK'S LANGUAGE -------------------------
//
// This text is read by the CLIENT'S guests. An English sentence appended to a
// Spanish description is the mixed-language defect, not a graceful fallback.
{
  const es = await parsePortfolio(ES());
  assert.equal(es.lang, "es");
  const { body } = serviceBodyFrom(es.experiences.rows[0],
    { categoryId: EXP_CAT, staffIds: STAFF, lang: es.lang });
  assert.ok(body.description.includes("Para 4-20 personas."), body.description);
  assert.ok(body.description.includes("Dificultad: fácil."));
  assert.ok(body.description.includes("Precio por persona."));
  assert.ok(!/\b(For|Difficulty|Priced|people)\b/.test(body.description),
    "no English may leak into a Spanish guest-facing description");

  const en = await parsePortfolio(EN());
  assert.equal(en.lang, "en");
  const enBody = serviceBodyFrom(en.experiences.rows[0],
    { categoryId: EXP_CAT, staffIds: STAFF, lang: en.lang }).body;
  assert.ok(!/(personas|Dificultad|Precio)/.test(enBody.description));
  console.log("6) Appended prose follows the workbook's language; no mixed-language descriptions");
}

// ---- 7. BOTH SHEETS ARE OPTIONAL ------------------------------------------
{
  const only = makeBook([{ name: "Properties", headers: PROP_EN, rows: [PROP_ROW_EN] }]);
  const out = await parsePortfolio(only);
  assert.equal(out.error, undefined);
  assert.equal(out.services, null, "an absent sheet is null, not an error");
  assert.equal(out.experiences, null);
  assert.equal(out.summary.services, null);
  assert.equal(out.summary.total, 1, "the properties import is entirely unaffected");
  console.log("7) A workbook with no catalogue tabs parses cleanly -- absent is not broken");
}

// ---- 8. "Applies To" naming a listing that does not exist ------------------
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
  // Applies To has no native field, so it stays visible to the reviewer.
  assert.equal(ok.internal.applies_to, "Casa Uno");
  console.log("8) Applies To is checked against real listings; a typo is flagged, not silently booked");
}

// ---- 9. THE COLLISION: "Capacidad máxima" means two different things -------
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
  console.log("9) Capacidad máxima resolves per sheet: Max Occupancy vs Max Capacity");
}

// ---- 10. Spanish and English code identically where it is coded -----------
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
  // Same duration in either language.
  const d = (o) => serviceBodyFrom(o.services.rows[0], { categoryId: SERVICE_CAT, staffIds: STAFF });
  assert.equal(d(es).body.serviceDurationUnit, d(en).body.serviceDurationUnit);
  console.log("10) Spanish and English workbooks code identically, duration included");
}

// ---- 11. Slugs are unique, or GHL rejects the write -----------------------
{
  assert.equal(slugify("Catamarán Boca Chica"), "catamaran-boca-chica");
  assert.equal(slugify("Fridge Stocking", new Set(["fridge-stocking"])), "fridge-stocking-2");
  assert.equal(slugify("Fridge Stocking", new Set(["fridge-stocking", "fridge-stocking-2"])),
    "fridge-stocking-3");
  assert.equal(slugify(""), "service");

  // Two rows with the same name inside one import must not collide.
  const bodies = [];
  globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ service: { id: "s" } }) }; };
  const rows = [{ rowNumber: 2, properties: { service_name: "Airport Transfer" } },
                { rowNumber: 3, properties: { service_name: "Airport Transfer" } }];
  await importServiceCatalog("pit", "loc", rows, { categoryId: SERVICE_CAT, staffIds: STAFF });
  assert.deepEqual(bodies.map((b) => b.slug), ["airport-transfer", "airport-transfer-2"]);
  // An existing slug in the account is taken too.
  bodies.length = 0;
  await importServiceCatalog("pit", "loc", [rows[0]],
    { categoryId: SERVICE_CAT, staffIds: STAFF, existingSlugs: ["airport-transfer"] });
  assert.equal(bodies[0].slug, "airport-transfer-2");
  console.log("11) Slugs are generated, deduped within the file and against the account");
}

// ---- 12. NO STAFF MEANS NO BOOKINGS, so the row is blocked ----------------
//
// The service-calendar twin of `422 No users found`: a calendar that looks
// healthy and accepts zero bookings. GHL requires at least one staff id and we
// never invent one.
{
  const { problems } = serviceBodyFrom({ properties: { service_name: "X" } },
    { categoryId: SERVICE_CAT, staffIds: [] });
  assert.ok(problems.includes("no_staff"));

  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ service: { id: "s" } }) }; };
  const res = await importServiceCatalog("pit", "loc",
    [{ rowNumber: 2, properties: { service_name: "X" } }], { categoryId: SERVICE_CAT, staffIds: [] });
  assert.equal(sent.length, 0, "a row that cannot be booked is never sent");
  assert.equal(res.created.length, 0);
  assert.ok(res.failed[0].error.includes("no_staff"));
  console.log("12) A row with no staff is blocked before the write, not created unbookable");
}

// ---- 13. A photos FOLDER link is not a cover image ------------------------
{
  const folder = serviceBodyFrom(
    { properties: { service_name: "X", photos_link: "https://drive.google.com/drive/folders/abc" } },
    { categoryId: SERVICE_CAT, staffIds: STAFF }).body;
  assert.equal(folder.coverImage, undefined,
    "a Drive folder URL as coverImage renders a broken image on the booking page");
  const image = serviceBodyFrom(
    { properties: { service_name: "X", photos_link: "https://cdn.example.com/a.jpg" } },
    { categoryId: SERVICE_CAT, staffIds: STAFF }).body;
  assert.equal(image.coverImage, "https://cdn.example.com/a.jpg");
  console.log("13) Only a real image URL becomes coverImage; a folder link is held back");
}

// ---- 14. one failure never stops the rest --------------------------------
{
  let n = 0;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url)); n += 1;
    if (n === 1) return { ok: false, status: 422, text: async () => '{"message":"slug taken"}' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ service: { id: "e" + n } }) };
  };
  const rows = [{ rowNumber: 2, properties: { experience_name: "A" } },
                { rowNumber: 3, properties: { experience_name: "B" } },
                { rowNumber: 4, properties: {} }];
  const res = await importServiceCatalog("pit", "loc", rows,
    { categoryId: EXP_CAT, staffIds: STAFF });
  assert.equal(res.created.length, 1, "B still written after A failed");
  assert.equal(res.created[0].name, "B");
  assert.equal(res.failed.length, 2, "A's 422, and the nameless row");
  assert.ok(res.failed[1].error.includes("no_name"));
  assert.equal(seen.length, 2, "the nameless row is never sent");
  assert.ok(seen.every((u) => u.endsWith(SERVICE_CATALOG_PATH)));
  console.log("14) importServiceCatalog: one failure never stops the rest; bad rows never sent");
}

console.log("\nAll catalogue-sheet cases passed.");
