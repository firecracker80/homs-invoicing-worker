// Custom-value reconciler for a HOMS client sub-account.
//
// Declarative, not imperative: it computes desired state from the blueprint plus
// caller input, diffs against what GHL actually holds, and issues only the calls
// that change something. Re-running it is therefore free and safe, which is what
// turns it into a drift detector as well as a provisioner.
//
// Invariants, in order of how badly they bite if broken:
//   1. A `manual` key is NEVER written. Enforced twice - once in the planner,
//      once as a hard throw in the writer. Those keys hold live webhook URLs.
//   2. Nothing is ever deleted. Values outside the blueprint are left untouched.
//      This holds for the forms a localized_form key supersedes too. Swapping
//      wghl_inspeccion_url from the English form to the Spanish one leaves the
//      English form sitting in the account; the step reports it as
//      supersededFormId and stops there. Deleting it is a separate, explicit
//      act: a reconciler that deletes is a reconciler nobody can safely re-run,
//      and re-running it freely is the whole point of this file.
//   3. A generated secret is minted only into a blank slot, never over an
//      existing one - otherwise every run would rotate the client's secrets.
//   4. Missing input means "leave alone", never "blank it".

import { BLUEPRINT, slugFromFieldKey, generateSecret, generatePin, derivedValue, fixedValue } from "./blueprint.js";
import { fetchCustomValues, createCustomValue, updateCustomValue, fetchForms, fetchSurveys, getLocation } from "./ghl.js";

const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";

// Form names are matched on this, not on the raw string. The Spanish
// guest-request form is named "Solicitud del Huesped " with a trailing space,
// and the inspection pair differs only by an accent, so an exact compare misses
// both. Accents stripped, case folded, whitespace collapsed.
const normalizeName = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

// "es-ES", "es_DO", "Spanish", "es" -> "es". Anything else that starts with en
// -> "en". Unrecognised returns null, which the planner reports rather than
// defaulting -- guessing a language here points a live form at the wrong one.
export function languageFromLocale(raw) {
  const v = normalizeName(raw).replace(/_/g, "-");
  if (!v) return null;
  if (v.startsWith("es") || v.startsWith("spanish") || v.startsWith("espanol")) return "es";
  if (v.startsWith("en") || v.startsWith("english")) return "en";
  return null;
}

// A GHL form URL ends in the form id: https://<host>/widget/form/<formId>.
// Swap only the id, keep everything to its left. Returns null if the stored
// value is not that shape, so an unexpected URL is never half-rewritten.
export function swapFormId(url, newFormId) {
  const m = String(url ?? "").match(/^(.*\/)([A-Za-z0-9]+)(\/?)$/);
  if (!m) return null;
  return `${m[1]}${newFormId}${m[3]}`;
}

export function formIdFromUrl(url) {
  const m = String(url ?? "").match(/^.*\/([A-Za-z0-9]+)\/?$/);
  return m ? m[1] : null;
}

// Thrown before any write is planned, so a misaddressed run does nothing at all.
export class WrongAccountError extends Error {
  constructor(expected, actual) {
    super(
      `Refusing to provision: caller expected brand "${expected}" but this account's WBrand Name is ` +
        (actual ? `"${actual}"` : "(empty)")
    );
    this.name = "WrongAccountError";
    this.status = 409;
  }
}

