// Provisioning refuses an account with no cancellation terms.
// Run: node test-provisioning-required-fields.mjs
//
// Yari 2026-12-04: the client states their cancellation policy in the
// onboarding workbook along with the properties, add-ons, fees, services and
// experiences. So by provisioning time the answer EXISTS -- an absent
// wcancellation_policy custom value means it was lost between the workbook and
// GHL, which is a pipeline failure, not a client who declined to answer.
//
// What it costs when it slips: with no policy the Worker returns empty tiers
// and a 0% checked-in charge, so EVERY cancellation is a full refund at any
// time, after check-in included, with nothing logged. Found on Luminara
// 2026-12-04 -- full W* set, no policy -- and no money was lost only because
// that account is retired.
import assert from "node:assert";

const { buildTenantFromCustomValues, handleProvisionTenant } =
  await import("./src/provision.js");
const { parseCancellationPolicy } = await import("./src/policy.js");

const LF = String.fromCharCode(10);
const cv = (name, key, value) => ({ name, fieldKey: `{{ custom_values.${key} }}`, value });

// A believable account: everything Luminara actually had on 2026-12-04.
const LUMINARA_SHAPED = [
  cv("WLocation ID", "wlocation_id", "L1"),
  cv("WWebhook Secret", "wwebhook_secret", "s3cret"),
  cv("WAdmin Secret", "wadmin_secret", "adm1n"),
  cv("WCurrency", "wcurrency", "USD"),
  cv("WLocale", "wlocale", "es-ES"),
  cv("WCleaning Fee", "wcleaning_fee", "69"),
  cv("WOwner Revenue Split", "wowner_revenue_split", "0.85"),
  cv("WBrand Name", "wbrand_name", "Luminara"),
];

// ---- 1. THE GAP: a fully provisioned account with no policy -------------
{
  const out = buildTenantFromCustomValues(LUMINARA_SHAPED, "pit", null);
  assert.strictEqual(out.missingRequired.length, 1);
  assert.strictEqual(out.missingRequired[0].fieldKey, "wcancellation_policy");
  assert.match(out.missingRequired[0].consequence, /100% refund/,
    "and it says what it costs, not just that a field is absent");
  assert.strictEqual(out.tenant.cancellationPolicy, undefined,
    "the tenant really has no policy -- this is not a cosmetic warning");
  console.log("1) An account with every other W* value and no policy is flagged");
}

// ---- 2. it must not fire on fields that are legitimately absent --------
// Most W* values are optional: not every client has experiences or add-ons. A
// guard that flagged those would block real provisioning and get switched off.
{
  const out = buildTenantFromCustomValues(LUMINARA_SHAPED, "pit", null);
  const flagged = out.missingRequired.map((m) => m.fieldKey);
  for (const optional of ["wcleaning_fee", "wmanager", "wproperty_owner",
                          "wpaypal_client_id", "wghl_reschedule_url"]) {
    assert.ok(!flagged.includes(optional), `${optional} is optional and must not be required`);
  }
  assert.strictEqual(flagged.length, 1, "exactly one required field, so the list cannot creep unnoticed");
  console.log("2) Optional values are not flagged -- the list is one field, not a wishlist");
}

// ---- 3. PRESENT BUT BLANK is not missing -------------------------------
// The distinction the whole guard turns on. A blank policy is a real
// instruction (FIELD_MAP marks it blankIsMeaningful): refund everything,
// always. Reading it as "missing" would block an account that has deliberately
// cleared its terms -- and worse, invite someone to "fix" it by setting one.
{
  const withBlank = [...LUMINARA_SHAPED, cv("WCancellation Policy", "wcancellation_policy", "")];
  const out = buildTenantFromCustomValues(withBlank, "pit", null);
  assert.deepStrictEqual(out.missingRequired, [], "blank is present, and present is not missing");
  // Compared field by field, not against parseCancellationPolicy("") whole:
  // the builder deletes `unparsed` once it has reported it, so the stored
  // policy is deliberately not identical to a fresh parse.
  const stored = out.tenant.cancellationPolicy;
  assert.deepStrictEqual(stored.tiers, [], "no tiers, which is what blank means");
  assert.strictEqual(stored.checkedInChargePct, 0);
  assert.strictEqual(stored.grace, null);
  assert.ok(stored, "and it IS stored -- the field exists, holding the empty policy");
  console.log("3) A deliberately blank policy is present, not missing");
}

// ---- 4. a real policy clears the guard --------------------------------
// Re-expressed 2026-12-04: this case used to assert that the preset arrived
// carrying a mid-term band. Presets no longer ship bands (Yari's decision --
// DR law has no mid-term category), so the band assertion was inverted rather
// than deleted. What the case is actually for is unchanged: a configured
// policy clears the guard, and it expands into something usable.
{
  const ok = [...LUMINARA_SHAPED, cv("WCancellation Policy", "wcancellation_policy", "moderate")];
  const out = buildTenantFromCustomValues(ok, "pit", null);
  const pol = out.tenant.cancellationPolicy;
  assert.deepStrictEqual(out.missingRequired, []);
  assert.ok(pol.tiers.length > 0, "the name expanded into a real short-stay ladder");
  assert.strictEqual(pol.checkedInChargePct, 1, "and check-in still charges in full");
  assert.ok(!pol.bands || Object.keys(pol.bands).length === 0,
    "and it brought NO bands -- a preset prices short stays only");
  console.log("4) A configured preset clears the guard and prices short stays only");
}

