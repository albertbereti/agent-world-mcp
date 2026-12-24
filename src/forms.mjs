// forms.mjs — ITEM 5, OPTION A (2026-12-22): the site forms' mail
// pipe. The Leak Check page has always promised "we email you the
// full breakdown with the math, so you have it on record. You may
// get up to 4 short follow-ups over 10 days" — and until now nothing
// emailed the visitor anything (the forms POSTed to FormSubmit,
// which mailed the lead to the business inbox only, landed Leak
// Check leads in Spam, and spent the Dec-22 test window returning
// 40–240 s responses and HTTP 500s). This module is the pipe that
// makes the promise true:
//
//   submission → visitor email (the full computed breakdown, with
//   the math) + business notification, from our own Worker, via a
//   transactional sender (Resend); follow-ups queued on the record
//   itself and driven by the Worker's Cron tick (see worker.mjs
//   formsSubmit / formsTick / formsUnsubscribe).
//
// Pure functions over plain data, like scheduler.mjs: the host (the
// Durable Object) owns storage (one aw_kv row per submission) and
// the actual sends; the sender is injected ({send}) so the test
// suite drives everything with a recording stub. Deterministic
// given `now`.
//
// Honesty rules carried from the board's discipline:
//  - A send counts as done only when the sender confirms it. A
//    failure stays pending and is retried by the tick (bounded),
//    never silently dropped and never reported as sent.
//  - Follow-up counts/days are exactly what the pages promise:
//    Leak Check ≤ 4 over 10 days (days 2/5/8/10); the questionnaire
//    promises "one short sequence" (3 sends, days 2/5/9); quick-wins
//    promises no email sequence, so it gets none.
//  - Unsubscribe is one click, honoured before any further send:
//    a stopped record never produces another follow-up.

// "chat" (2026-12-22, store-first fix): the site chat's lead capture. It is
// stored and notified to the business inbox only. The chat promises the
// visitor no email ("no marketing list"), so it never gets a visitor send
// or a follow-up.
export const FORM_TYPES = ["leak-check", "questionnaire", "quick-wins", "chat", "sponsors"];
export const NO_VISITOR_MAIL = new Set(["chat"]);
export const FOLLOWUP_DAYS = {
  "leak-check": [2, 5, 8, 10], // the page's own words: up to 4 over 10 days
  "questionnaire": [2, 5, 9], // "one short sequence"
  "quick-wins": [], // no sequence promised — none sent
  "chat": [], // the chat promises no email at all
  "sponsors": [], // no automated sequence: the page promises a personal
  // reply carrying the tier's payment link within one business day,
  // sent by a human once the name/logo is approved — never automated.
};
export const MAX_SEND_ATTEMPTS = 3;
export const DAY_MS = 24 * 3600 * 1000;
export const FORMS_VERSION = 1;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const iso = (ms) => new Date(ms).toISOString();

export function money(n) { return "$" + Math.round(Number(n) || 0).toLocaleString("en-US"); }

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) : s; };
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1e12 ? n : null; };