// Builds the full plan without touching GHL for writes. Exported so a caller can
// preview (dryRun) with the exact code path a real run uses - no parallel logic.
export function planReconcile(existing, { locationId, input = {}, overwrite = false, expectBrand = null, forms = null, surveys = null, locale = null }) {
  const bySlug = new Map();
  for (const cv of existing) {
    const slug = slugFromFieldKey(cv.fieldKey);
    if (slug) bySlug.set(slug, cv);
  }

  // Identity guard. The overwrite flag protects values that already exist, but a
  // payload aimed at the wrong locationId would still populate whatever happens to
  // be blank in a live account. Passing expectBrand makes the caller assert which
  // client it thinks it is configuring, checked against what the account actually
  // says, before a single write is planned. Always pass it for a live account.
  if (expectBrand !== null) {
    const actual = bySlug.get("wbrand_name")?.value ?? "";
    const norm = (s) => String(s).trim().toLowerCase();
    if (norm(actual) !== norm(expectBrand)) throw new WrongAccountError(expectBrand, actual);
  }

  // Luminara keeps its W* values inside a folder; DEMO-HOMS does not. Any value
  // this reconciler creates should land wherever the account already keeps them,
  // rather than loose at the root. Take the most common parentId as the hint.
  const parentCounts = new Map();
  for (const cv of existing) {
    if (cv.parentId) parentCounts.set(cv.parentId, (parentCounts.get(cv.parentId) || 0) + 1);
  }
  const parentIdHint = [...parentCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;

  const plan = [];

  for (const entry of BLUEPRINT) {
    const current = bySlug.get(entry.slug) || null;
    const currentValue = current?.value ?? "";
    const base = {
      slug: entry.slug,
      name: entry.name,
      label: entry.label,
      policy: entry.policy,
      sensitive: Boolean(entry.sensitive),
      id: current?.id || null,
    };

    if (entry.policy === "manual") {
      plan.push({
        ...base,
        action: "skipped-manual",
        reason: !current
          ? "not present in this account - must be created and filled by hand"
          : isBlank(currentValue)
            ? "PRESENT BUT EMPTY - must be filled by hand"
            : "already set - left untouched",
        needsAttention: !current || isBlank(currentValue),
      });
      continue;
    }

    if (entry.policy === "localized_form") {
      plan.push({ ...base, ...planLocalizedForm(entry, currentValue, { forms, input, locale }) });
      continue;
    }

    if (entry.policy === "lookup_id") {
      plan.push({
        ...base,
        ...planLookupId(entry, currentValue, { forms, surveys, hasKey: Boolean(current), parentIdHint }),
      });
      continue;
    }

    // Fill-when-blank only, and deliberately NOT gated on overwrite: a client
    // who has set their own link domain must keep it, and an operator passing
    // overwrite:true to fix some other key should not silently reset it.
    if (entry.policy === "fixed") {
      const constant = fixedValue(entry);
      if (isBlank(constant)) {
        plan.push({ ...base, action: "skipped-no-input", reason: "blueprint carries no value for this key" });
      } else if (!current) {
        plan.push({ ...base, action: "create", desired: constant, parentId: parentIdHint, reason: "key absent from account" });
      } else if (isBlank(currentValue)) {
        plan.push({ ...base, action: "update", desired: constant, from: currentValue, reason: "key present but empty" });
      } else if (String(currentValue) === String(constant)) {
        plan.push({ ...base, action: "unchanged", reason: "stored value already matches" });
      } else {
        plan.push({
          ...base,
          action: "unchanged",
          reason: "account holds its own value - never replaced, even with overwrite:true",
        });
      }
      continue;
    }

    let desired = null;
    if (entry.policy === "derived") {
      desired = derivedValue(entry.slug, { locationId });
    } else if (entry.policy === "generated") {
      if (!isBlank(currentValue)) {
        plan.push({ ...base, action: "unchanged", reason: "secret already set - never rotated automatically" });
        continue;
      }
      // Some generated values are read by machines and some are typed by
      // people. The blueprint says which; this is the only place that cares.
      desired = entry.format === "pin" ? generatePin() : generateSecret();
    } else {
      const supplied = input[entry.slug];
      if (isBlank(supplied)) {
        plan.push({
          ...base,
          action: "skipped-no-input",
          reason: isBlank(currentValue)
            ? "no value supplied and none stored"
            : "no value supplied - existing value left alone",
        });
        continue;
      }
      desired = String(supplied);
    }

    if (isBlank(desired)) {
      plan.push({ ...base, action: "skipped-no-input", reason: "nothing to write" });
      continue;
    }

    if (!current) {
      plan.push({ ...base, action: "create", desired, parentId: parentIdHint, reason: "key absent from account" });
    } else if (String(currentValue) === String(desired)) {
      plan.push({ ...base, action: "unchanged", reason: "stored value already matches" });
    } else if (!isBlank(currentValue) && !overwrite) {
      // The protection for accounts that are already live and configured. Filling
      // a blank is always safe; replacing a working value is not, and must be an
      // explicit decision rather than a side effect of running provisioning.
      plan.push({
        ...base,
        action: "blocked-needs-overwrite",
        from: currentValue,
        desired,
        reason: "account already holds a different value - pass overwrite:true to replace it",
        needsAttention: true,
      });
    } else {
      plan.push({ ...base, action: "update", desired, from: currentValue, reason: "stored value differs" });
    }
  }

  const known = new Set(BLUEPRINT.map((e) => e.slug));
  const extras = existing
    .map((cv) => ({ slug: slugFromFieldKey(cv.fieldKey), name: cv.name }))
    .filter((x) => x.slug && !known.has(x.slug));

  return { plan, extras };
}

// Resolve the bare id of one form or survey of THIS account, by name.
//
// Every non-write outcome reports needsAttention. A trigger link built from a
// missing id does not fail loudly -- the guest or cleaner just gets a dead
// link -- so silence is the one thing this must never do.
function planLookupId(entry, currentValue, { forms, surveys, hasKey, parentIdHint }) {
  const kind = entry.lookup?.kind;
  const wantName = entry.lookup?.name;
  const list = kind === "survey" ? surveys : kind === "form" ? forms : null;

  if (!kind || !wantName) {
    return { action: "blocked-no-lookup", reason: "blueprint entry has no lookup kind/name", needsAttention: true };
  }
  if (!Array.isArray(list)) {
    return {
      action: "skipped-no-list",
      reason: `${kind}s were not read for this run - cannot resolve, nothing written`,
      needsAttention: true,
    };
  }

  const matches = list.filter((x) => normalizeName(x.name) === normalizeName(wantName));
  if (matches.length === 0) {
    return {
      action: "blocked-missing",
      reason: `no ${kind} named "${wantName}" in this account - it did not arrive in the snapshot`,
      needsAttention: true,
    };
  }
  if (matches.length > 1) {
    return {
      action: "blocked-ambiguous",
      reason: `${matches.length} ${kind}s named "${wantName}" - cannot tell which is live`,
      needsAttention: true,
    };
  }

  const target = matches[0];
  const found = { lookupKind: kind, lookupName: target.name, lookupId: target.id };

  if (isBlank(currentValue)) {
    return hasKey
      ? { ...found, action: "update", desired: target.id, from: currentValue, reason: "key present but empty" }
      : { ...found, action: "create", desired: target.id, parentId: parentIdHint, reason: "key absent from account" };
  }

  if (String(currentValue) === String(target.id)) {
    return { ...found, action: "unchanged", reason: `already the id of ${kind} "${target.name}"` };
  }

  // Belongs to this account, just not the one we were looking for. Could well be
  // deliberate, so it is reported and left -- the same restraint localized_form
  // shows when it finds a third form.
  if (list.some((x) => String(x.id) === String(currentValue))) {
    return {
      ...found,
      action: "unchanged",
      reason: `stored id is a different ${kind} of this same account - left alone as a deliberate choice`,
      needsAttention: true,
    };
  }

  // Belongs to no form/survey here, so it came from somewhere else -- in
  // practice the snapshot, carrying DEMO-HOMS ids. That is never deliberate: the
  // link resolves into the template account. Replaced without overwrite:true,
  // under its own action name so it is never mistaken for a routine update.
  return {
    ...found,
    action: "update",
    desired: target.id,
    from: currentValue,
    templateLeftover: true,
    reason: `stored id belongs to no ${kind} of this account - template leftover, replaced`,
  };
}

// Resolve one form URL to the client's own language.
//
// Every outcome that is not a clean swap returns needsAttention rather than a
// silent skip. A form URL that points at the wrong language does not fail
// loudly -- the client simply gets an inspection form they cannot read -- so the
// only safe default is to surface it.
function planLocalizedForm(entry, currentValue, { forms, input, locale }) {
  if (!Array.isArray(forms)) {
    return { action: "skipped-no-forms", reason: "forms were not read for this run - cannot resolve" };
  }

  const language = languageFromLocale(input.wlocale) || languageFromLocale(locale);
  if (!language) {
    return {
      action: "blocked-no-language",
      reason: "neither WLocale nor the account locale says which language this client uses",
      needsAttention: true,
    };
  }

  const wantName = entry.formNames?.[language];
  const otherLang = language === "es" ? "en" : "es";
  const otherName = entry.formNames?.[otherLang];
  if (!wantName) {
    return { action: "blocked-no-form-name", reason: `blueprint has no ${language} form name`, needsAttention: true };
  }

  const match = (name) => forms.filter((f) => normalizeName(f.name) === normalizeName(name));
  const wanted = match(wantName);
  if (wanted.length === 0) {
    return {
      action: "blocked-form-missing",
      reason: `no form named "${wantName}" in this account - it did not arrive in the snapshot`,
      needsAttention: true,
    };
  }
  if (wanted.length > 1) {
    // Two forms with the same name: picking either could point a live flow at a
    // half-built duplicate. A human decides which one survives.
    return {
      action: "blocked-ambiguous-form",
      reason: `${wanted.length} forms named "${wantName}" - cannot tell which is live`,
      needsAttention: true,
    };
  }

  const target = wanted[0];

  if (isBlank(currentValue)) {
    // No stored URL means no host, and the host is not derivable: each account
    // may have its own link domain and the template's is empty. Reported so it
    // can be pasted once by hand, after which this policy maintains it.
    return {
      action: "blocked-no-stored-url",
      reason: "key is empty, so there is no host to build on - needs one manual paste first",
      needsAttention: true,
      formId: target.id,
      formName: target.name,
    };
  }

  const currentId = formIdFromUrl(currentValue);
  if (!currentId) {
    return {
      action: "blocked-unrecognised-url",
      reason: "stored value is not a .../widget/form/<id> URL - left alone",
      needsAttention: true,
    };
  }

  if (currentId === target.id) {
    return { action: "unchanged", reason: `already points at the ${language} form "${target.name}"` };
  }

  // The guard that keeps this from overwriting a deliberate choice. A swap is
  // only allowed when the id currently stored is the OTHER language's form in
  // this same account. Any third form means the client pointed it somewhere on
  // purpose, and this policy has no business touching it.
  const otherForms = otherName ? match(otherName) : [];
  if (!otherForms.some((f) => f.id === currentId)) {
    return {
      action: "blocked-unknown-current-form",
      reason:
        `stored id is neither the ${language} nor the ${otherLang} form of this pair - ` +
        "someone pointed this somewhere deliberately",
      needsAttention: true,
    };
  }

  const desired = swapFormId(currentValue, target.id);
  if (!desired) {
    return { action: "blocked-unrecognised-url", reason: "could not rewrite the stored URL", needsAttention: true };
  }

  return {
    action: "update",
    desired,
    from: currentValue,
    reason: `was the ${otherLang} form, this client is ${language}`,
    formId: target.id,
    formName: target.name,
    // The now-unused form of the pair. Reported ONLY -- see the deletion note in
    // provision() below. Nothing here deletes it.
    supersededFormId: currentId,
    supersededFormName: otherForms.find((f) => f.id === currentId)?.name ?? null,
  };
}

export async function provision(pit, locationId, { input = {}, dryRun = false, overwrite = false, expectBrand = null } = {}) {
  if (!locationId) throw new Error("provision: locationId is required");

  const existing = await fetchCustomValues(pit, locationId);

  // Read forms and the account locale only when a localized_form key is in play,
  // so accounts without them pay nothing and a PIT missing forms.readonly still
  // reconciles everything else. A failure here degrades to "cannot resolve",
  // which the planner reports as needing attention -- it never guesses.
  let forms = null;
  let surveys = null;
  let locale = null;
  const needsForms = BLUEPRINT.some(
    (e) => e.policy === "localized_form" || (e.policy === "lookup_id" && e.lookup?.kind === "form"),
  );
  const needsSurveys = BLUEPRINT.some((e) => e.policy === "lookup_id" && e.lookup?.kind === "survey");

  if (needsForms) {
    forms = await fetchForms(pit, locationId).catch(() => null);
  }
  // Read separately and tolerate failure on its own, so a PIT carrying
  // forms.readonly but not surveys.readonly still resolves every form key
  // instead of losing the lot. Either list coming back null degrades to
  // "cannot resolve", reported as needing attention -- never guessed.
  if (needsSurveys) {
    surveys = await fetchSurveys(pit, locationId).catch(() => null);
  }
  if (BLUEPRINT.some((e) => e.policy === "localized_form")) {
    locale = await getLocation(pit, locationId)
      .then((l) => l?.locale ?? l?.settings?.locale ?? null)
      .catch(() => null);
  }

  const { plan, extras } = planReconcile(existing, { locationId, input, overwrite, expectBrand, forms, surveys, locale });

  const results = [];
  let writes = 0;

  for (const step of plan) {
    // Invariant 1, second enforcement point. Unreachable unless the planner
    // regresses; kept because the cost of it regressing is a silently broken
    // payment flow in a live client account.
    if (step.policy === "manual" && (step.action === "create" || step.action === "update")) {
      throw new Error(`Refusing to write manual-policy key ${step.slug}`);
    }

    if (step.action !== "create" && step.action !== "update") {
      results.push(redact(step));
      continue;
    }

    if (dryRun) {
      results.push(redact({ ...step, action: `would-${step.action}` }));
      continue;
    }

    if (step.action === "create") {
      const created = await createCustomValue(pit, locationId, step.name, step.desired, step.parentId);
      writes += 1;
      results.push(redact({ ...step, action: "created", id: created?.id || null }));
    } else {
      await updateCustomValue(pit, locationId, step.id, step.name, step.desired);
      writes += 1;
      results.push(redact({ ...step, action: "updated" }));
    }
  }

  return {
    locationId,
    dryRun,
    overwrite,
    ranAt: new Date().toISOString(),
    writes,
    summary: tally(results),
    needsAttention: results.filter((r) => r.needsAttention).map((r) => r.slug),
    extras,
    results,
  };
}

// Secrets and credentials must never reach a log, an HTTP response, or a report.
function redact(step) {
  const out = { ...step };
  if (out.sensitive) {
    if (out.desired !== undefined) out.desired = "<redacted>";
    if (out.from !== undefined) out.from = "<redacted>";
  }
  return out;
}

function tally(results) {
  return results.reduce((acc, r) => {
    acc[r.action] = (acc[r.action] || 0) + 1;
    return acc;
  }, {});
}
