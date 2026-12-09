// index.js (v2) — Cloudflare Worker entry
// POST /booking-created ← GHL Webhook action (after Calcular Reserva)
import { composeBooking } from "./booking-composer.js";
import { splitBookedReservation } from "./multi-listing.js";
import { handleGhlInvoicePaid } from "./payment.js";
import { handleExpenseApproved } from "./expenses.js";
import { handleCancel, handleDepositRefund } from "./cancellation.js";
import { handleReschedule } from "./reschedule.js";
import { resolveDraftInvoiceId, enrichAndSendInvoice, invoiceHasWorkerLines } from "./ghl-invoice.js";

// A "sending" claim younger than this belongs to a run that may still be
// working; an older one whose invoice GHL still shows as a draft died part-way.
const CLAIM_STALE_MS = 2 * 60 * 1000;
import { handleOwnerStatement, handleManagerStatement, handleManagerPL, handleReconcile } from "./reports.js";
import { handleProvisionTenant, handleSetPlan, handleGetPlan } from "./provision.js";
import { handleSeedWebhooks } from "./webhook-seed.js";
import { handleResyncGhl } from "./ledger.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json" }
  });
}

// Normalize the GHL webhook body to the worker's internal shape.
// Accepts both the natural GHL flat form (firstName/lastName, stayTotal,
// contactId, propertyName) and the canonical nested form.
// "$1,420.00" → 1420 ; "420" → 420 ; garbage → NaN
function toMoney(v) {
  if (v == null || v === "") return NaN;
  if (typeof v === "number") return v;
  return Number(String(v).replace(/[^0-9.\-]/g, ""));
}