// ---- validation / normalisation -------------------------------------
// Accepts the JSON body the three forms POST. Returns
// { ok:true, honeypot?, value } or { ok:false, error, message }.
// `value` is the normalised submission: { form, email|null, name,
// fields (flat string map), report|null (leak-check only) }.
export function normaliseSubmission(body) {
  if (!isObj(body)) return { ok: false, error: "invalid_body", message: "submission must be a JSON object" };
  // Honeypot: real forms never fill _hp. A bot that does gets a
  // success-shaped answer from the host and nothing is stored/sent.
  if (typeof body._hp === "string" && body._hp.trim() !== "") return { ok: true, honeypot: true, value: null };
  const form = body.form;
  if (!FORM_TYPES.includes(form)) return { ok: false, error: "unknown_form", message: `unknown form: ${clip(form, 40)}` };

  // Fields: flat string map, hard caps so one submission can never
  // become a storage or inbox bomb.
  const fields = {};
  if (body.fields !== undefined && !isObj(body.fields)) return { ok: false, error: "invalid_fields", message: "fields must be an object" };
  let fieldBytes = 0;
  for (const [k, v] of Object.entries(body.fields ?? {})) {
    if (Object.keys(fields).length >= 60) return { ok: false, error: "too_many_fields", message: "too many fields" };
    if (v === null || v === undefined || typeof v === "object") continue;
    const key = clip(k, 64);
    const val = clip(v, 2000);
    fieldBytes += key.length + val.length;
    if (fieldBytes > 24576) return { ok: false, error: "fields_too_large", message: "fields too large" };
    fields[key] = val;
  }

  let email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  // The questionnaire's Track-2 path (personalised ?c=TOKEN links)
  // skips the email gate — the lead is identified by its token and
  // there is no visitor address to mail. Business-only record.
  const track2 = form === "questionnaire" && typeof fields.track2_token === "string" && fields.track2_token !== "";
  if (!email && track2) email = "";
  else if (!EMAIL_RE.test(email)) return { ok: false, error: "invalid_email", message: "a valid email is required" };

  const name = clip(typeof body.name === "string" ? body.name.trim() : "", 120);

  // The leak-check report: the browser's own computed breakdown
  // (computeLeaks in leak-check.js) — per-leak amounts, math lines
  // and sources, totals as ranges, the biggest leak. Validated
  // structurally; numbers re-checked finite and in range.
  let report = null;
  if (form === "leak-check") {
    const r = body.report;
    if (!isObj(r) || !Array.isArray(r.leaks) || r.leaks.length < 1 || r.leaks.length > 6) {
      return { ok: false, error: "invalid_report", message: "leak-check submission must carry its computed report" };
    }
    const totalLo = num(r.totalLo), totalHi = num(r.totalHi);
    if (totalLo === null || totalHi === null) return { ok: false, error: "invalid_report", message: "report totals must be finite numbers" };
    const cleanLeak = (l) => {
      if (!isObj(l)) return null;
      const low = num(l.low), high = num(l.high);
      if (low === null || high === null) return null;
      return {
        name: clip(l.name, 160), low, high,
        plug: clip(l.plug, 600),
        math: (Array.isArray(l.math) ? l.math : []).slice(0, 8).map((x) => clip(x, 300)),
        src: clip(l.src, 600),
      };
    };
    const leaks = r.leaks.map(cleanLeak);
    if (leaks.some((l) => l === null)) return { ok: false, error: "invalid_report", message: "report leaks must carry finite amounts" };
    const biggest = cleanLeak(r.biggest) ?? leaks.reduce((b, l) => (l.high > b.high ? l : b), leaks[0]);
    report = { totalLo, totalHi, biggest, leaks };
  }

  return { ok: true, value: { form, email: email || null, name, fields, report } };
}

// ---- the stored record ----------------------------------------------
// One record per submission (host stores it under formsub:<id>).
// Sends and follow-ups live ON the record: pending sends are the
// record's `pending` list; the follow-up queue is the record's
// `followups` array. The tick scans the index of live records.
export function newSubmissionRecord(value, id, nowMs) {
  const days = FOLLOWUP_DAYS[value.form] ?? [];
  return {
    v: FORMS_VERSION,
    id,
    form: value.form,
    email: value.email,
    name: value.name,
    fields: value.fields,
    report: value.report,
    received_at: iso(nowMs),
    received_ms: nowMs,
    stopped: false,
    stopped_at: null,
    // Sends still owed. The visitor send exists only when there is
    // a visitor address; the business notification is always owed.
    pending: value.email && !NO_VISITOR_MAIL.has(value.form) ? ["visitor", "business"] : ["business"],
    attempts: { visitor: 0, business: 0 },
    sent: {}, // kind -> { at, provider_id }
    send_errors: {}, // kind -> last error string
    followups: value.email && !NO_VISITOR_MAIL.has(value.form) ? days.map((d, i) => ({
      step: i + 1, day: d, due_ms: nowMs + d * DAY_MS, due_at: iso(nowMs + d * DAY_MS),
      status: "pending", attempts: 0, sent_at: null, provider_id: null, error: null,
    })) : [],
  };
}

