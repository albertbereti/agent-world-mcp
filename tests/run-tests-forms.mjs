// FORMS — Item 5 Option A gate suite: the site forms' mail pipe
// (src/forms.mjs) + its host wiring in worker.mjs.
//   1. A leak-check submission normalises with its computed report
//      intact (numbers the visitor email must carry).
//   2. Bad email / unknown form / oversized fields are refused.
//   3. The honeypot is surfaced (host drops it silently).
//   4. The visitor email carries the totals, the biggest leak, the
//      math lines and the source — the promised breakdown.
//   5. User strings are HTML-escaped in the HTML body.
//   6. The business email carries every submitted field.
//   7. Follow-up plans match the pages' promises exactly.
//   8. dueWork / applyOutcome: sends owed until confirmed; bounded
//      retries; a stopped record never yields a follow-up.
//   9. processSubmission with a stub sender sends visitor+business.
//  10. processQueue fires a due follow-up and retires the record.
//  11. Source pins: worker.mjs routes the three /forms paths, the
//      Cron calls the forms tick, wrangler routes the public paths.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const F = await import(pathToFileURL(join(here, "../src/forms.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const NOW = Date.parse("2026-12-22T12:00:00.000Z");

const LEAK_BODY = {
  form: "leak-check", name: "<b>Jane</b> <script>alert(1)</script>", email: "Jane@SmithPlumbing.com",
  fields: { name: "Jane", email: "jane@smithplumbing.com", industry: "plumbing", leads_per_week: "20", leak_total_lo: "48000", leak_total_hi: "121000", biggest_leak: "Missed calls & unanswered inquiries" },
  report: {
    totalLo: 48000, totalHi: 121000,
    biggest: { name: "Missed calls & unanswered inquiries", low: 30000, high: 76000, plug: "Sprint fix A", math: ["1,040 leads/yr × 3%–8% unanswered"], src: "CallRail, 2026" },
    leaks: [
      { name: "Missed calls & unanswered inquiries", low: 30000, high: 76000, plug: "Sprint fix A", math: ["1,040 leads/yr × 3%–8% unanswered", "= $30,000–$76,000/yr"], src: "CallRail, 2026" },
      { name: "Slow follow-up", low: 18000, high: 45000, plug: "Sprint fix B", math: ["= $18,000–$45,000/yr"], src: "Lead Connect, 2024" },
    ],
  },
};

await acheck("leak-check submission normalises with its report intact", async () => {
  const r = F.normaliseSubmission(LEAK_BODY);
  assert.equal(r.ok, true);
  assert.equal(r.value.email, "jane@smithplumbing.com"); // lowercased
  assert.equal(r.value.report.totalLo, 48000);
  assert.equal(r.value.report.leaks.length, 2);
  assert.equal(r.value.report.biggest.name, "Missed calls & unanswered inquiries");
});

await acheck("bad email, unknown form and oversized fields are refused", async () => {
  assert.equal(F.normaliseSubmission({ form: "leak-check", email: "nope", fields: {}, report: LEAK_BODY.report }).error, "invalid_email");
  assert.equal(F.normaliseSubmission({ form: "sprint", email: "a@b.com", fields: {} }).error, "unknown_form");
  const bigFields = {}; for (let i = 0; i < 30; i++) bigFields["f" + i] = "y".repeat(2000);
  assert.equal(F.normaliseSubmission({ form: "quick-wins", email: "a@b.com", fields: bigFields }).error, "fields_too_large");
  assert.equal(F.normaliseSubmission({ form: "leak-check", email: "a@b.com", fields: {} }).error, "invalid_report");
  assert.equal(F.normaliseSubmission({ form: "leak-check", email: "a@b.com", fields: {}, report: { totalLo: "lots", totalHi: 5, leaks: [{}] } }).ok, false);
});

await acheck("honeypot is surfaced for the host to drop", async () => {
  const r = F.normaliseSubmission({ form: "quick-wins", email: "bot@spam.example", fields: {}, _hp: "http://spam" });
  assert.equal(r.ok, true);
  assert.equal(r.honeypot, true);
});

await acheck("visitor email carries the promised breakdown (totals, biggest, math, source)", async () => {
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_test1", NOW);
  const mail = F.visitorEmailFor(rec, { unsubscribeUrl: "https://thatseasier.com/forms/unsubscribe?s=frm_test1&t=tok" });
  for (const needle of ["$48,000", "$121,000", "Missed calls & unanswered inquiries", "1,040 leads/yr", "CallRail, 2026", "Sprint fix A", "up to 4 short follow-ups over 10 days"]) {
    assert.ok(mail.text.includes(needle), `text missing: ${needle}`);
    assert.ok(mail.html.includes(needle.replace(/&/g, "&amp;")), `html missing: ${needle}`);
  }
  assert.ok(mail.html.includes("https://thatseasier.com/forms/unsubscribe?s=frm_test1&amp;t=tok"));
  assert.ok(mail.subject.includes("$48,000"));
});

