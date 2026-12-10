// Resolve the sub-account GHL SaaS just created for a buyer, so "Client Location
// ID" fills itself in instead of being pasted by hand.
//
// Called synchronously by the HOMS workflow "Payment Link Completed" as a custom
// webhook with saveResponse, so the next step can read the id back out.
//
// WHY IT FAILS CLOSED
//
// Yari, 2026-12-10: "since we aren't creating a duplicate account for any client
// it should be [unique]". For clients that holds -- one client, one account, one
// email. The case it does not hold for is Yari's own address, which is on four
// sub-accounts going back to 2024, and hers is the email most likely to run
// through here first, because testing the flow means buying a plan.
//
// So the guard is not for duplicate clients. It is for the normal case being
// tested by someone who already owns accounts. It costs nothing when email IS
// unique: one match, recent, unregistered, returned. It only fires otherwise.
//
// A wrong answer here is not a failed lookup -- it is a real client's contact
// carrying someone else's locationId, with provisioning then pointed at that
// someone else's account. Refusing is always cheaper than guessing.

import { searchLocationsByEmail, setContactCustomField } from "./ghl.js";
import { requireResolve } from "./auth.js";

// SaaS creates the account during checkout, so the real gap is seconds. An hour
// is slack for a retry or a slow workflow, not an expectation.
const DEFAULT_MAX_AGE_MINUTES = 60;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export async function handleResolveLocation(request, env) {
  const denied = await requireResolve(request, env);
  if (denied) return denied;

  if (!env.GHL_AGENCY) {
    return json({ error: "server_misconfigured", detail: "GHL_AGENCY secret is not set" }, 500);
  }
  if (!env.GHL_COMPANY_ID) {
    return json({ error: "server_misconfigured", detail: "GHL_COMPANY_ID var is not set" }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request", detail: "Body must be JSON" }, 400);
  }

  const email = String(body?.email ?? "").trim().toLowerCase();
  if (!email) return json({ error: "bad_request", detail: "email is required" }, 400);

  const asked = Number(body?.maxAgeMinutes);
  const maxAgeMinutes = Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_MAX_AGE_MINUTES;

  let locations;
  try {
    locations = await searchLocationsByEmail(env.GHL_AGENCY, env.GHL_COMPANY_ID, email);
  } catch (err) {
    return json(
      { error: "ghl_search_failed", status: err?.status ?? null, detail: err?.message ?? "Search failed" },
      502,
    );
  }

  // GHL matches server-side, but be explicit: a loose match on their end must
  // not widen the candidate set.
  const sameEmail = locations.filter(
    (l) => String(l?.email ?? "").trim().toLowerCase() === email,
  );

  const cutoff = Date.now() - maxAgeMinutes * 60_000;
  const candidates = [];
  for (const loc of sameEmail) {
    const addedAt = Date.parse(loc?.dateAdded ?? "");
    // No parseable dateAdded means it cannot be SHOWN to be new. Drop it.
    if (!Number.isFinite(addedAt) || addedAt < cutoff) continue;
    // Already registered means already known, so it is not the new one.
    if (await env.DASHBOARD_TENANTS.get(loc.id)) continue;
    candidates.push({ id: loc.id, name: loc.name ?? null, dateAdded: loc.dateAdded ?? null, addedAt });
  }

  if (candidates.length === 0) {
    return json(
      {
        error: "no_recent_location",
        email,
        maxAgeMinutes,
        matchedEmail: sameEmail.length,
        detail: sameEmail.length
          ? "Accounts carry this email, but none was created inside the window and still unregistered."
          : "No sub-account under this agency carries this email.",
      },
      404,
    );
  }

  if (candidates.length > 1) {
    candidates.sort((a, b) => b.addedAt - a.addedAt);
    return json(
      {
        error: "ambiguous",
        email,
        maxAgeMinutes,
        candidates: candidates.map(({ addedAt, ...rest }) => rest),
        detail: "More than one new sub-account carries this email. Refusing to guess.",
      },
      409,
    );
  }

  const { addedAt, ...only } = candidates[0];
  const found = { locationId: only.id, name: only.name, dateAdded: only.dateAdded, email };

  // Write the id ourselves rather than handing it back for GHL to map.
  //
  // GHL builds a webhook response mapping from ONE captured sample, and the
  // sample it would capture is a 404: at the moment anyone runs a builder test
  // there is no newly-created account to find. A mapping learned from the error
  // shape would never carry locationId, and would fail silently in production.
  //
  // Writing it here removes the mapping, the second workflow and the premium
  // inbound-webhook charge in one go. The contact lives in HOMS, so this uses
  // the HOMS token -- not a client PIT, which would not exist yet anyway.
  const contactId = String(body?.contactId ?? "").trim();
  if (!contactId) return json({ ...found, written: false, writeSkipped: "no_contact_id" });

  if (!env.GHL_PIT_HOMS) {
    return json({ ...found, written: false, writeSkipped: "no_homs_pit" });
  }
  if (!env.CLIENT_LOCATION_ID_FIELD) {
    return json({ ...found, written: false, writeSkipped: "no_field_id" });
  }

  try {
    await setContactCustomField(env.GHL_PIT_HOMS, contactId, env.CLIENT_LOCATION_ID_FIELD, only.id);
  } catch (err) {
    // The lookup worked and the write did not. Report that as a failure -- a 200
    // carrying written:false is exactly how a broken write passes for a good one.
    return json(
      {
        error: "write_failed",
        ...found,
        contactId,
        status: err?.status ?? null,
        detail: err?.message ?? "Write failed",
      },
      502,
    );
  }

  return json({ ...found, contactId, written: true });
}