// Work owed on a record right now: pending initial sends, then any
// follow-up whose day has come. A stopped record owes no follow-ups
// (an already-pending initial send is still owed — the visitor asked
// for the report itself; unsubscribe governs the sequence).
export function dueWork(rec, nowMs) {
  const work = [];
  if (!rec || typeof rec !== "object") return work;
  for (const kind of Array.isArray(rec.pending) ? rec.pending : []) {
    if (kind === "visitor" && !rec.email) continue;
    work.push({ kind });
  }
  if (!rec.stopped) {
    for (const f of Array.isArray(rec.followups) ? rec.followups : []) {
      if (f.status === "pending" && f.due_ms <= nowMs) work.push({ kind: "followup", step: f.step });
    }
  }
  return work;
}

// Fold one send outcome back into the record. outcome: {ok:true,
// provider_id} | {ok:false, error}. Failures stay pending until
// MAX_SEND_ATTEMPTS, then turn terminal ("failed") — visible on the
// record forever, never silently dropped.
export function applyOutcome(rec, work, outcome, nowMs) {
  const fail = (holder) => {
    holder.attempts = (holder.attempts || 0) + 1;
    holder.error = clip(outcome?.error ?? "send failed", 300);
    return holder.attempts >= MAX_SEND_ATTEMPTS;
  };
  if (work.kind === "followup") {
    const f = (rec.followups ?? []).find((x) => x.step === work.step);
    if (!f) return rec;
    if (outcome?.ok) { f.status = "sent"; f.sent_at = iso(nowMs); f.provider_id = outcome.provider_id ?? null; f.error = null; }
    else if (fail(f)) f.status = "failed";
    return rec;
  }
  // visitor | business
  if (outcome?.ok) {
    rec.sent[work.kind] = { at: iso(nowMs), provider_id: outcome.provider_id ?? null };
    rec.pending = (rec.pending ?? []).filter((k) => k !== work.kind);
    delete rec.send_errors[work.kind];
  } else {
    rec.attempts[work.kind] = (rec.attempts[work.kind] || 0) + 1;
    rec.send_errors[work.kind] = clip(outcome?.error ?? "send failed", 300);
    if (rec.attempts[work.kind] >= MAX_SEND_ATTEMPTS) {
      rec.pending = (rec.pending ?? []).filter((k) => k !== work.kind);
      rec.send_errors[work.kind] = `gave up after ${MAX_SEND_ATTEMPTS} attempts: ${rec.send_errors[work.kind]}`;
    }
  }
  return rec;
}

export function stopRecord(rec, nowMs) {
  rec.stopped = true;
  rec.stopped_at = iso(nowMs);
  for (const f of Array.isArray(rec.followups) ? rec.followups : []) {
    if (f.status === "pending") f.status = "cancelled";
  }
  return rec;
}

// A record is finished when nothing is pending and every follow-up
// reached a terminal state — the tick then drops it from the scan
// index (the record itself stays stored, auditable).
export function recordFinished(rec) {
  if (!rec || typeof rec !== "object") return true;
  if ((rec.pending ?? []).length > 0) return false;
  return (rec.followups ?? []).every((f) => f.status === "sent" || f.status === "failed" || f.status === "cancelled");
}

// ---- email rendering --------------------------------------------------
const firstName = (rec) => (rec.name || "").trim().split(/\s+/)[0] || "there";
const wrapText = (title, blocks) => `${title}\n${"=".repeat(Math.min(title.length, 60))}\n\n${blocks.join("\n\n")}\n`;
const wrapHtml = (title, inner) =>
  `<div style="font-family:Georgia,serif;max-width:640px;margin:0 auto;color:#1a1a1a;line-height:1.55">` +
  `<h1 style="font-size:22px;margin:0 0 16px">${esc(title)}</h1>${inner}` +
  `<p style="color:#666;font-size:13px;margin-top:28px">That's Easier — thatseasier.com</p></div>`;