await acheck("user strings are HTML-escaped in email HTML", async () => {
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_test2", NOW);
  const mail = F.visitorEmailFor(rec, {});
  assert.ok(!mail.html.includes("<script>alert(1)</script>"));
  assert.ok(!mail.html.includes("<b>Jane</b>"));
  assert.ok(mail.html.includes("&lt;b&gt;Jane&lt;/b&gt;"));
});

await acheck("business email carries every submitted field", async () => {
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_test3", NOW);
  const mail = F.businessEmailFor(rec);
  for (const needle of ["leads_per_week: 20", "leak_total_lo: 48000", "biggest_leak: Missed calls"]) {
    assert.ok(mail.text.includes(needle), `business text missing: ${needle}`);
  }
  assert.ok(mail.subject.includes("Leak Check lead"));
  assert.ok(mail.subject.includes("$48,000"));
});

await acheck("follow-up plans match the pages' promises exactly", async () => {
  const lc = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_p1", NOW);
  assert.deepEqual(lc.followups.map((f) => f.day), [2, 5, 8, 10]);
  const q = F.newSubmissionRecord(F.normaliseSubmission({ form: "questionnaire", name: "Jo", email: "jo@x.com", fields: { industry: "dentists" } }).value, "frm_p2", NOW);
  assert.deepEqual(q.followups.map((f) => f.day), [2, 5, 9]);
  const qw = F.newSubmissionRecord(F.normaliseSubmission({ form: "quick-wins", name: "Jo", email: "jo@x.com", fields: { funnel: "quick-wins-pack" } }).value, "frm_p3", NOW);
  assert.deepEqual(qw.followups, []);
  // Track-2 questionnaire (no visitor email): business-only, no sequence.
  const t2 = F.normaliseSubmission({ form: "questionnaire", name: "", email: "", fields: { track2_token: "tok123", track2_name: "Sam" } });
  assert.equal(t2.ok, true);
  assert.equal(t2.value.email, null);
  const t2rec = F.newSubmissionRecord(t2.value, "frm_p4", NOW);
  assert.deepEqual(t2rec.pending, ["business"]);
  assert.deepEqual(t2rec.followups, []);
});

await acheck("dueWork/applyOutcome: owed until confirmed, bounded retries, stop honoured", async () => {
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_w1", NOW);
  assert.deepEqual(F.dueWork(rec, NOW).map((w) => w.kind), ["visitor", "business"]);
  F.applyOutcome(rec, { kind: "visitor" }, { ok: true, provider_id: "p1" }, NOW);
  assert.deepEqual(F.dueWork(rec, NOW).map((w) => w.kind), ["business"]);
  // business fails 3x -> terminal, no longer due, error kept on record
  for (let i = 0; i < 3; i++) F.applyOutcome(rec, { kind: "business" }, { ok: false, error: "HTTP 500" }, NOW);
  assert.deepEqual(F.dueWork(rec, NOW), []);
  assert.ok(rec.send_errors.business.includes("gave up after 3 attempts"));
  // follow-up 1 due at day 2, not before
  assert.deepEqual(F.dueWork(rec, NOW + 1 * F.DAY_MS), []);
  assert.deepEqual(F.dueWork(rec, NOW + 2 * F.DAY_MS).map((w) => `${w.kind}:${w.step}`), ["followup:1"]);
  // stop: pending follow-ups cancelled, never due again
  F.stopRecord(rec, NOW + 2 * F.DAY_MS);
  assert.deepEqual(F.dueWork(rec, NOW + 10 * F.DAY_MS), []);
  assert.equal(F.recordFinished(rec), true);
});

await acheck("processSubmission sends visitor + business via the injected sender", async () => {
  const sent = [];
  const deps = { businessInbox: "inbox@example.com", unsubscribeUrlFor: (r) => `https://thatseasier.com/forms/unsubscribe?s=${r.id}&t=t`, send: async (m) => { sent.push(m); return { ok: true, provider_id: "pid" }; } };
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_s1", NOW);
  const outcomes = await F.processSubmission(deps, rec, NOW);
  assert.equal(outcomes.visitor.ok, true);
  assert.equal(outcomes.business.ok, true);
  assert.equal(sent.length, 2);
  assert.equal(sent.find((m) => m.to === "jane@smithplumbing.com").subject.includes("$48,000"), true);
  assert.equal(sent.find((m) => m.to === "inbox@example.com").replyTo, "jane@smithplumbing.com");
  assert.deepEqual(rec.pending, []);
  // A failing sender leaves the send pending for the tick — never faked.
  const rec2 = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_s2", NOW);
  const failDeps = { ...deps, send: async () => ({ ok: false, error: "HTTP 500" }) };
  const out2 = await F.processSubmission(failDeps, rec2, NOW);
  assert.equal(out2.visitor.ok, false);
  assert.deepEqual(rec2.pending, ["visitor", "business"]);
});

