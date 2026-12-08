// The client fills their own long-stay rule in the workbook, and the sentence
// it composes is one the WORKER can actually parse and price.
// Run: node test-long-stay-columns.mjs
//
// Yari 2026-12-04: "make it something the client can fill, check, or toggle
// themselves. this will allow them to make changes as needed without needing
// to touch the automations or worker."
//
// The cross-repo check is the point of this file. This repo COMPOSES a policy
// sentence and the Worker PARSES it, and the two share no code. A sentence
// that composes cleanly here and lands in the Worker's `unparsed` is a rule
// that silently does nothing -- so every case that builds a sentence feeds it
// straight through the Worker's own parser and prices a real cancellation
// with it.
import assert from "node:assert";
import { book, EXAMPLE, HEADERS } from "./test-workbook.mjs";

const { readWorkbook } = await import("./src/xlsx.js");
const { mapPropertiesSheet, accountSettingsFrom, ACCOUNT_COLUMNS, CANCELLATION_PRESETS } =
  await import("./src/portfolio-import.js");
// The real parser, from the other repo.
const { parseCancellationPolicy, bandFor } = await import("../src/policy.js");
const { calcCancellation } = await import("../src/cancellation.js");

const LF = String.fromCharCode(10);
const DAY = 86400000;
const ANCHOR = Date.parse("2026-07-10T19:00:00.000Z");

// The six long-stay columns, in free columns of the fixture sheet.
const LS = { I: "Long Stays Accepted", J: "Long Stay From (nights)",
  K: "Free Cancellation Window (days)", L: "Keep % Inside Window",
  M: "Notice After Check-In (nights)", P: "Grace Hours (long stays)" };
const HEAD = { ...HEADERS, ...LS };

const bookWith = (rows) => book(rows).constructor === Promise ? null : book(rows);

// Build a workbook whose Properties sheet carries the long-stay headers.
async function settingsFor(answers) {
  const { zip, sheetXml } = await import("./test-workbook.mjs");
  const data = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Instructions" sheetId="1" r:id="rId1"/><sheet name="Properties" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet9.xml"/><Relationship Id="rId2" Target="worksheets/sheet4.xml"/></Relationships>',
    "xl/worksheets/sheet9.xml": sheetXml([{ B: "HOMS Portfolio Intake" }]),
    "xl/worksheets/sheet4.xml": sheetXml([HEAD, EXAMPLE,
      { A: "Casa Uno", B: "Active", C: "Villa", O: 100, N: "USD", W: "Moderate", ...answers }]),
  });
  const wb = await readWorkbook(data);
  const sheet = wb.sheets[1];
  const { rows } = mapPropertiesSheet(sheet);
  return accountSettingsFrom(sheet, rows);
}

const find = (ds, field, kind) => ds.find((d) => d.field === field && (!kind || d.kind === kind));

// A 60-night, $6,000 booking, cancelled `days` before check-in.
const priceAt = (sentence, days, nights = 60) => {
  const snap = {
    bookingId: "BK", createdAt: new Date(ANCHOR - 400 * DAY).toISOString(),
    stay: { checkIn: "2026-07-10", nights, nightlyRate: 100, nightsAtBooking: nights },
    charges: { rentTotal: nights * 100, cleaningFee: 0, processingFee: 0 },
    securityDeposit: { total: 0 }, payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
  };
  return calcCancellation(snap, ANCHOR + days * DAY, { cancellationPolicy: parseCancellationPolicy(sentence) }, null);
};

// A 60-night, $6,000 booking CONFIRMED `bookedDaysBefore` days before check-in
// and cancelled `hoursAfter` hours later. Grace is measured from confirmation,
// so a grace case needs both moments, not just a distance from check-in.
const priceBooked = (sentence, bookedDaysBefore, hoursAfter, nights = 60) => {
  const bookedMs = ANCHOR - bookedDaysBefore * DAY;
  const snap = {
    bookingId: "BK", createdAt: new Date(bookedMs).toISOString(),
    stay: { checkIn: "2026-07-10", nights, nightlyRate: 100, nightsAtBooking: nights },
    charges: { rentTotal: nights * 100, cleaningFee: 0, processingFee: 0 },
    securityDeposit: { total: 0 }, payout: { ownerPct: 0.8, cleaningFeeTo: "manager" },
  };
  return calcCancellation(snap, bookedMs + hoursAfter * 3600000,
    { cancellationPolicy: parseCancellationPolicy(sentence) }, null);
};

