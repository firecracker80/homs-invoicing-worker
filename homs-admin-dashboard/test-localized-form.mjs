// The localized_form policy: point a client's form URL at the form in their own
// language.
//
// WHY THIS EXISTS. DEMO-HOMS is the template every client inherits, and its two
// form keys were crossed: wghl_solicitud_del_huesped_url pointed at the Spanish
// guest-request form (right) while wghl_inspeccion_url pointed at the ENGLISH
// inspection form (wrong). Nothing failed. A Spanish-speaking client simply got
// an inspection form they could not read, and no error was raised anywhere,
// which is why it survived.
//
// Both keys were classified `manual` on the grounds that they were "not readable
// or mintable through any API". That was true of the Group D webhook URLs it was
// copied from and false of forms: GET /forms/ lists every form by id and name.
// The misclassification is what made the bug unfixable by the reconciler.
//
// The two properties worth more than the happy path:
//   - Case 6: a third form the client chose deliberately is never overwritten.
//   - Case 8: nothing is deleted, ever. The superseded form is reported only.
import assert from "node:assert";
import { planReconcile, languageFromLocale, swapFormId, formIdFromUrl } from "./src/provision.js";

const HOST = "https://links.dt-cs.com/widget/form";
const EN_INSPECTION = { id: "0G0o4vNCT7DM7V9TRs6W", name: "Inspection" };
const ES_INSPECTION = { id: "esINSPECCION00000001", name: "Inspección" };
const EN_GUEST = { id: "enGUESTREQUEST000001", name: "Guest Request" };
// Named with a trailing space in the real account. Case 3 pins that.
const ES_GUEST = { id: "5bqKnxHyRmQDq67jViNz", name: "Solicitud del Huésped " };

const ALL_FORMS = [EN_INSPECTION, ES_INSPECTION, EN_GUEST, ES_GUEST];

// Only the two form keys matter here; every other blueprint key reports
// skipped-no-input with no payload, which is the existing behaviour.
const cv = (slug, value, id = `cv_${slug}`) => ({
  id,
  name: slug,
  fieldKey: `{{ custom_values.${slug} }}`,
  value,
});

const run = (values, opts = {}) =>
  planReconcile(values, { locationId: "L1", forms: ALL_FORMS, ...opts });

const stepFor = (plan, slug) => plan.find((s) => s.slug === slug);

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

// --- helpers --------------------------------------------------------------

check("1. locale parsing accepts every shape GHL actually returns", () => {
  for (const v of ["es", "es-ES", "es_DO", "Spanish", "ES-es"]) {
    assert.equal(languageFromLocale(v), "es", `${v} should read as Spanish`);
  }
  for (const v of ["en", "en-US", "en_US", "English"]) {
    assert.equal(languageFromLocale(v), "en", `${v} should read as English`);
  }
  // Unrecognised must return null, NOT a default. Defaulting to English here is
  // exactly the bug this policy exists to fix.
  for (const v of ["", null, undefined, "fr-FR", "pt-BR", "   "]) {
    assert.equal(languageFromLocale(v), null, `${JSON.stringify(v)} must not resolve`);
  }
});

check("2. swapFormId replaces only the id and keeps the account's own host", () => {
  assert.equal(
    swapFormId("https://links.crucecaribena.com/widget/form/AAA", "BBB"),
    "https://links.crucecaribena.com/widget/form/BBB",
  );
  // Trailing slash preserved; the stored value is echoed back in the shape it came.
  assert.equal(swapFormId(`${HOST}/AAA/`, "BBB"), `${HOST}/BBB/`);
  assert.equal(formIdFromUrl(`${HOST}/AAA`), "AAA");
  // Not a form URL -> null, so nothing is half-rewritten.
  assert.equal(swapFormId("not a url", "BBB"), null);
  assert.equal(swapFormId("", "BBB"), null);
});

// --- the DEMO-HOMS defect -------------------------------------------------