// Extract a clean YYYY-MM-DD from datetime strings in every format GHL emits:
// "2026-07-22 15:00:00", "2026-07-22T15:00:00-04:00", "07/22/2026 3:00 PM",
// "Wednesday, July 22, 2026 3:00 PM", "miércoles, 22 de julio de 2026"
const MONTHS = {
  january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,
  september:9,october:10,november:11,december:12,
  enero:1,febrero:2,marzo:3,abril:4,mayo:5,junio:6,julio:7,agosto:8,
  septiembre:9,octubre:10,noviembre:11,diciembre:12
};
function toDateOnly(v) {
  if (v == null) return v;
  const s = String(v).trim();
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  // "July 22, 2026" (optionally prefixed "Wednesday, ")
  const en = s.match(/([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
  if (en && MONTHS[en[1].toLowerCase()])
    return `${en[3]}-${String(MONTHS[en[1].toLowerCase()]).padStart(2, "0")}-${en[2].padStart(2, "0")}`;
  // "22 de julio de 2026"
  const es = s.match(/(\d{1,2})\s+de\s+([A-Za-zéí]+)\s+de\s+(\d{4})/i);
  if (es && MONTHS[es[2].toLowerCase()])
    return `${es[3]}-${String(MONTHS[es[2].toLowerCase()]).padStart(2, "0")}-${es[1].padStart(2, "0")}`;
  // Last resort: let the JS engine try, take UTC date parts
  const d = new Date(s);
  if (!isNaN(d)) return d.toISOString().slice(0, 10);
  return s; // let downstream validation catch anything unparseable
}

function normalizePayload(raw) {
  const p = { ...raw };
  // Nulled, not kept: every fallback in this Worker is written as
  // `webhookValue || tenantConfig`, which only reaches the fallback when the
  // webhook value is falsy. A surviving "{{user.id}}" is truthy, so it wins,
  // and the fallback added on 2026-09-26 for exactly this failure was
  // unreachable whenever the workflow still sent the tag. Proven by probe the
  // same day: send-invoice was called with userId "{{user.id}}".
  for (const k of Object.keys(p)) {
    if (typeof p[k] === "string" && (isBlank(p[k]) || isUnresolvedTag(p[k]))) p[k] = null;
  }
  // Recorded so the cause is visible in the snapshot instead of inferred from
  // an absence -- same reason propertyCodeRejected exists.
  const unresolved = Object.keys(raw).filter((k) => isUnresolvedTag(raw[k]));
  if (unresolved.length) p.unresolvedMergeTags = unresolved;
  // money: GHL sends stayTotal (often formatted: "$420.00")
  if (p.bookingTotal == null && p.stayTotal != null) p.bookingTotal = toMoney(p.stayTotal);
  if (typeof p.bookingTotal === "string") p.bookingTotal = toMoney(p.bookingTotal);
  if (typeof p.nightlyRate === "string") p.nightlyRate = toMoney(p.nightlyRate);
  // dates: rentalBooking.start_time/end_time are datetimes → date-only
  if (p.checkIn) p.checkIn = toDateOnly(p.checkIn);
  if (p.checkOut) p.checkOut = toDateOnly(p.checkOut);
  // guest: flat firstName/lastName/email/phone → nested guest{}
  if (!p.guest) {
    const name = [p.firstName, p.lastName].filter(Boolean).join(" ").trim();
    p.guest = { name: name || p.name || "", email: p.email || "", phone: p.phone || "" };
  }
  // ids: GHL vocabulary → internal vocabulary
  if (!p.ghlContactId && p.contactId) p.ghlContactId = p.contactId;
  if (!p.propertyCode && p.propertyName) p.propertyCode = p.propertyName;

  // A property is not a person. Seen live from 2026-09-17 onward: an inbound
  // webhook mapped the guest's name into the property field, so every booking
  // arrived claiming to be at a property named after its own guest.
  //
  // That value is not merely useless, it is actively harmful. It keys
  // propertyOwnerNames and propertyManagerNames, so owner statements quietly
  // address the account default instead of the property's real owner; and it is
  // sent onward as propertyName in the payment-confirmed, cancellation, deposit
  // and reschedule payloads, which drive guest-facing messages. A guest reading
  // their own name where the property should be is the worst version of this.
  //
  // This is not a guess about what property names look like -- a property may
  // legitimately be called anything. It is an exact match against the guest on
  // THIS booking, which cannot be a coincidence and can only mean the wrong
  // field was mapped. Treated as absent, so the brand name is used instead and
  // the ledger reports no_propertyCode_on_booking rather than hunting for a
  // property named after a person.
  const guestName = String(p.guest?.name ?? "").trim().toLowerCase();
  if (guestName && String(p.propertyCode ?? "").trim().toLowerCase() === guestName) {
    console.error(
      `Booking ${p.bookingId ?? "(no id)"}: propertyCode "${p.propertyCode}" is the guest's own name -- ` +
      "the inbound webhook is mapping the wrong field. Treating the property as unset."
    );
    p.propertyCodeRejected = p.propertyCode;
    p.propertyCode = null;
  }
  if (!p.language && raw.language) p.language = raw.language;
  return p;
}

// Detects GHL's in-editor "Test" fires: the editor cannot resolve merge tags,
// so values arrive as literal "{{...}}" strings — impossible in a real run.
// GHL renders unresolvable merge tags in three known ways depending on context:
// literal "{{tag}}", empty string, or the literal STRING "null".
function isBlank(v) {
  if (v == null) return true;
  const s = String(v).trim().toLowerCase();
  return s === "" || s === "null" || s === "undefined";
}

// A merge tag that arrived unresolved. Not only in the editor: a Rental Booking
// trigger has no user in context, so {{user.id}} comes through as this literal
// on a completely real booking with a real bookingId.
//
// It has to be its own check rather than part of isBlank, because isBlank is
// what decides a value is absent -- and a literal tag is worse than absent. An
// absent value falls through to the tenant fallback; a literal one is truthy,
// wins the fallback, and gets sent to GHL as if it were an id.
const isUnresolvedTag = (v) => typeof v === "string" && /\{\{[^}]*\}\}/.test(v);

function isEditorTest(raw) {
  const keys = ["bookingId", "checkIn", "checkOut", "stayTotal", "bookingTotal", "contactId"];
  // Literal unresolved tags → editor
  if (keys.some(k => typeof raw[k] === "string" && raw[k].includes("{{"))) return true;
  // No usable bookingId → no rentalBooking context → cannot be a real run.
  return isBlank(raw.bookingId);
}

async function handleBookingCreated(request, env) {
  const raw = await request.json();

  // Editor test: return a representative sample so GHL can register the
  // response shape and save the action. No order, no records, no side effects.
  if (isEditorTest(raw)) {
    return json({
      bookingId: "SAMPLE-EDITOR-TEST",
      // null, as every booking now returns: the guest pays the GHL invoice,
      // not a link the Worker generates. Kept in the sample so GHL still
      // registers the field for any mapping already built on it.
      approveUrl: null,
      mode: "enrich",
      invoiceId: "SAMPLE-INVOICE-ID",
      grandTotal: "1037.74",
      rentTotal: "420.00",
      cleaningFee: "0.00",
      processingFee: "58.74",
      depositTotal: "490.00",
      nights: 6,
      nightlyRate: "70.00",
      gateway: "ghl_invoice",
      gatewayRef: "SAMPLE-INVOICE-ID",
      testMode: true
    });
  }

  const payload = normalizePayload(raw);
  // Headers take precedence over body values when present — lets GHL configs
  // carry routing/auth in HEADERS instead of the raw body.
  const headerLoc = request.headers?.get?.("X-Location-Id");
  if (headerLoc) payload.locationId = headerLoc.trim();
  const headerSecret = request.headers?.get?.("X-Webhook-Secret");
  if (headerSecret) payload.secret = headerSecret.trim();

  // Diagnostic echo: show exactly what arrived so GHL execution logs are
  // self-explanatory when a merge tag fails to resolve. (No secrets echoed.)
  const diag = {
    bookingId: payload.bookingId ?? null,
    locationId: payload.locationId ?? null,
    checkIn: payload.checkIn ?? null,
    checkOut: payload.checkOut ?? null,
    stayTotal: payload.stayTotal ?? null,
    bookingTotal: Number.isFinite(payload.bookingTotal) ? payload.bookingTotal : String(payload.bookingTotal ?? null),
    hasPets: payload.hasPets ?? null
  };
  const missing = ["bookingId", "locationId", "checkIn", "checkOut"].filter(k => !payload[k]);
  if (missing.length) {
    console.error("Validation reject (missing). Raw body:", JSON.stringify(raw));
    return json({ error: `Missing fields: ${missing.join(", ")}`, received: diag }, 400);
  }
  if (!Number.isFinite(payload.bookingTotal) || payload.bookingTotal <= 0) {
    if (!Number.isFinite(payload.nightlyRate) || payload.nightlyRate <= 0) {
      console.error("Validation reject (amount). Raw body:", JSON.stringify(raw));
      return json({ error: "Need a positive bookingTotal (stayTotal) or nightlyRate", received: diag }, 400);
    }
  }

  const tenant = await env.TENANTS.get(payload.locationId, { type: "json" });
  if (!tenant) return json({ error: `Unknown locationId: ${payload.locationId}` }, 404);
  // Shared-secret check: if the tenant config defines webhookSecret,
  // the payload must carry a matching "secret" field.
  if (tenant.webhookSecret && payload.secret !== tenant.webhookSecret)
    return json({ error: "Unauthorized" }, 401);
  if (tenant.bookingWorkerEnabled === false)
    return json({ error: "Booking worker disabled for this account" }, 403);

  // idempotency: existing snapshot → return existing link/invoice, no re-fire.
  // Re-sending a GHL invoice on a webhook retry would double-notify the
  // guest -- ghlInvoice.invoiceId counts as "already handled" exactly like
  // an existing PayPal link does.
  const existing = await env.BOOKINGS.get(payload.bookingId, { type: "json" });
  const existingUrl = existing?.paypal?.approveUrl;
  const existingInvoiceId = existing?.ghlInvoice?.invoiceId;

  // A claim left at "sending" by a run that died part-way is finished now.
  // The invoice itself decides: no Worker lines on it yet -> finish it; our
  // lines already there, it's paid/void, or it can't be read -> treat as
  // done, never resend. (Status alone can't tell: GHL creates the booking
  // invoice as "sent".)
  let resumeInvoiceId = null;
  const claim = existing?.ghlInvoice;
  if (claim?.status === "sending" && !existingUrl) {
    const age = Date.now() - (Date.parse(claim.claimedAt || "") || 0);
    if (age >= CLAIM_STALE_MS) {
      const done = await invoiceHasWorkerLines({ tenant, env, locationId: payload.locationId, invoiceId: claim.invoiceId }).catch(() => true);
      if (!done) resumeInvoiceId = claim.invoiceId;
    }
  }

  if ((existingUrl || existingInvoiceId) && !resumeInvoiceId) {
    // Return the FULL field set from the stored snapshot so downstream
    // mappings (SMS, contact updates) work identically on cached hits.
    return json({
      bookingId: existing.bookingId,
      approveUrl: existingUrl || null,
      mode: existingInvoiceId ? "enrich" : "paypal_url",
      invoiceId: existingInvoiceId || undefined,
      grandTotal: existing.charges.grandTotal.toFixed(2),
      rentTotal: existing.charges.rentTotal.toFixed(2),
      cleaningFee: existing.charges.cleaningFee.toFixed(2),
      processingFee: (existing.charges.processingFee ?? 0).toFixed(2),
      depositTotal: existing.securityDeposit.total.toFixed(2),
      nights: existing.stay.nights,
      nightlyRate: existing.stay.nightlyRate.toFixed(2),
      gateway: existing.gateway || "paypal",
      gatewayRef: existing.paypal?.orderId || existingInvoiceId || "",
      idempotent: true
    });
  }

  const { snapshot } = composeBooking(payload, tenant);

  // The guest pays the draft invoice GHL's rental calendar already created,
  // which the Worker prices and sends. There is no other path: the Worker's own
  // checkout was retired on 2026-10-16, unreachable since every account moved
  // to enrich. tenant.invoiceStrategy is no longer read -- the records still
  // carry "enrich" and it is a description now, not a switch.
  let approveUrl, gatewayRef, gateway;

  {
    try {
      const invoiceId = await resolveDraftInvoiceId({
        tenant, env,
        locationId: snapshot.locationId,
        contactId: snapshot.ghlContactId,
        bookingId: snapshot.bookingId,
        hintedInvoiceId: resumeInvoiceId || payload.invoiceId || payload.invoice?.id || null
      });
      // Claim the invoice before touching it. GHL retries a webhook that
      // times out while the first run is still working; the retry then finds
      // this and returns instead of appending the lines and sending twice.
      snapshot.ghlInvoice = { invoiceId, status: "sending", claimedAt: new Date().toISOString() };
      await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
      const { items, removedItems, nativeItems } = await enrichAndSendInvoice({
        tenant, env,
        locationId: snapshot.locationId,
        invoiceId,
        snapshot,
        contact: {
          id: snapshot.ghlContactId,
          name: snapshot.guest.name,
          email: snapshot.guest.email,
          phoneNo: snapshot.guest.phone
        },
        // {{user.id}} on the webhook, not tenant config -- who is sending
        // this invoice is a per-request fact, not a per-client one.
        userId: payload.userId,
        // Required Yes/No on the booking form; "No" drops GHL's Pet Fee line.
        hasPets: payload.hasPets,
        // Every other add-on the account has configured as optional, answered
        // on the same form. The tenant names the fields; the whole validated
        // payload is handed over so a field added in GHL needs no change here.
        addOnAnswers: payload
      });
      snapshot.ghlInvoice = { invoiceId, status: "sent", appendedItems: items.length, removedItems, sentAt: new Date().toISOString() };
      gateway = "ghl_invoice";
      gatewayRef = invoiceId;
      approveUrl = null; // guest pays via the invoice GHL just sent, not a link we generate

      // Several listings on one reservation. Split here rather than before the
      // invoice: by now GHL's own lines are in hand, and the processing fee and
      // deposit have been computed across the whole reservation, which is right
      // either way since the fee is a flat percentage of everything on it.
      //
      // What is still wrong at this point is the booking's shape -- one stay,
      // one property, one split, describing a reservation that has several of
      // each. The children fix that; the parent keeps the invoice, because the
      // guest pays once.
      snapshot.gateway = gateway;
      const bundle = await splitBookedReservation({ tenant, env, snapshot, nativeItems });
      if (bundle.split) {
        for (const child of bundle.children) await env.BOOKINGS.put(child.bookingId, JSON.stringify(child));
        await env.BOOKINGS.put(bundle.parent.bookingId, JSON.stringify(bundle.parent));
        console.log(`Bundled reservation ${bundle.parent.bookingId}: ${bundle.children.length} listings recorded`);
        return json({
          bookingId: bundle.parent.bookingId,
          mode: "multi_listing_recorded",
          listingCount: bundle.children.length,
          childBookingIds: bundle.parent.childBookingIds,
          rentTotal: bundle.parent.charges.rentTotal.toFixed(2),
          invoiceId,
          pending: "settlement_not_wired_for_bundled_reservations",
        });
      }
      // An ordinary booking, or two sources that disagreed. Either way the
      // snapshot stands exactly as it is -- recorded so a refusal is visible
      // rather than looking like nothing happened.
      if (bundle.reason !== "single_listing") {
        snapshot.multiListingSkipped = bundle;
        console.error(`Bundled reservation ${snapshot.bookingId} not split: ${bundle.reason}`);
      }
    } catch (err) {
      // No fallback link (retired 2026-09-21). The link was priced from the
      // webhook's stayTotal ({{rentalBooking.amount_due}}), which includes every
      // GHL fee before the pet check -- on a failure it would have charged a
      // $300 Pet Fee after a "No" and booked all of it as rent. GHL's invoice
      // is the only thing a guest is asked to pay. The booking workflow reads
      // mode "enrich_failed" from this response and alerts the manager; the
      // claim is released so a re-fire can try again.
      console.error(`GHL invoice enrich failed for ${snapshot.bookingId}:`, err.message);
      delete snapshot.ghlInvoice;
      snapshot.enrichFailed = { at: new Date().toISOString(), error: err.message };
      await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));
      return json({
        bookingId: snapshot.bookingId,
        mode: "enrich_failed",
        invoiceId: null,
        approveUrl: null,
        error: err.message,
        checkIn: snapshot.stay.checkIn,
        checkOut: snapshot.stay.checkOut,
        guestName: snapshot.guest?.name || "",
        propertyName: snapshot.propertyCode || tenant.brandName || ""
      });
    }
  }

  snapshot.gateway = gateway;

  await env.BOOKINGS.put(snapshot.bookingId, JSON.stringify(snapshot));

  // No GHL/D1 write here -- nothing has been paid yet. The Transaction/Payment
  // records get created in payment.js's settle() (via ledger.js) once the
  // capture actually completes, so an abandoned checkout never shows up as a
  // real transaction.

  // Optional push notification: if the tenant config defines ghlPaymentLinkUrl
  // (a GHL Inbound Webhook trigger URL), POST the payment link + totals there.
  // Fire-and-forget: a failure here must never block the booking response.
  // Skipped in enrich mode — there is no separate link to push, GHL already
  // emailed/texted the invoice itself as part of send-invoice above.
  if (tenant.ghlPaymentLinkUrl && gateway !== "ghl_invoice") {
    try {
      await fetch(tenant.ghlPaymentLinkUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: "payment_link_ready",
          bookingId: snapshot.bookingId,
          contactId: snapshot.ghlContactId || "",
          email: snapshot.guest.email || "",
          phone: snapshot.guest.phone || "",
          firstName: (snapshot.guest.name || "").split(" ")[0],
          approveUrl,
          grandTotal: snapshot.charges.grandTotal.toFixed(2),
          rentTotal: snapshot.charges.rentTotal.toFixed(2),
          cleaningFee: snapshot.charges.cleaningFee.toFixed(2),
          processingFee: snapshot.charges.processingFee.toFixed(2),
          depositTotal: snapshot.securityDeposit.total.toFixed(2),
          nights: snapshot.stay.nights,
          checkIn: snapshot.stay.checkIn,
          checkOut: snapshot.stay.checkOut,
          propertyName: snapshot.propertyCode || tenant.brandName
        })
      });
    } catch (err) {
      console.error(`GHL payment-link notify failed for ${snapshot.bookingId}:`, err.message);
    }
  }

  return json({
    bookingId: snapshot.bookingId,
    approveUrl,
    mode: "enrich",
    invoiceId: snapshot.ghlInvoice?.invoiceId,
    grandTotal: snapshot.charges.grandTotal.toFixed(2),
    rentTotal: snapshot.charges.rentTotal.toFixed(2),
    cleaningFee: snapshot.charges.cleaningFee.toFixed(2),
    processingFee: snapshot.charges.processingFee.toFixed(2),
    depositTotal: snapshot.securityDeposit.total.toFixed(2),
    nights: snapshot.stay.nights,
    nightlyRate: snapshot.stay.nightlyRate.toFixed(2),
    gateway,
    gatewayRef
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      // Which commit is actually serving. Cloudflare records no commit against a
      // version (every one reads `Source: version_upload`, empty Tag/Message), so
      // before this route "is commit X deployed?" could only be answered by
      // comparing a push timestamp to a deploy timestamp -- inference, not proof.
      // GIT_SHA is injected at deploy time by scripts/stamp-deploy.mjs; a deploy
      // by any other route reports "unstamped" rather than a stale SHA, because a
      // confidently wrong answer here is worse than no answer.
      // The repo is public and this is a short SHA, so it is not gated.
      if (request.method === "GET" && url.pathname === "/version")
        return json({
          sha: env.GIT_SHA || "unstamped",
          dirty: env.GIT_DIRTY === "true" || undefined,
          builtAt: env.BUILT_AT || undefined,
          hint: env.GIT_SHA ? undefined : "Deployed without the stamp - use `npm run deploy`."
        });
      if (request.method === "POST" && url.pathname === "/booking-created")
        return handleBookingCreated(request, env);
      if (request.method === "POST" && url.pathname === "/ghl-invoice-paid")
        return handleGhlInvoicePaid(request, env);
      if (request.method === "POST" && url.pathname === "/ghl-expense-approved")
        return handleExpenseApproved(request, env);
      if (request.method === "POST" && url.pathname === "/reschedule")
        return handleReschedule(request, env);
      if (request.method === "POST" && url.pathname === "/cancel")
        return handleCancel(request, env);
      if (request.method === "POST" && url.pathname === "/deposit/refund")
        return handleDepositRefund(request, env);
      if (url.pathname === "/reports/owner-statement")
        return handleOwnerStatement(request, env);
      if (url.pathname === "/reports/manager-statement")
        return handleManagerStatement(request, env);
      if (url.pathname === "/reports/manager-pl")
        return handleManagerPL(request, env);
      if (url.pathname === "/reports/reconcile")
        return handleReconcile(request, env);
      if (url.pathname === "/admin/provision-tenant" && (request.method === "GET" || request.method === "POST"))
        return handleProvisionTenant(request, env);
      if (url.pathname === "/admin/seed-webhooks" && (request.method === "GET" || request.method === "POST"))
        return handleSeedWebhooks(request, env);
      // Finishes a GHL object write that did not complete. POST only: it
      // writes, and a GET that writes is the kind of thing a link preview or a
      // retry-on-timeout fires by accident.
      // Flips a demo tenant's plan in KV so all three tiers can be shown in one
      // sitting. Admin-gated AND refused unless the record carries demoMode.
      // Read-only; the dashboard uses it to honour a demo override.
      if (url.pathname === "/admin/plan" && request.method === "GET")
        return handleGetPlan(request, env);
      if (url.pathname === "/admin/set-plan" && request.method === "POST")
        return handleSetPlan(request, env);
      if (url.pathname === "/admin/resync-ghl" && request.method === "POST")
        return handleResyncGhl(request, env);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: err.message }, 500);
    }
  }
};