// ---- 1. a fully answered sheet composes a sentence the Worker reads -----
{
  const { settings, disagreements } = await settingsFor({
    I: "Yes", J: 28, K: 30, L: 20, M: 30,
  });
  assert.ok(settings.longStayBand, "a band was composed: " + settings.longStayBand);
  assert.ok(settings.cancellationPolicy.startsWith(CANCELLATION_PRESETS.moderate),
    "appended to the short-stay preset, not replacing it");
  assert.ok(settings.cancellationPolicy.includes(" | "),
    "pipe-separated, because wcancellation_policy is a single-line GHL field");
  assert.ok(!settings.cancellationPolicy.includes(LF), "and contains no newline");

  // THE CROSS-REPO CHECK
  const parsed = parseCancellationPolicy(settings.cancellationPolicy);
  assert.deepStrictEqual(parsed.unparsed, [],
    "the Worker understands every clause: " + JSON.stringify(parsed.unparsed));
  assert.strictEqual(parsed.bands.longterm.minNights, 28);
  assert.strictEqual(parsed.bands.longterm.noticeNights, 30);
  assert.strictEqual(parsed.bands.longterm.grace.withinHoursOfBooking, 48,
    "48h grace, which the client never had to fill in");
  assert.strictEqual(bandFor(parsed, 60).kind, "longterm");
  assert.strictEqual(bandFor(parsed, 27), null, "27 nights is still a short stay");
  assert.deepStrictEqual(disagreements.filter((d) => d.kind === "blocker"), []);
  console.log("1) A fully answered sheet composes a sentence the Worker parses clean");
}

// ---- 2. and it PRICES the way the client intended ----------------------
{
  const { settings } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20, M: 30 });
  const s = settings.cancellationPolicy;
  assert.strictEqual(priceAt(s, -60).charge, 0, "60 days out: free");
  assert.strictEqual(priceAt(s, -31).charge, 0, "31 days out: still free");
  assert.strictEqual(priceAt(s, -29).charge, 1200, "29 days out: 20% of 6000");
  assert.strictEqual(priceAt(s, 5).charge, 3500, "5 nights in: 5 spent + 30 notice");
  // a short stay is untouched by any of it
  assert.strictEqual(priceAt(s, -29, 5).charge, 0, "a 5-night stay 29 days out is unaffected");
  console.log("2) The composed sentence prices 0 / 0 / 1200 / 3500 as intended");
}

// ---- 3. THE TRAP: no notice period charges the WHOLE stay --------------
// Measured 2026-12-04: a window and a share with no notice clause charges 100%
// after check-in -- the harshest possible outcome from a sentence that reads
// moderate. The composer defaults the notice rather than omitting it, so this
// case proves the default is what prevents it.
{
  const { settings } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20 });
  const parsed = parseCancellationPolicy(settings.cancellationPolicy);
  assert.strictEqual(parsed.bands.longterm.noticeNights, 30,
    "a blank notice is DEFAULTED, never omitted");
  assert.notStrictEqual(priceAt(settings.cancellationPolicy, 5).charge, 6000,
    "so a mid-stay cancellation is not charged the entire booking");

  // and what omitting it would have done, stated so nobody removes the default
  const withoutNotice = CANCELLATION_PRESETS.moderate + " | longterm 28n+: grace 48h/7d, 30d spent+20%";
  assert.strictEqual(priceAt(withoutNotice, 5).charge, 6000,
    "the trap itself: no notice clause means the whole 6000");
  console.log("3) A blank notice is defaulted, not omitted -- which is what avoids a 100% charge");
}

// ---- 4. the kept share has NO default, and blocks ---------------------
// Yari 2026-12-03: no rate is ever invented, because this figure decides what
// a guest loses.
{
  const { settings, disagreements } = await settingsFor({ I: "Yes", J: 28, K: 30, M: 30 });
  const d = find(disagreements, "longStayKeepPct", "blocker");
  assert.ok(d, "a missing share is a blocker, not a default");
  assert.ok(!settings.longStayBand, "and no band is composed from it");
  assert.strictEqual(settings.cancellationPolicy, CANCELLATION_PRESETS.moderate,
    "the short-stay policy is left exactly as it was");
  console.log("4) A missing kept-share blocks, and invents no rate");
}

// ---- 5. an impossible share blocks -----------------------------------
{
  const { settings, disagreements } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 150, M: 30 });
  assert.ok(find(disagreements, "longStayKeepPct", "blocker"), "over 100% is refused");
  assert.ok(!settings.longStayBand);
  console.log("5) A share over 100% is refused rather than charged");
}