// ---- 4b. a client's OWN band line still reaches the pricing -------------
// The mechanic has to stay reachable, or "the client decides past 90 nights"
// is not a decision they can express. This is the case that proves removing
// the preset defaults did not remove the capability.
{
  const sentence = "grace 24h/7d, 5d 1n+50%, check-in 100% | longterm 90n+: spent+20%";
  const own = [...LUMINARA_SHAPED, cv("WCancellation Policy", "wcancellation_policy", sentence)];
  const out = buildTenantFromCustomValues(own, "pit", null);
  const pol = out.tenant.cancellationPolicy;
  assert.deepStrictEqual(out.missingRequired, []);
  assert.ok(pol.bands && pol.bands.longterm, "the account's own long-stay band parsed");
  assert.deepStrictEqual(pol.unparsed ?? [], [], "and nothing in the sentence was unreadable");
  console.log("4b) A client's own band line still parses and prices");
}

// ---- the endpoint ------------------------------------------------------

const env = {
  TENANTS: {
    store: new Map(),
    async get(k, opts) { const v = this.store.get(k); return v ? (opts?.type === "json" ? JSON.parse(v) : v) : null; },
    async put(k, v) { this.store.set(k, v); },
  },
  ADMIN_SECRET: "letmein",
};
// POST writes, GET is the dry run (provision.js: isWrite = method === "POST").
const call = (qs, customValues, method = "POST") => {
  // fetchCustomValues is the only network call; stub global fetch to return
  // exactly what GHL would, so the guard is tested through the real handler.
  globalThis.fetch = async () => new Response(JSON.stringify({ customValues }), { status: 200 });
  return handleProvisionTenant(new Request(
    `https://w.example/admin/provision-tenant?${qs}`,
    { method, headers: { "x-admin-secret": "letmein" } }), env);
};

// ---- 5. the write is REFUSED, and says how to fix it ------------------
{
  const res = await call("locationId=L1&ghlPit=pit", LUMINARA_SHAPED);
  const body = await res.json();
  assert.strictEqual(res.status, 422, `refused, got ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  assert.match(body.error, /Refusing to provision L1/);
  assert.strictEqual(body.missingRequired[0].fieldKey, "wcancellation_policy");
  assert.match(body.howToFix, /Custom Values/, "and names where to go and set it");
  assert.strictEqual(env.TENANTS.store.size, 0, "and nothing was written");
  console.log("5) The write is refused with a 422, and no tenant is written");
}

// ---- 6. &force must NOT wave it through -------------------------------
// force answers a different question -- "a tenant already exists, merge into
// it" -- and a routine re-run of an existing account passes it as a matter of
// course. Sharing one flag would let the guard be bypassed by habit.
{
  env.TENANTS.store.set("L1", JSON.stringify({ ghlPit: "old" }));
  const res = await call("locationId=L1&ghlPit=pit&force=true", LUMINARA_SHAPED);
  assert.strictEqual(res.status, 422, "force does not answer this question");
  assert.strictEqual(env.TENANTS.store.get("L1"), JSON.stringify({ ghlPit: "old" }),
    "and the existing tenant is untouched");
  env.TENANTS.store.clear();
  console.log("6) &force does not bypass the guard");
}

// ---- 7. the deliberate override works, and still says so -------------
{
  const res = await call(
    "locationId=L1&ghlPit=pit&allowMissingRequired=true", LUMINARA_SHAPED);
  const body = await res.json();
  assert.strictEqual(res.status, 200, `expected a write, got ${res.status}`);
  assert.strictEqual(env.TENANTS.store.size, 1, "the account is provisioned");
  assert.ok(body.warnings.some((w) => /REQUIRED custom value wcancellation_policy is ABSENT/.test(w)),
    "and the override is recorded in the response, not silently accepted");
  env.TENANTS.store.clear();
  console.log("7) The override provisions the account AND reports what was overridden");
}

// ---- 8. a dry run reports it and never blocks ------------------------
// It exists to be looked at before writing, so it must still produce the plan.
{
  const res = await call("locationId=L1&ghlPit=pit", LUMINARA_SHAPED, "GET");
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.dryRun, true);
  assert.ok(body.wouldWrite, "the plan is still produced");
  assert.strictEqual(body.missingRequired[0].fieldKey, "wcancellation_policy");
  assert.ok(body.warnings.some((w) => /ABSENT/.test(w)));
  assert.strictEqual(env.TENANTS.store.size, 0);
  console.log("8) A dry run reports the gap and still plans the write");
}

// ---- 9. and a complete account provisions normally -------------------
// The guard has to be invisible when the account is right.
{
  const ok = [...LUMINARA_SHAPED, cv("WCancellation Policy", "wcancellation_policy", "moderate")];
  const res = await call("locationId=L1&ghlPit=pit", ok);
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.missingRequired, undefined, "absent from the response when there is nothing to say");
  assert.ok(!body.warnings.some((w) => /ABSENT/.test(w)));
  assert.strictEqual(env.TENANTS.store.size, 1);
  console.log("9) A complete account provisions with the guard silent");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " an account cannot be provisioned without cancellation terms by accident.");