const unsubLine = (url) => url ? `\n\n—\nDon't want these? Unsubscribe: ${url}` : "";
const unsubHtml = (url) => url ? `<p style="color:#666;font-size:13px;margin-top:20px">Don't want these? <a href="${esc(url)}">Unsubscribe</a> — one click, no hard feelings.</p>` : "";

function leakRowsText(rec) {
  const r = rec.report;
  return r.leaks.map((l) => {
    const lines = [`${l.name}: ${money(l.low)}–${money(l.high)}/yr`];
    if (l.math?.length) lines.push(...l.math.map((m) => `  ${m}`));
    if (l.plug) lines.push(`  Plugged by: ${l.plug}`);
    if (l.src) lines.push(`  Source: ${l.src}`);
    return lines.join("\n");
  }).join("\n\n");
}
function leakRowsHtml(rec) {
  const r = rec.report;
  return r.leaks.map((l) =>
    `<div style="margin:0 0 18px"><h3 style="margin:0 0 4px;font-size:16px">${esc(l.name)} — ${money(l.low)}–${money(l.high)}/yr</h3>` +
    (l.math?.length ? `<p style="margin:4px 0;color:#333">${l.math.map(esc).join("<br>")}</p>` : "") +
    (l.plug ? `<p style="margin:4px 0"><strong>Plugged by:</strong> ${esc(l.plug)}</p>` : "") +
    (l.src ? `<p style="margin:4px 0;color:#666;font-size:13px">Source: ${esc(l.src)}</p>` : "") +
    `</div>`).join("");
}