await acheck("processQueue fires a due follow-up, retries owed sends, retires finished records", async () => {
  const sent = [];
  const deps = { businessInbox: "inbox@example.com", unsubscribeUrlFor: (r) => `https://thatseasier.com/forms/unsubscribe?s=${r.id}&t=t`, send: async (m) => { sent.push(m); return { ok: true, provider_id: "pid" }; } };
  const rec = F.newSubmissionRecord(F.normaliseSubmission(LEAK_BODY).value, "frm_q1", NOW);
  await F.processSubmission(deps, rec, NOW);
  sent.length = 0;
  const early = await F.processQueue(deps, [rec], NOW + 1 * F.DAY_MS);
  assert.equal(early.followups_sent, 0);
  const rep = await F.processQueue(deps, [rec], NOW + 2 * F.DAY_MS);
  assert.equal(rep.followups_sent, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].subject.includes("follow-up 1 of 4"));
  assert.equal(rec.followups[0].status, "sent");
  // last follow-up copy says it's the last
  const last = F.followupEmailFor(rec, 4, { unsubscribeUrl: "https://x" });
  assert.ok(last.text.includes("last follow-up"));
});

await acheck("host wiring pins: /forms routes, cron tick, wrangler routes", async () => {
  const worker = readFileSync(join(here, "../src/worker.mjs"), "utf8");
  for (const p of ['"/forms/submit"', '"/forms/tick"', '"/forms/unsubscribe"']) {
    assert.ok(worker.includes(p), `worker.mjs missing route ${p}`);
  }
  assert.ok(worker.includes('boardPath.startsWith("/forms/unsubscribe/")'), "unsubscribe dispatch must take the path-based subpaths too");
  assert.ok(worker.includes("forms-tick"), "scheduled() must call the forms tick");
  assert.ok(worker.includes("RESEND_API_KEY"), "sender key must come from the Worker secret");
  const wrangler = readFileSync(join(here, "../wrangler.jsonc"), "utf8");
  assert.ok(wrangler.includes("thatseasier.com/forms/submit"), "wrangler route for /forms/submit");
  assert.ok(wrangler.includes("thatseasier.com/forms/unsubscribe"), "wrangler route for /forms/unsubscribe");
  // Minted unsubscribe links are path-based (this zone 404s routed
  // paths that carry a query string), so the wildcard must exist.
  assert.ok(wrangler.includes("thatseasier.com/forms/unsubscribe/*"), "wrangler wildcard route for path-based unsubscribe links");
  assert.ok(worker.includes("/forms/unsubscribe/${encodeURIComponent(rec.id)}/${t}"), "unsubscribe links are minted path-based");
});

await acheck("sponsors form: accepted, no automated sequence, honest copy both ways", async () => {
  const body = { form: "sponsors", name: "Sam Reyes", email: "sam@example.com", fields: { tier: "Backer — US$250 one-time", organisation: "Reyes Studio", website: "https://reyes.example", message: "Logo attached by email." } };
  const n = F.normaliseSubmission(body);
  assert.equal(n.ok, true);
  const rec = F.newSubmissionRecord(n.value, "frm_sp1", NOW);
  // No follow-up sequence: the page promises a human reply with the
  // payment link within one business day — nothing automated.
  assert.deepEqual(rec.followups, []);
  assert.deepEqual(rec.pending, ["visitor", "business"]);
  const v = F.visitorEmailFor(rec, { unsubscribeUrl: "https://x" });
  assert.ok(v.subject.includes("sponsor inquiry"), "visitor subject names the inquiry");
  assert.ok(v.text.includes("one business day"), "visitor copy carries the promised timeline");
  assert.ok(v.text.includes("Backer"), "visitor copy carries their tier");
  assert.ok(!v.text.includes("Quick-Wins"), "visitor copy must not fall through to quick-wins");
  const b = F.businessEmailFor(rec);
  assert.ok(b.subject.startsWith("Sponsor inquiry:"), "business subject is a sponsor inquiry");
  assert.ok(b.subject.includes("Backer"), "business subject carries the tier");
  assert.ok(b.text.includes("payment link within one business day"), "business copy names the action owed");
  // End to end through the injected sender: exactly the two initial sends.
  const sent = [];
  const deps = { businessInbox: "inbox@example.com", unsubscribeUrlFor: (r) => `https://thatseasier.com/forms/unsubscribe?s=${r.id}&t=t`, send: async (m) => { sent.push(m); return { ok: true, provider_id: "pid" }; } };
  const outcomes = await F.processSubmission(deps, rec, NOW);
  assert.equal(outcomes.visitor.ok, true);
  assert.equal(outcomes.business.ok, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(rec.pending, []);
  assert.equal(F.recordFinished(rec), true);
});

console.log(`PASS ${passed} checks — forms`);