// ---- 6. blanks are reported as defaulted, not silently filled ---------
{
  const { settings, disagreements } = await settingsFor({ I: "Yes", L: 20 });
  const d = find(disagreements, "longStayBand", "defaulted");
  assert.ok(d, "the defaults used are reported");
  assert.deepStrictEqual(d.fields.sort(),
    ["longStayFreeWindow", "longStayFrom", "longStayGrace", "longStayNotice"]);
  assert.ok(settings.longStayBand.includes("28n+"), "28 nights, Yari's figure");
  assert.deepStrictEqual(parseCancellationPolicy(settings.cancellationPolicy).unparsed, []);
  console.log("6) Blank figures are defaulted AND reported, never silently filled");
}

// ---- 7. No means no band at all --------------------------------------
{
  const { settings, disagreements } = await settingsFor({ I: "No", J: 28, K: 30, L: 20, M: 30 });
  assert.ok(!settings.longStayBand, "a No composes nothing, even with figures filled in");
  assert.strictEqual(settings.cancellationPolicy, CANCELLATION_PRESETS.moderate);
  assert.deepStrictEqual(disagreements.filter((d) => d.kind === "blocker"), []);
  console.log("7) A No composes no band, even when the figures are filled in");
}

// ---- 8. neither yes nor no is never guessed --------------------------
{
  const { settings, disagreements } = await settingsFor({ I: "Maybe", L: 20 });
  assert.ok(find(disagreements, "longStays", "needs_review"),
    "an unreadable answer is surfaced, not guessed");
  assert.ok(!settings.longStayBand,
    "guessing yes would invent terms; guessing no would price a long booking off a short ladder");
  console.log("8) An answer that is neither Yes nor No is surfaced, never guessed");
}

// ---- 9. an OLD workbook with none of these columns is untouched -------
// Every workbook ever submitted lacks all six. None of them may start
// reporting six missing columns, or the one that matters gets buried.
{
  const { settings, disagreements } = await settingsFor({});
  assert.ok(!settings.longStayBand);
  assert.strictEqual(settings.cancellationPolicy, CANCELLATION_PRESETS.moderate,
    "behaves exactly as it did before the columns existed");
  for (const f of ["longStays", "longStayFrom", "longStayFreeWindow", "longStayKeepPct",
                   "longStayNotice", "longStayGrace"]) {
    assert.ok(!find(disagreements, f, "missing"), f + " is optional and silent when absent");
  }
  assert.ok(!find(disagreements, "cancellationPolicy", "missing"),
    "while the required column is still reported when IT is absent");
  console.log("9) A workbook without the new columns behaves exactly as before");
}

// ---- 10. yes/no is written how real people write it ------------------
{
  for (const yes of ["yes", "Y", "si", "Sí", "TRUE", "x"]) {
    const { settings } = await settingsFor({ I: yes, L: 20 });
    assert.ok(settings.longStayBand, 'read "' + yes + '" as yes');
  }
  for (const no of ["no", "N", "FALSE", "0"]) {
    const { settings } = await settingsFor({ I: no, L: 20 });
    assert.ok(!settings.longStayBand, 'read "' + no + '" as no');
  }
  console.log("10) Yes and No are read the way people actually write them, es-DO included");
}

// ---- 11. the columns are known, so nothing flags them as unknown -----
{
  const { zip, sheetXml } = await import("./test-workbook.mjs");
  const data = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Instructions" sheetId="1" r:id="rId1"/><sheet name="Properties" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet9.xml"/><Relationship Id="rId2" Target="worksheets/sheet4.xml"/></Relationships>',
    "xl/worksheets/sheet9.xml": sheetXml([{ B: "HOMS Portfolio Intake" }]),
    "xl/worksheets/sheet4.xml": sheetXml([HEAD, EXAMPLE,
      { A: "Casa Uno", B: "Active", C: "Villa", O: 100, N: "USD", W: "Moderate", I: "Yes", L: 20 }]),
  });
  const wb = await readWorkbook(data);
  const { rows } = mapPropertiesSheet(wb.sheets[1]);
  const unknown = rows.flatMap((r) => r.unknownColumns ?? []);
  for (const name of Object.values(LS)) {
    assert.ok(!unknown.includes(name), name + " is a known column, not flagged as a stray");
  }
  console.log("11) The six columns are recognised, not reported as unknown headers");
}

// ---- 12. the owner's OWN grace figure is used, not Yari's default -----
{
  const { settings, disagreements } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20, M: 30, P: 72 });
  const parsed = parseCancellationPolicy(settings.cancellationPolicy);
  assert.strictEqual(parsed.bands.longterm.grace.withinHoursOfBooking, 72,
    "the owner asked for 72 hours and got 72");
  assert.deepStrictEqual(parsed.unparsed, []);
  assert.ok(!find(disagreements, "longStayBand", "defaulted"),
    "nothing was defaulted, so nothing is reported as defaulted");
  console.log("12) The owner's own grace figure is used, not the 48h default");
}