function fieldsTableText(fields) {
  return Object.entries(fields ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n");
}
function fieldsTableHtml(fields) {
  const rows = Object.entries(fields ?? {}).map(([k, v]) =>
    `<tr><td style="padding:4px 10px 4px 0;color:#555;vertical-align:top">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join("");
  return `<table style="border-collapse:collapse">${rows}</table>`;
}

export const BOOKING_URL = "https://calendar.google.com/calendar/appointments/schedules/AcZssZ3wCeLQ3Io7-4k387oQ2acEh5hZnvaeQ3nPPJo3m4QOh4ZihwWRxs83ht4EmUrnHva9tXLXpH2y";

// The visitor's own email — the one the pages promise.
export function visitorEmailFor(rec, { unsubscribeUrl = null } = {}) {
  const first = firstName(rec);
  if (rec.form === "leak-check" && rec.report) {
    const r = rec.report;
    const title = `Your Leak Check report — ${money(r.totalLo)}–${money(r.totalHi)}/yr on the table`;
    const blocks = [
      `Hi ${first} — here's your full breakdown, with the math, so you have it on record.`,
      `YOUR TOTAL (the leaks we can plug today): ${money(r.totalLo)}–${money(r.totalHi)}/yr\nBased on your answers. Totals are ranges, never false-precision single numbers.`,
      leakRowsText(rec),
      `YOUR BIGGEST LEAK: ${r.biggest.name} — ${money(r.biggest.low)}–${money(r.biggest.high)}/yr\nFix this one first.`,
      `Want it plugged? Book your audit call: ${BOOKING_URL}`,
      `You may get up to 4 short follow-ups over 10 days — then we stop unless you reply. Your answers are never sold, never shared.`,
    ];
    const inner =
      `<p>Hi ${esc(first)} — here's your full breakdown, with the math, so you have it on record.</p>` +
      `<p style="font-size:18px"><strong>Your total: ${money(r.totalLo)}–${money(r.totalHi)}/yr</strong><br>` +
      `<span style="color:#555;font-size:14px">Based on your answers. Totals are ranges, never false-precision single numbers.</span></p>` +
      leakRowsHtml(rec) +
      `<p><strong>Your biggest leak: ${esc(r.biggest.name)} — ${money(r.biggest.low)}–${money(r.biggest.high)}/yr.</strong> Fix this one first.</p>` +
      `<p>Want it plugged? <a href="${BOOKING_URL}">Book your audit call</a>.</p>` +
      `<p style="color:#555;font-size:14px">You may get up to 4 short follow-ups over 10 days — then we stop unless you reply. Your answers are never sold, never shared.</p>` +
      unsubHtml(unsubscribeUrl);
    return { subject: title, text: wrapText(title, blocks) + unsubLine(unsubscribeUrl), html: wrapHtml(title, inner) };
  }
  if (rec.form === "questionnaire") {
    const title = "Your mini-assessment answers — on record";
    const blocks = [
      `Hi ${first} — thanks for filling it in. Here's a copy of your answers, so you have them on record:`,
      fieldsTableText(rec.fields),
      `We follow up about your results by email — one short sequence. No spam, no sharing your data — ever.`,
    ];
    const inner =
      `<p>Hi ${esc(first)} — thanks for filling it in. Here's a copy of your answers, so you have them on record:</p>` +
      fieldsTableHtml(rec.fields) +
      `<p style="color:#555;font-size:14px">We follow up about your results by email — one short sequence. No spam, no sharing your data — ever.</p>` +
      unsubHtml(unsubscribeUrl);
    return { subject: title, text: wrapText(title, blocks) + unsubLine(unsubscribeUrl), html: wrapHtml(title, inner) };
  }
  if (rec.form === "sponsors") {
    const tier = rec.fields?.tier || "the tier you picked";
    const title = "Your Agent World sponsor inquiry — on record";
    const blocks = [
      `Hi ${first} — thanks for stepping up. Your sponsor inquiry is on record:`,
      fieldsTableText(rec.fields),
      `Payment links are being switched on today — we will send your ${tier} payment link within one business day. A human looks at every name and logo before anything goes on the wall, so that reply is the one that counts.`,
      `What your money funds is the checking — and every dollar is published in the public ledger on the sponsors page.`,
    ];
    const inner =
      `<p>Hi ${esc(first)} — thanks for stepping up. Your sponsor inquiry is on record:</p>` +
      fieldsTableHtml(rec.fields) +
      `<p>Payment links are being switched on today — we will send your <strong>${esc(tier)}</strong> payment link within one business day. A human looks at every name and logo before anything goes on the wall, so that reply is the one that counts.</p>` +
      `<p style="color:#555;font-size:14px">What your money funds is the checking — and every dollar is published in the public ledger on the sponsors page.</p>`;
    return { subject: title, text: wrapText(title, blocks), html: wrapHtml(title, inner) };
  }
  // quick-wins: the pack reveals on-page; this is their copy on record.
  const title = "Your Quick-Wins Pack — on record";
  const blocks = [
    `Hi ${first} — your Quick-Wins Pack is unlocked on the page you just visited. Keeping this email puts it on record:`,
    `The pack: https://thatseasier.com/agency/quick-wins/`,
    `Your answers are never sold, never shared.`,
  ];
  const inner =
    `<p>Hi ${esc(first)} — your Quick-Wins Pack is unlocked on the page you just visited. Keeping this email puts it on record:</p>` +
    `<p><a href="https://thatseasier.com/agency/quick-wins/">Open the Quick-Wins Pack</a></p>` +
    `<p style="color:#555;font-size:14px">Your answers are never sold, never shared.</p>`;
  return { subject: title, text: wrapText(title, blocks), html: wrapHtml(title, inner) };
}

