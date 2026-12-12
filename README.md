# HOMS Invoicing Worker

Booking/invoicing worker for the HOMS platform. Receives GHL reservation
webhooks, enriches and sends the DRAFT invoice GHL's rental calendar already
creates at booking, computes the money a HOMS account needs and GHL cannot
express, and records every movement in a D1 ledger synced to the client's own
GHL objects.

**The guest pays GHL's invoice.** The Worker generates no payment link of its
own. The PayPal and Stripe checkout flows this repo was built around were
retired 2026-10-16 and their code removed; `INVOICE_STRATEGY`, `src/paypal.js`
and `src/stripe.js` no longer exist. `tenant.invoiceStrategy` survives in the
KV records as a *description* ("enrich" on every live account) and is not read
as a switch.

## Endpoints
- `GET  /version` — deployed build marker
- `POST /booking-created` — main entry (GHL Webhook action): enrich + send the draft invoice
- `POST /ghl-invoice-paid` — GHL invoice paid: settles the booking, writes the ledger, notifies GHL
- `POST /ghl-expense-approved` — approved expense → ledger + statement attribution
- `POST /reschedule` — moves a paid booking to new dates, handles the delta charge/refund (admin, `X-Admin-Secret`)
- `POST /cancel` — cancellation charge per the account's own policy (admin)
- `POST /deposit/refund` — post-checkout deposit refund (admin)
- `GET  /reports/owner-statement`, `GET /reports/manager-statement` — D1-backed statement, `?format=json` or branded HTML (admin)
- `GET  /reports/manager-pl` — manager P&L (admin)
- `GET  /reports/reconcile` — diffs D1's income-bearing bookings against GHL's `list-transactions` for the window (admin)
- `GET|POST /admin/provision-tenant`, `/admin/seed-webhooks` — new sub-account setup
- `GET  /admin/plan`, `POST /admin/set-plan`, `POST /admin/resync-ghl` — plan gate + resync

## Money the Worker owns
Settlement (`src/payment.js`) materializes the invoice payment, fees and split
(85/15 rent-only, cleaning fee per profile) into D1 (`src/ledger.js`), syncs
those rows to the client's GHL `Revenue` (key `custom_objects.payments`,
relabeled from "Payment" 2026-09-21) and `Transaction` custom objects, and
notifies GHL via the tenant's `ghlPaymentConfirmedUrl` inbound webhook.

What stays here rather than moving to GHL, and why: the **processing fee**
(cannot be a native Additional Fee), the **85/15 split and the statements**
(no native equivalent at any tier), **cancellation and reschedule repricing**
(and the refund arithmetic a person then pays by hand, because there is no
refund API), **bundled reservations** (`multi-listing.js` — the per-listing
money, and the leg that cannot be cancelled alone), and **expense attribution**.

## Security deposits — GHL-native since 2026-12-12
The Worker sizes no deposit. Deposits are collected natively on the GHL
calendar. The graduated "tiered_legacy" engine (`src/deposit-engine.js`) existed
for one account, Luminara, and was deleted with that tenant's record on
2026-12-12. `workerBillsDeposit` in `src/ghl-invoice.js` is kept and is now
always false for a new booking — it is what stops a GHL-native deposit being
billed twice, and the guard a future Worker-sized deposit would need again.

## Ledger + statements (D1)
`src/ledger.js` writes one `ledger_entries` row per money movement at settlement
— owner/manager rent split (`income`), cleaning fee (`income`, to whoever the
profile names), security deposit (`liability`, held, never split) and processing
fee (`pass_through`, never split). Idempotent: `UNIQUE(booking_id, entry_type)`
+ `INSERT OR IGNORE`, so a retried settlement writes zero duplicate rows. Schema
in [schema/homs_ledger_schema.sql](./schema/homs_ledger_schema.sql).

`src/reports.js` serves the statements as a plain `GROUP BY` + detail list over
those rows — no split logic is recomputed in SQL — plus the reconciliation
endpoint. The `otaRate` shadow-commission line was removed 2026-10-15: no tenant
ever set one and the ledger holds zero such rows.

## Per-tenant config (TENANTS KV)
`ghlPit` (or `ghlPitSecretName` for a Worker secret — a GHL Private Integration
Token scoped to `invoices.readonly` + `invoices.write`), and optionally
`ghlInvoiceSendAction` (`sms_and_email` default, or `email`/`sms`/
`send_manually`) and `ghlInvoiceLiveMode` (default `true`).

The correlation number stamped on the invoice IS `bookingId` — the real
rental-calendar booking id, fed in via `{{contact.booking_id}}` on the webhook
body, not a HOMS-invented prefix. `send-invoice`'s required `userId` comes from
`{{user.id}}` on the same body, not tenant config, so it scales to every user on
every account with no per-client GHL-user setup.

See [ONBOARDING.md](./ONBOARDING.md) for the full new-client checklist.

## Deploys
Auto-deploys on push to `main` via Cloudflare Workers Builds. Config lives in
`wrangler.toml`. Tenant config and secrets live in the TENANTS KV namespace
(managed in the Cloudflare dashboard) — never commit them here.

## Testing (Node 18+)
    npm test                 # every test-*.mjs suite + test-worker.js
    npm run test:all         # the above, plus homs-admin-dashboard's suites

Individual suites still run standalone, e.g. `node test-ghl-invoice.js`.

## Structure
    src/index.js            worker entry, routing, tenant dispatch, GHL payload normalization
    src/booking-composer.js booking math + snapshot
    src/policy.js           per-tenant money policy: cancellation terms, processing fee
    src/plan.js             plan gate
    src/plan-policy.js      what each plan may do
    src/payment.js          settlement, ledgers, GHL payment-confirmed notify
    src/cancellation.js     cancellation charges + deposit refunds
    src/reschedule.js       move a paid booking to new dates (delta charge/refund)
    src/multi-listing.js    bundled reservations: per-listing money
    src/expenses.js         expense attribution
    src/ghl.js              GHL API helpers
    src/ghl-calendar.js     push new dates onto the GHL rental-calendar booking
    src/ghl-invoice.js      GHL invoice enrichment (the only payment path)
    src/ledger.js           settlement split into D1, synced to GHL Revenue/Transaction objects
    src/reports.js          owner/manager statements + D1-vs-GHL reconciliation
    src/manager-pl.js       manager P&L
    src/provision.js        new sub-account provisioning
    src/webhook-seed.js     seeds the account's inbound webhooks
