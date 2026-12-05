// The policy names a client reads when choosing how their own refunds work.
// Run: node test-policy-labels.mjs
//
// Confirmed by Yari 2026-12-03: Spanish hers, English confirmed the same day.
// Per-locale pairs, because the site has an ES/EN toggle.
//
// What these tests are really protecting: the names are DISPLAY ONLY. The keys,
// the stored sentences and every workbook already filled in are untouched. A
// rename that reached the keys would orphan every configured account, and a
// rename that broke the old aliases would move a client's correctly chosen
// policy to needs_review without telling anyone.
import assert from "node:assert";

const { POLICY_LABELS, POLICY_ALIASES, policyLabel, airbnbPolicyKey,
        AIRBNB_POLICIES, parseCancellationPolicy } = await import("./src/policy.js");

const POLICY_KEYS = ["flexible", "moderate", "limited", "firm", "strict"];
// One band kind since 2026-12-04: the mid-term kind was removed, so there is
// no "Mensual"/"Monthly" label to carry either.
const BAND_KEYS = ["longterm"];

// ---- 1. both locales name the same things -------------------------------
// A key present in one locale and missing in the other shows a client a raw
// key -- "longterm" -- in whichever language was forgotten.
{
  assert.deepStrictEqual(
    Object.keys(POLICY_LABELS.es).sort(), Object.keys(POLICY_LABELS.en).sort(),
    "the two locales have to cover exactly the same set");
  for (const k of POLICY_KEYS.concat(BAND_KEYS)) {
    assert.ok(POLICY_LABELS.es[k], k + " has no Spanish name");
    assert.ok(POLICY_LABELS.en[k], k + " has no English name");
  }
  console.log("1) Five policies and two bands, named in both locales");
}

// ---- 2. the exact words she approved ------------------------------------
// Written out rather than derived, so changing one is a visible edit to a test
// and not a quiet change to what a client is told.
{
  assert.deepStrictEqual(POLICY_LABELS.es, {
    flexible: "Abierta", moderate: "Equilibrada", limited: "Compartida",
    firm: "Protegida", strict: "Fija", longterm: "Largo plazo",
  });
  assert.deepStrictEqual(POLICY_LABELS.en, {
    flexible: "Open", moderate: "Balanced", limited: "Shared",
    firm: "Protected", strict: "Fixed", longterm: "Long stay",
  });
  console.log("2) The approved wording, pinned exactly");
}

// ---- 3. no locale is half-translated -----------------------------------
// The standing rule is that a name picks one language. The failure this guards
// is the ordinary one: a label copied across and left untranslated.
{
  const es = Object.values(POLICY_LABELS.es);
  const en = Object.values(POLICY_LABELS.en);
  for (const label of es) {
    assert.ok(!en.includes(label), label + " appears in both locales -- one of them is untranslated");
  }
  console.log("3) Neither locale carries the other one's words");
}

// ---- 4. THE POINT: the keys did not move -------------------------------
// Every stored policy, every preset and every workbook answer is keyed by these
// five words. If a label ever becomes a key, every configured account loses its
// policy at once.
{
  assert.deepStrictEqual(Object.keys(AIRBNB_POLICIES).sort(), POLICY_KEYS.slice().sort(),
    "AIRBNB_POLICIES is still keyed by the original five");
  for (const label of Object.values(POLICY_LABELS.es).concat(Object.values(POLICY_LABELS.en))) {
    assert.strictEqual(AIRBNB_POLICIES[label.toLowerCase()], undefined,
      label + " must be a label, never a key");
  }
  console.log("4) The keys are unchanged -- the labels are not keys");
}

// ---- 5. the new names are accepted as answers ------------------------
{
  for (const [answer, key] of Object.entries({
    Abierta: "flexible", Open: "flexible",
    Equilibrada: "moderate", Balanced: "moderate",
    Compartida: "limited", Shared: "limited",
    Protegida: "firm", Protected: "firm",
    Fija: "strict", Fixed: "strict",
  })) {
    assert.strictEqual(airbnbPolicyKey(answer), key, answer + " has to resolve to " + key);
  }
  // And through the parser, not only the resolver: the new name has to produce
  // the same rules as the old one, not merely map to the same string.
  assert.deepStrictEqual(parseCancellationPolicy("Abierta"), parseCancellationPolicy("Flexible"),
    "Abierta and Flexible are one policy with two names");
  console.log("5) Every approved name resolves, and parses to the same rules");
}

// ---- 6. and the old names STILL do ----------------------------------
// This is the half that costs real money if it breaks: these are the words in
// the workbooks clients have already filled in.
{
  for (const [answer, key] of Object.entries({
    Flexible: "flexible", Moderate: "moderate", Moderada: "moderate",
    Limited: "limited", Limitada: "limited", Firm: "firm", Firme: "firm",
    Strict: "strict", Estricta: "strict",
  })) {
    assert.strictEqual(airbnbPolicyKey(answer), key,
      answer + " is in workbooks already filled in and must keep resolving");
  }
  assert.strictEqual(airbnbPolicyKey("Moderada (5 dias)"), "moderate",
    "a client note in brackets is still that client note, not a different answer");
  console.log("6) Every legacy name still resolves, brackets and accents included");
}

// ---- 7. a band label is not a policy name --------------------------
// "Mensual" and "Largo plazo" name a STAY LENGTH, decided by the number of
// nights. Resolving either to a short-stay policy would price a 120-night
// booking on weekend terms.
{
  for (const notAPolicy of ["Mensual", "Monthly", "Largo plazo", "Long stay", "midterm", "longterm"]) {
    assert.strictEqual(airbnbPolicyKey(notAPolicy), null,
      notAPolicy + " is a band, not a policy anyone can choose");
    assert.strictEqual(POLICY_ALIASES[notAPolicy.toLowerCase()], undefined);
  }
  console.log("7) Band names resolve to no policy at all");
}

// ---- 8. the lookup never shows a client a raw key ------------------
{
  assert.strictEqual(policyLabel("firm", "es"), "Protegida");
  assert.strictEqual(policyLabel("firm", "en"), "Protected");
  assert.strictEqual(policyLabel("firm"), "Protected", "English is the default");
  assert.strictEqual(policyLabel("firm", "es-DO"), "Protegida", "a regional tag still finds Spanish");
  assert.strictEqual(policyLabel("firm", "fr"), "Protected", "an unknown locale falls back, it does not fail");
  assert.strictEqual(policyLabel("tiered_legacy", "es"), null,
    "an unnamed policy returns nothing, so the caller shows nothing rather than a key");
  assert.strictEqual(policyLabel(undefined), null);
  console.log("8) Lookup falls back to English and returns null rather than a key");
}

console.log(String.fromCharCode(10) + "PASS " + String.fromCharCode(8212) +
  " the approved names are display only: keys unchanged, old answers still resolve.");