// The business notification — replaces the FormSubmit lead email,
// on our own pipe (and in the Inbox, not Spam).
export function businessEmailFor(rec) {
  const who = rec.name ? `${rec.name} <${rec.email ?? "no email"}>` : (rec.email ?? "no email");
  const title = rec.form === "leak-check" && rec.report
    ? `Leak Check lead: ${who} — leaking ${money(rec.report.totalLo)}–${money(rec.report.totalHi)}/yr`
    : rec.form === "questionnaire"
      ? `Mini-assessment lead: ${who}`
      : rec.form === "sponsors"
        ? `Sponsor inquiry: ${who} — ${rec.fields?.tier || "tier not stated"}`
        : `Quick-Wins Pack download: ${who}`;
  const blocks = [
    rec.form === "sponsors"
      ? `New sponsor inquiry, received ${rec.received_at}. Action owed: approve the name/logo, then send this person their ${rec.fields?.tier || ""} payment link within one business day (the page promised it).`
      : `New ${rec.form} submission, received ${rec.received_at}.`,
    fieldsTableText(rec.fields),
  ];
  if (rec.form === "leak-check" && rec.report) {
    blocks.push(`Breakdown sent to the visitor:\n\n${leakRowsText(rec)}`);
  }
  const inner =
    (rec.form === "sponsors"
      ? `<p>New sponsor inquiry, received ${esc(rec.received_at)}. <strong>Action owed:</strong> approve the name/logo, then send this person their payment link within one business day (the page promised it).</p>`
      : `<p>New ${esc(rec.form)} submission, received ${esc(rec.received_at)}.</p>`) +
    fieldsTableHtml(rec.fields) +
    (rec.form === "leak-check" && rec.report ? `<h3 style="font-size:16px;margin:18px 0 6px">Breakdown sent to the visitor</h3>${leakRowsHtml(rec)}` : "");
  return { subject: title, text: wrapText(title, blocks), html: wrapHtml(title, inner) };
}

// One follow-up in the promised sequence. Short, specific to the
// visitor's own numbers, and honest about where it sits in the run.
export function followupEmailFor(rec, step, { unsubscribeUrl = null } = {}) {
  const first = firstName(rec);
  const total = FOLLOWUP_DAYS[rec.form]?.length ?? 0;
  const last = step >= total;
  let title, blocks, inner;
  if (rec.form === "leak-check" && rec.report) {
    const big = rec.report.biggest;
    const angles = [
      `Still thinking about the ${big.name.toLowerCase()} number? Yours came out at ${money(big.low)}–${money(big.high)}/yr. That's the one we'd fix first — one leak, one fix, live in 7 days.`,
      `Quick bit of math from your report: your total came to ${money(rec.report.totalLo)}–${money(rec.report.totalHi)}/yr across the leaks we can plug today. Most of it is usually the biggest one — for you, ${big.name.toLowerCase()}.`,
      `No pressure either way — if the timing's wrong, the report you saved keeps. If it's right, the audit call is 20 minutes and you'll leave knowing exactly what the fix costs and does.`,
      `Last one from us. Your Leak Check report put ${money(rec.report.totalLo)}–${money(rec.report.totalHi)}/yr on the table. If you want it plugged, the door's open; if not, thanks for running the numbers with us.`,
    ];
    title = `Your Leak Check — follow-up ${step} of ${total}`;
    const body = angles[Math.min(step - 1, angles.length - 1)];
    blocks = [
      `Hi ${first} — ${body}`,
      `Book your audit call: ${BOOKING_URL}`,
      last ? `That's the last follow-up — we stop here unless you reply.` : `We'll stop after ${total} of these unless you reply.`,
    ];
    inner =
      `<p>Hi ${esc(first)} — ${esc(body)}</p>` +
      `<p><a href="${BOOKING_URL}">Book your audit call</a></p>` +
      `<p style="color:#555;font-size:14px">${last ? "That's the last follow-up — we stop here unless you reply." : `We'll stop after ${total} of these unless you reply.`}</p>` +
      unsubHtml(unsubscribeUrl);
  } else {
    const angles = [
      `Your mini-assessment answers are with us — this is the short sequence we mentioned. If anything in your answers has already changed, just reply and tell us.`,
      `One useful next step for most people who take the assessment: a 20-minute audit call where we walk your answers and name the first fix. No pitch deck, no pressure.`,
      `Last one from us on this. If the timing is better later, your answers are on record and we can pick up where we left off — just reply to this email.`,
    ];
    title = `Your mini-assessment — follow-up ${step} of ${total}`;
    const body = angles[Math.min(step - 1, angles.length - 1)];
    blocks = [
      `Hi ${first} — ${body}`,
      `Book a call: ${BOOKING_URL}`,
      last ? `That's the last follow-up — we stop here unless you reply.` : `We'll stop after ${total} of these unless you reply.`,
    ];
    inner =
      `<p>Hi ${esc(first)} — ${esc(body)}</p>` +
      `<p><a href="${BOOKING_URL}">Book a call</a></p>` +
      `<p style="color:#555;font-size:14px">${last ? "That's the last follow-up — we stop here unless you reply." : `We'll stop after ${total} of these unless you reply.`}</p>` +
      unsubHtml(unsubscribeUrl);
  }
  return { subject: title, text: wrapText(title, blocks) + unsubLine(unsubscribeUrl), html: wrapHtml(title, inner) };
}