// ---- 13. grace 0 means DECLINED, and does not fall back to 24h --------
// The bug this column fixes, measured 2026-12-08: graceOf rejected 0 as if it
// were blank, so a band with "grace 0h" carried no grace of its own and
// inherited the SHORT-stay sentence's 24h -- handing the owner a grace window
// they had just declined. A 0 has to price differently from a blank or the
// column is decoration.
{
  const declined = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20, M: 30, P: 0 });
  const dflt     = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20, M: 30 });

  const parsed = parseCancellationPolicy(declined.settings.cancellationPolicy);
  assert.strictEqual(parsed.bands.longterm.grace.withinHoursOfBooking, 0,
    "0 survives parsing as a real figure, not as null");
  assert.deepStrictEqual(parsed.unparsed, []);
  assert.ok(declined.settings.cancellationPolicy.includes("grace 24h/7d"),
    "the SHORT-stay grace is still 24h in the same sentence, which is what 0 must not inherit");

  // Booked 20 days out, cancelled 10 hours later: inside any 24h or 48h grace,
  // and inside the 30-day window if no grace applies.
  assert.strictEqual(priceBooked(dflt.settings.cancellationPolicy, 20, 10).charge, 0,
    "48h default: 10 hours after booking is free");
  assert.strictEqual(priceBooked(declined.settings.cancellationPolicy, 20, 10).charge, 1200,
    "0h declined: the same cancellation is priced by the band, 20% of 6000");
  console.log("13) A grace of 0 is a declined window, not a blank, and never inherits the 24h");
}

// ---- 14. a kept share of 0 is an ANSWER, not a blank -----------------
// Same defect, other field: numOrNull read 0 as blank, so an owner stating
// "inside the window we keep nothing" hit the blocker that says they never
// stated a share at all. A generous policy was unreachable.
{
  const { settings, disagreements } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 0, M: 30 });
  assert.deepStrictEqual(disagreements.filter((d) => d.kind === "blocker"), [],
    "0% is stated, so the no-share blocker must not fire");
  assert.ok(settings.longStayBand, "a band is composed: " + settings.longStayBand);
  const s = settings.cancellationPolicy;
  assert.deepStrictEqual(parseCancellationPolicy(s).unparsed, []);
  assert.strictEqual(priceAt(s, -29).charge, 0, "29 days out: nothing kept, as stated");
  assert.strictEqual(priceAt(s, 5).charge, 3500, "but the notice rule after check-in still applies");
  console.log("14) A kept share of 0 is honoured as a real answer, not read as unstated");
}

// ---- 15. the composed band states only what actually runs ------------
// Measured 2026-12-08: in a windowed part the `spent+` token is inert -- the
// penalty matcher is anchored, so "30d spent+20%" and "30d 20%" parse to the
// same ordinary tier. Composing the token stated a formula that was not
// running. Pinned here because the tempting "fix" -- letting the matcher take a
// leading window -- would route the band through bandTier's penalty branch,
// which ignores hoursUntil and would charge 20% on a cancellation a year out,
// deleting the free window from every long-stay account.
{
  const { settings } = await settingsFor({ I: "Yes", J: 28, K: 30, L: 20, M: 30 });
  assert.ok(!settings.longStayBand.includes("spent"),
    "no inert token in the composed sentence: " + settings.longStayBand);

  const windowed = parseCancellationPolicy("longterm 28n+: 30d 20%, notice 30n").bands.longterm;
  const tokened  = parseCancellationPolicy("longterm 28n+: 30d spent+20%, notice 30n").bands.longterm;
  assert.deepStrictEqual(windowed.tiers, tokened.tiers, "identical parse, so the token added nothing");
  assert.strictEqual(windowed.penalty, null);
  assert.strictEqual(tokened.penalty, null, "the token never reached the penalty matcher");

  // The capability is intact for an account that genuinely wants one formula
  // at every distance: unwindowed, it still parses as a penalty.
  const bare = parseCancellationPolicy("longterm 28n+: spent+20%, notice 30n").bands.longterm;
  assert.ok(bare.penalty, "an unwindowed spent+20% is still a penalty");
  assert.strictEqual(bare.penalty.remainderPct, 0.2);
  console.log("15) The composed band carries no inert token, and the penalty form still works");
}

console.log(LF + "PASS " + String.fromCharCode(8212) +
  " a client fills six cells and gets a policy the Worker parses, prices, and cannot read as a 100% charge.");