check("3. the crossed DEMO-HOMS pair: inspection is fixed, guest request is left alone", () => {
  const { plan } = run(
    [
      cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`),
      cv("wghl_solicitud_del_huesped_url", `${HOST}/${ES_GUEST.id}`),
      cv("wlocale", "es-ES"),
    ],
    { input: { wlocale: "es-ES" } },
  );

  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "update");
  assert.equal(insp.desired, `${HOST}/${ES_INSPECTION.id}`);
  assert.equal(insp.formName, "Inspección");

  // The one already correct must not be touched -- and this is the case that
  // proves name matching trims: the stored form is named with a trailing space.
  const guest = stepFor(plan, "wghl_solicitud_del_huesped_url");
  assert.equal(guest.action, "unchanged", `expected unchanged, got ${guest.action}: ${guest.reason}`);
});

check("4. an English client gets the English forms", () => {
  const { plan } = run([cv("wghl_inspeccion_url", `${HOST}/${ES_INSPECTION.id}`)], {
    input: { wlocale: "en-US" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "update");
  assert.equal(insp.desired, `${HOST}/${EN_INSPECTION.id}`);
});

check("5. the account locale is used when WLocale was never supplied", () => {
  const { plan } = run([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)], {
    locale: "es_DO",
  });
  assert.equal(stepFor(plan, "wghl_inspeccion_url").action, "update");
});

// --- the guards ------------------------------------------------------------

check("6. a third form the client chose deliberately is NEVER overwritten", () => {
  const { plan } = run([cv("wghl_inspeccion_url", `${HOST}/clientsOwnForm0001`)], {
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-unknown-current-form");
  assert.equal(insp.needsAttention, true);
  assert.equal(insp.desired, undefined, "must not even compute a replacement");
});

check("7. no language anywhere blocks rather than defaulting to English", () => {
  const { plan } = run([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)]);
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-no-language");
  assert.equal(insp.needsAttention, true);
});

check("8. the superseded form is reported, never deleted", () => {
  const { plan } = run([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)], {
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.supersededFormId, EN_INSPECTION.id);
  assert.equal(insp.supersededFormName, "Inspection");
  // No step anywhere in the plan may ask for a deletion.
  for (const step of plan) {
    assert.ok(!/delete/i.test(step.action), `${step.slug} planned ${step.action}`);
  }
});

check("9. an empty key blocks, because the host cannot be invented", () => {
  const { plan } = run([cv("wghl_inspeccion_url", "")], { input: { wlocale: "es-ES" } });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-no-stored-url");
  assert.equal(insp.needsAttention, true);
  // It still tells whoever pastes it which form to point at.
  assert.equal(insp.formId, ES_INSPECTION.id);
});

check("10. a missing form blocks instead of pointing at the wrong language", () => {
  const { plan } = planReconcile([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)], {
    locationId: "L1",
    forms: [EN_INSPECTION, EN_GUEST], // snapshot carried no Spanish inspection form
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-form-missing");
  assert.equal(insp.needsAttention, true);
});

check("11. two forms of the same name block rather than guessing which is live", () => {
  const { plan } = planReconcile([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)], {
    locationId: "L1",
    forms: [EN_INSPECTION, ES_INSPECTION, { id: "dupe00000000000000001", name: "Inspeccion" }],
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-ambiguous-form");
  assert.equal(insp.needsAttention, true);
});

check("12. forms unavailable degrades to a report, never to a write", () => {
  // fetchForms failed (PIT without forms.readonly, or GHL down).
  const { plan } = planReconcile([cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)], {
    locationId: "L1",
    forms: null,
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "skipped-no-forms");
  assert.equal(insp.desired, undefined);
});

check("13. a URL that is not a form URL is left exactly as it is", () => {
  const { plan } = run([cv("wghl_inspeccion_url", "see the shared drive")], {
    input: { wlocale: "es-ES" },
  });
  const insp = stepFor(plan, "wghl_inspeccion_url");
  assert.equal(insp.action, "blocked-unrecognised-url");
  assert.equal(insp.needsAttention, true);
});

check("14. re-running changes nothing once correct (the reconciler stays re-runnable)", () => {
  const settled = [
    cv("wghl_inspeccion_url", `${HOST}/${ES_INSPECTION.id}`),
    cv("wghl_solicitud_del_huesped_url", `${HOST}/${ES_GUEST.id}`),
  ];
  const first = run(settled, { input: { wlocale: "es-ES" } });
  const second = run(settled, { input: { wlocale: "es-ES" } });
  for (const slug of ["wghl_inspeccion_url", "wghl_solicitud_del_huesped_url"]) {
    assert.equal(stepFor(first.plan, slug).action, "unchanged");
    assert.equal(stepFor(second.plan, slug).action, "unchanged");
  }
});

check("15. overwrite:false does not block a localized swap, and true does not widen it", () => {
  // The swap must work on a live account WITHOUT the blunt overwrite flag --
  // that flag would unblock every other input key at the same time. The
  // pair-membership check in case 6 is what makes that safe.
  const values = [cv("wghl_inspeccion_url", `${HOST}/${EN_INSPECTION.id}`)];
  assert.equal(stepFor(run(values, { input: { wlocale: "es-ES" } }).plan, "wghl_inspeccion_url").action, "update");

  // And overwrite:true must not turn a blocked third-party form into a write.
  const third = [cv("wghl_inspeccion_url", `${HOST}/clientsOwnForm0001`)];
  assert.equal(
    stepFor(run(third, { input: { wlocale: "es-ES" }, overwrite: true }).plan, "wghl_inspeccion_url").action,
    "blocked-unknown-current-form",
  );
});

console.log(`\n${passed}/15 localized-form cases passed`);