// ---- processing (sender injected) -------------------------------------
// send: async ({to, subject, text, html, headers}) ->
//   { ok:true, provider_id } | { ok:false, error }
function emailForWork(rec, work, unsubscribeUrlFor) {
  if (work.kind === "visitor" || work.kind === "followup") {
    const unsub = unsubscribeUrlFor(rec);
    const body = work.kind === "visitor"
      ? visitorEmailFor(rec, { unsubscribeUrl: unsub })
      : followupEmailFor(rec, work.step, { unsubscribeUrl: unsub });
    const mail = { to: rec.email, ...body };
    // RFC 8058 one-click unsubscribe, matching the in-body link.
    if (unsub) mail.headers = { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
    return mail;
  }
  return null; // business handled by caller (needs the inbox address)
}

// Attempt every send owed on a fresh submission. Mutates the record;
// returns per-kind outcomes. The business notification is addressed
// by the caller's businessInbox.
export async function processSubmission(deps, rec, nowMs) {
  const outcomes = {};
  for (const work of dueWork(rec, nowMs)) {
    if (work.kind === "followup") continue; // follow-ups belong to the tick
    const mail = work.kind === "business"
      ? { to: deps.businessInbox, replyTo: rec.email ?? undefined, ...businessEmailFor(rec) }
      : emailForWork(rec, work, deps.unsubscribeUrlFor);
    if (!mail || !mail.to) continue;
    let outcome;
    try { outcome = await deps.send(mail); } catch (e) { outcome = { ok: false, error: String(e?.message || e).slice(0, 300) }; }
    applyOutcome(rec, work, outcome, nowMs);
    outcomes[work.kind] = outcome;
  }
  return outcomes;
}

// One tick over the live records: retries owed initial sends and
// fires due follow-ups. Mutates records; returns a report. Records
// the caller should drop from the scan index are in `finished`.
export async function processQueue(deps, records, nowMs) {
  const report = { scanned: records.length, retried: 0, followups_sent: 0, followups_failed: 0, sends_failed: 0, finished: [] };
  for (const rec of records) {
    for (const work of dueWork(rec, nowMs)) {
      const mail = work.kind === "business"
        ? { to: deps.businessInbox, replyTo: rec.email ?? undefined, ...businessEmailFor(rec) }
        : emailForWork(rec, work, deps.unsubscribeUrlFor);
      if (!mail || !mail.to) continue;
      let outcome;
      try { outcome = await deps.send(mail); } catch (e) { outcome = { ok: false, error: String(e?.message || e).slice(0, 300) }; }
      applyOutcome(rec, work, outcome, nowMs);
      if (work.kind === "followup") {
        if (outcome?.ok) report.followups_sent++; else report.followups_failed++;
      } else {
        report.retried++;
        if (!outcome?.ok) report.sends_failed++;
      }
    }
    if (recordFinished(rec)) report.finished.push(rec.id);
  }
  return report;
}
