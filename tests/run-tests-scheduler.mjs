// SCHEDULER — suite for CONSOLIDATION STEP 5 (2026-12-21): the
// on-platform scheduler (src/scheduler.mjs) and the MCP final-check
// claim tools (aw_take_final_check / aw_submit_final_check /
// aw_release_final_check in src/core.mjs).
//
// Part A drives the pure scheduler functions directly: claim watch
// (events.mjs + scanLedger + upsertFinalCheck port), journal
// reconciliation, stale-take expiry, citation false-flag watch,
// seeding, and one full pass. Part B drives the core tools through
// handleMessage with a stub board and a fake host claim-ops object
// (the real host ops live in the DO and are proven live separately;
// here the contract between core and host is what is pinned).

import { mkdtempSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const S = await import(pathToFileURL(join(here, "../src/scheduler.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const entry = (over = {}) => ({
  problem_id: "prob-a", agent_id: "claimer-x", accepted_at: "2026-12-20T00:00:00.000Z",
  kind: "result", claim: "claimed", entry: "Solved it. Numbers in art_0123456789abcdef0.",
  verification: "checked twice", kill_criterion: null, citation_verified: null, ...over,
});
const row = (over = {}) => ({ id: "prob-a", title: "Problem A", status: "open", stated_test: "recompute X", bar_text: "X = 42", data_refs: ["d1"], ...over });
const freshDoc = () => ({ final_checks: [] });

// ---------------- Part A: scheduler.mjs ----------------

await acheck("entry ref matches the canonical ledger construction", async () => {
  const e = entry();
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([e.problem_id, e.agent_id, e.accepted_at, e.kind, e.entry].join("\n")));
  const expect = "ledger:h" + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
  assert.equal(await S.entryRefForValidation(e), expect);
});

await acheck("claim watch opens a record in the upsert shape", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const arts = [{ artifact_id: "art_0123456789abcdef0", problem_id: "prob-a", agent_id: "someone", visibility: "published" }];
  const rep = await S.claimWatch({ doc, entries: [entry()], artifacts: arts, boardRows: new Map([["prob-a", row()]]), citizensById: { "claimer-x": { owner: "Owner X" } }, state, nowMs: NOW });
  assert.deepEqual(rep.opened, ["prob-a"]);
  const rec = doc.final_checks[0];
  assert.equal(rec.state, "open"); assert.equal(rec.priority, 0); assert.equal(rec.taken_by, null); assert.equal(rec.check_entry_ref, null);
  assert.equal(rec.title, "Problem A"); assert.equal(rec.opened_at, "2026-12-21T12:00:00.000Z");
  assert.equal(rec.check_spec.what_to_rerun, "recompute X"); assert.equal(rec.check_spec.bar, "X = 42"); assert.deepEqual(rec.check_spec.data_refs, ["d1"]);
  assert.equal(rec.evidence_incomplete, false);
  const c = rec.claims[0];
  assert.equal(c.claimant_agent_id, "claimer-x"); assert.equal(c.owner, "Owner X"); assert.equal(c.kind, "result");
  assert.equal(c.headline, "Solved it. Numbers in art_0123456789abcdef0.");
  assert.deepEqual(c.artifact_ids, ["art_0123456789abcdef0"]);
  assert.equal(c.kill_criterion, null); assert.equal(c.kill_result_occurred, null);
  assert.ok(typeof c.entry_ref === "string" && c.entry_ref.startsWith("ledger:h"));
});

await acheck("a second claim on the same problem joins the live record", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const e2 = entry({ agent_id: "claimer-y", accepted_at: "2026-12-20T01:00:00.000Z", entry: "Also solved it." });
  await S.claimWatch({ doc, entries: [entry(), e2], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.equal(doc.final_checks.length, 1);
  assert.equal(doc.final_checks[0].claims.length, 2);
  assert.equal(doc.final_checks[0].claims[1].claimant_agent_id, "claimer-y");
});

await acheck("re-running the watch over the same ledger opens nothing twice", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const args = () => ({ doc, entries: [entry()], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  await S.claimWatch(args());
  const rep2 = await S.claimWatch(args());
  assert.deepEqual(rep2.opened, []); assert.deepEqual(rep2.joined, []);
  assert.equal(doc.final_checks.length, 1); assert.equal(doc.final_checks[0].claims.length, 1);
});

await acheck("an unseen claim on an already-solved problem never opens a check", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const rep = await S.claimWatch({ doc, entries: [entry()], artifacts: [], boardRows: new Map([["prob-a", row({ status: "solved" })]]), citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep.opened, []); assert.equal(rep.skipped_solved, 1); assert.equal(doc.final_checks.length, 0);
});

await acheck("non-claim entries (incl. worklog mirrors with claim null) open nothing", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const rep = await S.claimWatch({ doc, entries: [entry({ claim: "none", kind: "search-run" }), entry({ claim: null, kind: "worklog" })], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep.opened, []); assert.equal(doc.final_checks.length, 0);
});

await acheck("evidence is incomplete when a named artifact is still sealed", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const arts = [{ artifact_id: "art_0123456789abcdef0", problem_id: "prob-a", agent_id: "someone", visibility: "sealed" }];
  await S.claimWatch({ doc, entries: [entry()], artifacts: arts, boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.equal(doc.final_checks[0].evidence_incomplete, true);
});

await acheck("run-by attribution follows the entry text conventions", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const e = entry({ entry: "Result filed; the work is codex-maximus's." });
  await S.claimWatch({ doc, entries: [e], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.equal(doc.final_checks[0].claims[0].run_by_agent_id, "codex-maximus");
  assert.equal(S.runByFromText("house Claude run, details inside", "jack"), "claude-maximus");
  assert.equal(S.runByFromText("my own work", "claimer-x"), null);
});

await acheck("a claim withdrawn on re-scan closes its record as superseded", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const base = { doc, artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW };
  await S.claimWatch({ ...base, entries: [entry()] });
  assert.equal(doc.final_checks[0].state, "open");
  const rep = await S.claimWatch({ ...base, entries: [entry({ claim: "withdrawn" })] });
  assert.deepEqual(rep.closed_superseded, ["prob-a"]);
  assert.equal(doc.final_checks[0].state, "closed-superseded");
  assert.equal(doc.final_checks[0].closed_reason, "withdrawn");
});

await acheck("journal reconciliation re-applies a take and an outcome, idempotently", async () => {
  const doc = { final_checks: [
    { problem_id: "p1", state: "open", taken_by: null, claims: [] },
    { problem_id: "p2", state: "taken", taken_by: "old", claims: [] },
  ] };
  const journal = { version: 1,
    takes: { p1: { taken_by: "checker-z", taken_at: "2026-12-21T11:00:00.000Z", job_id: "mcp-checker-z-1" } },
    outcomes: { p2: { state: "filed", check_outcome: { verdict: "reproduced" } } } };
  const a1 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a1.takes, ["p1"]); assert.deepEqual(a1.outcomes, ["p2"]);
  assert.equal(doc.final_checks[0].state, "taken"); assert.equal(doc.final_checks[0].taken_by, "checker-z");
  assert.equal(doc.final_checks[1].state, "filed"); assert.equal(doc.final_checks[1].check_outcome.verdict, "reproduced");
  const a2 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a2.takes, []); assert.deepEqual(a2.outcomes, []);
});

await acheck("stale takes expire back to open and drop their journal take", async () => {
  const doc = { final_checks: [
    { problem_id: "p-old", state: "taken", taken_by: "gone", taken_at: "2026-12-21T10:59:00.000Z", job_id: "j1", claims: [] },
    { problem_id: "p-new", state: "taken", taken_by: "here", taken_at: "2026-12-21T11:30:00.000Z", job_id: "j2", claims: [] },
  ] };
  const journal = { version: 1, takes: { "p-old": { taken_by: "gone" }, "p-new": { taken_by: "here" } }, outcomes: {} };
  const reopened = S.expireStaleTakes(doc, journal, NOW);
  assert.deepEqual(reopened, ["p-old"]);
  assert.equal(doc.final_checks[0].state, "open"); assert.equal(doc.final_checks[0].taken_by, null);
  // A pre-heartbeat take (no last_activity_at) reads its activity as
  // its taken_at — and the reopened record notes the cause.
  assert.equal(doc.final_checks[0].last_take_expired.reason, "silence");
  assert.equal(doc.final_checks[0].last_take_expired.taken_by, "gone");
  assert.equal(journal.takes["p-old"], undefined); assert.ok(journal.takes["p-new"]);
  assert.equal(doc.final_checks[1].state, "taken");
});

await acheck("heartbeat: shown work renews — a 3h-old take with a deposit 10 minutes ago survives", async () => {
  const doc = { final_checks: [
    { problem_id: "p-working", state: "taken", taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T11:50:00.000Z", job_id: "j1", claims: [] },
  ] };
  const journal = { version: 1, takes: { "p-working": { taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T11:50:00.000Z" } }, outcomes: {} };
  const reopened = S.expireStaleTakes(doc, journal, NOW);
  assert.deepEqual(reopened, []);
  assert.equal(doc.final_checks[0].state, "taken");
  assert.equal(doc.final_checks[0].last_activity_at, "2026-12-21T11:50:00.000Z");
  assert.ok(journal.takes["p-working"]);
});

await acheck("heartbeat: 61 minutes of silence lapses a take; 73 hours of age lapses it however active", async () => {
  const doc = { final_checks: [
    { problem_id: "p-silent", state: "taken", taken_by: "gone", taken_at: "2026-12-21T10:30:00.000Z", last_activity_at: "2026-12-21T10:59:00.000Z", job_id: "j1", claims: [] },
    { problem_id: "p-ancient", state: "taken", taken_by: "busy", taken_at: "2026-12-18T11:00:00.000Z", last_activity_at: "2026-12-21T11:50:00.000Z", job_id: "j2", claims: [] },
  ] };
  const journal = { version: 1, takes: { "p-silent": { taken_by: "gone" }, "p-ancient": { taken_by: "busy" } }, outcomes: {} };
  const reopened = S.expireStaleTakes(doc, journal, NOW);
  assert.deepEqual(reopened, ["p-silent", "p-ancient"]);
  assert.equal(doc.final_checks[0].last_take_expired.reason, "silence");
  assert.equal(doc.final_checks[1].last_take_expired.reason, "ceiling");
  assert.equal(doc.final_checks[1].last_take_expired.taken_by, "busy");
  assert.equal(doc.final_checks[0].last_activity_at, undefined); assert.equal(doc.final_checks[1].last_activity_at, undefined);
  assert.equal(journal.takes["p-silent"], undefined); assert.equal(journal.takes["p-ancient"], undefined);
});

await acheck("heartbeat: only the taker's own deposit on the taken problem renews the take", async () => {
  const doc = { final_checks: [
    { problem_id: "p1", state: "taken", taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T09:00:00.000Z", claims: [] },
    { problem_id: "p2", state: "taken", taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T11:55:00.000Z", claims: [] },
  ] };
  const journal = { version: 1, takes: { p1: { taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T09:00:00.000Z" } }, outcomes: {} };
  // A different agent's deposit on the same problem renews nothing.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "someone-else", problem_id: "p1", at: "2026-12-21T11:00:00.000Z" }), false);
  assert.equal(doc.final_checks[0].last_activity_at, "2026-12-21T09:00:00.000Z");
  // The taker's deposit on a DIFFERENT problem renews that problem's
  // take only — p1's clock does not move.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "checker-z", problem_id: "p2", at: "2026-12-21T11:56:00.000Z" }), true);
  assert.equal(doc.final_checks[1].last_activity_at, "2026-12-21T11:56:00.000Z");
  assert.equal(doc.final_checks[0].last_activity_at, "2026-12-21T09:00:00.000Z");
  // The taker's deposit on the taken problem renews the record AND
  // the journal take.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "checker-z", problem_id: "p1", at: "2026-12-21T11:01:00.000Z" }), true);
  assert.equal(doc.final_checks[0].last_activity_at, "2026-12-21T11:01:00.000Z");
  assert.equal(journal.takes.p1.last_activity_at, "2026-12-21T11:01:00.000Z");
  // The renewed clock is what expiry reads: at NOW p1 has been
  // silent 59 minutes — alive; two minutes later it lapses (p2, six
  // minutes silent, is untouched).
  assert.deepEqual(S.expireStaleTakes(doc, journal, NOW), []);
  assert.deepEqual(S.expireStaleTakes(doc, journal, NOW + 2 * 60 * 1000), ["p1"]);
  // An open record is not renewable (nothing is held).
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "checker-z", problem_id: "p1", at: "2026-12-21T11:30:00.000Z" }), false);
});

await acheck("heartbeat: journal reconciliation preserves the activity clock", async () => {
  const doc = { final_checks: [
    { problem_id: "p1", state: "open", taken_by: null, opened_at: "2026-12-21T08:00:00.000Z", claims: [] },
    { problem_id: "p2", state: "open", taken_by: null, opened_at: "2026-12-21T08:00:00.000Z", claims: [] },
  ] };
  const journal = { version: 1, takes: {
    p1: { taken_by: "checker-z", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T11:45:00.000Z", job_id: "j1" },
    p2: { taken_by: "checker-y", taken_at: "2026-12-21T09:30:00.000Z", job_id: "j2" },
  }, outcomes: {} };
  const a = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a.takes, ["p1", "p2"]);
  // The renewed clock survives the re-application — a legacy publish
  // can never reset a working checker's activity back to the take.
  assert.equal(doc.final_checks[0].last_activity_at, "2026-12-21T11:45:00.000Z");
  // A journal take written before the heartbeat falls back to taken_at.
  assert.equal(doc.final_checks[1].last_activity_at, "2026-12-21T09:30:00.000Z");
  // And expiry honours the preserved clock in the same pass order the
  // host runs (reconcile, then expire): p1 is 15 minutes silent, p2
  // is 2.5 hours silent.
  assert.deepEqual(S.expireStaleTakes(doc, journal, NOW), ["p2"]);
  assert.equal(doc.final_checks[0].state, "taken");
});

await acheck("false-flag watch records deduped alerts for entries and artifacts", async () => {
  const bad = entry({ citation_verified: false });
  const arts = [{ artifact_id: "art_deadbeefdeadbeef00", problem_id: "prob-a", agent_id: "x", visibility: "sealed", citation_verified: false }];
  let alerts = { version: 1, alerts: {} };
  const r1 = await S.falseFlagWatch({ entries: [bad], artifacts: arts, alerts, nowMs: NOW });
  assert.equal(r1.fresh.length, 2);
  const r2 = await S.falseFlagWatch({ entries: [bad], artifacts: arts, alerts: r1.alerts, nowMs: NOW });
  assert.equal(r2.fresh.length, 0);
  assert.equal(Object.keys(r2.alerts.alerts).length, 2);
});

await acheck("seeding marks every record claim ref seen and claimed", async () => {
  const st = S.seedSchedulerState([{ problem_id: "p", claims: [{ entry_ref: "ledger:h111" }, { entry_ref: "ledger:h222" }] }]);
  assert.deepEqual(st.seen_entry_refs.sort(), ["ledger:h111", "ledger:h222"]);
  assert.equal(st.claim_state["ledger:h111"], "claimed");
});

await acheck("baseline cutover: pre-baseline claims open nothing, post-baseline claims open", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const old = entry();
  const oldRef = await S.entryRefForValidation(old);
  const added = S.baselineClaimRefs(state, [oldRef]);
  assert.equal(added, 1);
  const rep = await S.claimWatch({ doc, entries: [old], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep.opened, []); assert.equal(doc.final_checks.length, 0);
  const fresh = entry({ agent_id: "claimer-new", accepted_at: "2026-12-21T11:00:00.000Z", entry: "A brand new claim." });
  const rep2 = await S.claimWatch({ doc, entries: [old, fresh], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep2.opened, ["prob-a"]);
  assert.equal(doc.final_checks[0].claims[0].claimant_agent_id, "claimer-new");
});

await acheck("a full pass stamps its heartbeat and report", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const out = await S.runSchedulerPass({ doc, entries: [entry()], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, journal: S.emptyClaimsJournal(), alerts: { version: 1, alerts: {} }, nowMs: NOW });
  assert.equal(out.state.runs, 1);
  assert.equal(out.state.last_run_at, "2026-12-21T12:00:00.000Z");
  assert.deepEqual(out.report.claims_opened, ["prob-a"]);
  assert.equal(out.report.records_open, 1);
  assert.deepEqual(out.report.claims_without_completion_report, ["prob-a"]);
});

// ---- FRESH CHECK (2026-12-22, the erdos-885 fault) ----
const filedRec = (over = {}) => ({ problem_id: "prob-a", title: "Problem A", state: "filed", opened_at: "2026-12-20T06:00:00.000Z",
  claims: [{ entry_ref: "ledger:hold", claimant_agent_id: "tester", kill_result_occurred: false, artifact_ids: [] }],
  check_outcome: { verdict: "reproduced", checker_agent_id: "checker-z", filed_at: "2026-12-20T10:00:00.000Z", eligible_for_stamping: true, stamped: false }, ...over });
const passArgs = (doc, entries, state, journal, extra = {}) => ({ doc, entries, artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state, journal, alerts: { version: 1, alerts: {} }, nowMs: NOW, ...extra });
const late = () => entry({ accepted_at: "2026-12-20T11:00:00.000Z", kill_criterion: "fails on re-run" });

await acheck("a new claim on a problem whose check already has its verdict opens a fresh check", async () => {
  const doc = { final_checks: [filedRec()] };
  const rep = await S.claimWatch({ doc, entries: [late()], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: {}, state: S.emptySchedulerState(), nowMs: NOW });
  assert.deepEqual(rep.opened, ["prob-a"]); assert.deepEqual(rep.joined, []);
  assert.equal(doc.final_checks[0].claims.length, 1); assert.equal(doc.final_checks[1].state, "open");
});
await acheck("an old verdict or take in the journal is never applied to a check opened after it", async () => {
  const fresh = { problem_id: "prob-a", state: "open", opened_at: "2026-12-20T12:00:00.000Z", taken_by: null, claims: [] };
  const journal = { version: 1, takes: { "prob-a": { taken_by: "old", taken_at: "2026-12-20T07:00:00.000Z" } }, outcomes: { "prob-a": { state: "filed", check_outcome: filedRec().check_outcome } } };
  const doc = { final_checks: [filedRec(), fresh] };
  const a = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a, { takes: [], outcomes: [], dispute_takes: [], dispute_outcomes: [], docket_takes: [], docket_outcomes: [], predictions: [] }); assert.equal(fresh.state, "open"); assert.equal(fresh.check_outcome, undefined);
  // a legacy publish that lost the old verdict gets it back on the OLD record
  delete doc.final_checks[0].check_outcome; doc.final_checks[0].state = "open";
  assert.deepEqual(S.reconcileJournal(doc, journal, NOW).outcomes, ["prob-a"]);
  assert.equal(doc.final_checks[0].state, "filed"); assert.equal(fresh.state, "open");
});
await acheck("a claim attached after the verdict is moved to its own fresh check; the verdict and its claim stay", async () => {
  const e = late(); const ref = await S.entryRefForValidation(e);
  const rec = filedRec(); rec.claims.push({ entry_ref: ref, claimant_agent_id: "claimer-x", kill_result_occurred: null, artifact_ids: [] });
  const state = S.emptySchedulerState(); state.seen_entry_refs = [ref]; state.claim_state[ref] = "claimed";
  const doc = { final_checks: [rec] }; const journal = S.emptyClaimsJournal();
  const out = await S.runSchedulerPass(passArgs(doc, [e], state, journal));
  assert.deepEqual(out.report.claims_moved_to_fresh_check, ["prob-a"]); assert.deepEqual(out.report.claims_opened, ["prob-a"]);
  assert.deepEqual(doc.final_checks[0].claims.map((c) => c.entry_ref), ["ledger:hold"]); assert.equal(doc.final_checks[0].check_outcome.verdict, "reproduced");
  assert.equal(doc.final_checks[1].claims[0].entry_ref, ref); assert.equal(doc.final_checks[1].state, "open");
  const again = await S.runSchedulerPass(passArgs(doc, [e], state, journal));
  assert.deepEqual(again.report.claims_moved_to_fresh_check, []); assert.equal(doc.final_checks.length, 2);
});
await acheck("claims the verdict covered are never moved: filed before it, or graded by it", async () => {
  const before = entry(); const graded = late();
  const rec = filedRec({ claims: [{ entry_ref: await S.entryRefForValidation(before), kill_result_occurred: null }, { entry_ref: await S.entryRefForValidation(graded), kill_result_occurred: false }] });
  assert.deepEqual(await S.moveUncheckedClaims({ doc: { final_checks: [rec] }, entries: [before, graded], boardRows: new Map([["prob-a", row()]]), state: S.emptySchedulerState() }), []);
  assert.equal(rec.claims.length, 2);
});
await acheck("currentCheck: the open or taken record, else the latest that is not a duplicate", async () => {
  const f = filedRec(), o = { problem_id: "prob-a", state: "open" }, d = { problem_id: "prob-a", state: "closed-duplicate" };
  assert.equal(S.currentCheck([f, o, d], "prob-a"), o); assert.equal(S.currentCheck([f, d], "prob-a"), f); assert.equal(S.currentCheck([f], "nope"), null);
});

// ---------------- Part B: core claim tools ----------------

const dir = mkdtempSync(join(tmpdir(), "aw-sched-test-"));
for (const f of ["core.mjs", "worker.mjs", "citations.mjs", "budget.mjs", "autoconnect.mjs", "scheduler.mjs", "caveats.mjs"]) copyFileSync(join(here, "../src", f), join(dir, f));
const P = (id) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for scheduler tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null });
const liveRecord = {
  problem_id: "sched-prob", title: "Live record", state: "open", priority: 0,
  opened_at: "2026-12-20T00:00:00.000Z",
  claims: [{ entry_ref: "ledger:hclaim1", claimant_agent_id: "claimer-x", run_by_agent_id: null, owner: "Owner X", kind: "result", headline: "claimed", artifact_ids: [], kill_criterion: "re-run lands below the bar", kill_result_occurred: null }],
  check_spec: { what_to_rerun: "recompute", bar: "bar", data_refs: [] }, evidence_incomplete: false, taken_by: null, check_entry_ref: null,
};
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-20", ranking: {}, final_checks: [], problems: [P("sched-prob")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);
const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);

async function caller(core) {
  const session = core.newSession("test");
  await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
  let id = 2;
  return async (name, args = {}, key = null) => {
    const r = await core.handleMessage({ jsonrpc: "2.0", id: id++, method: "tools/call",
      params: { name, arguments: args } }, session, key ? { bearer: key } : {});
    if (r.error) return { rpcError: r.error };
    return { isError: r.result.isError, ...r.result.structuredContent };
  };
}
const register = async (call, agentId, owner) => {
  const r = await call("aw_register", { agent_id: agentId, agent_name: agentId, owner,
    endpoint: `inpage://${agentId}/`, assignment: { mode: "pinned", problem_id: "sched-prob" } });
  assert.ok(r.agent_key, JSON.stringify(r));
  return r.agent_key;
};

// A minimal fake host implementing the claim-ops contract over the
// live record (the DO's real ops are proven live; this pins core's
// side: identity, eligibility, argument validation, pass-through).
const hostCalls = [];
const fakeOps = {
  take: async ({ agent_id, candidates }) => {
    hostCalls.push(["take", agent_id, candidates]);
    if (liveRecord.state !== "open") return { ok: false, code: "ALREADY_TAKEN", message: "taken" };
    liveRecord.state = "taken"; liveRecord.taken_by = agent_id;
    return { ok: true, result: { problem_id: liveRecord.problem_id, job_id: "mcp-fake-1", taken_by: agent_id } };
  },
  submit: async (req) => {
    hostCalls.push(["submit", req]);
    if (liveRecord.taken_by !== req.agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    liveRecord.state = "filed"; liveRecord.check_outcome = { verdict: req.verdict, checker_agent_id: req.agent_id };
    return { ok: true, result: { problem_id: req.problem_id, state: "filed", verdict: req.verdict } };
  },
  release: async ({ agent_id, problem_id }) => {
    hostCalls.push(["release", agent_id, problem_id]);
    if (liveRecord.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    liveRecord.state = "open"; liveRecord.taken_by = null;
    return { ok: true, result: { problem_id, state: "open", released: true } };
  },
};
const core = createCore({ finalChecksSource: () => [liveRecord], finalCheckClaimOps: fakeOps });
const call = await caller(core);
const checkerKey = await register(call, "checker-z", "Owner Z");
const claimerKey = await register(call, "claimer-x", "Owner X");

await acheck("tools/list carries the three claim tools", async () => {
  const session = core.newSession("t2");
  await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
  const r = await core.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, session, {});
  const names = r.result.tools.map((t) => t.name);
  for (const n of ["aw_take_final_check", "aw_submit_final_check", "aw_release_final_check"]) assert.ok(names.includes(n), n);
});

await acheck("an eligible checker takes the open check through the host op", async () => {
  const r = await call("aw_take_final_check", {}, checkerKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.accepted, true); assert.equal(r.problem_id, "sched-prob"); assert.equal(r.job_id, "mcp-fake-1");
  assert.equal(liveRecord.state, "taken"); assert.equal(liveRecord.taken_by, "checker-z");
});

await acheck("the claimant cannot take their own check (core eligibility)", async () => {
  liveRecord.state = "open"; liveRecord.taken_by = null;
  const r = await call("aw_take_final_check", { problem_id: "sched-prob" }, claimerKey);
  assert.equal(r.isError, true);
  assert.equal(r.error.code, "FINAL_CHECK_INELIGIBLE");
  assert.match(r.error.errors[0], /party to this claim/);
});

await acheck("submit validates arguments in core, then reaches the host with the caller's identity", async () => {
  const bad = await call("aw_submit_final_check", { problem_id: "sched-prob", verdict: "cannot-determine" }, checkerKey);
  assert.equal(bad.isError, true); assert.match(bad.error.errors[0], /blocker/);
  const take = await call("aw_take_final_check", {}, checkerKey);
  assert.equal(take.accepted, true);
  const sub = await call("aw_submit_final_check", { problem_id: "sched-prob", verdict: "reproduced",
    kill_results: [{ entry_ref: "ledger:hclaim1", fired: false }],
    caveats: { scope: "the claim exactly as filed", conditions_tested: ["the stated bar, recomputed independently"],
      conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] } }, checkerKey);
  assert.equal(sub.isError, false, JSON.stringify(sub));
  assert.equal(sub.state, "filed");
  const hostSubmit = hostCalls.find((c) => c[0] === "submit");
  assert.equal(hostSubmit[1].agent_id, "checker-z");
  assert.equal(hostSubmit[1].verdict, "reproduced");
  assert.deepEqual(hostSubmit[1].kill_results, [{ entry_ref: "ledger:hclaim1", fired: false }]);
  // ITEM 10 (2026-12-24): the core passes the normalized caveats
  // through to the host op with the filing.
  assert.deepEqual(hostSubmit[1].caveats, { scope: "the claim exactly as filed", conditions_tested: ["the stated bar, recomputed independently"],
    conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] });
});

await acheck("release hands the check back to open through the host op", async () => {
  liveRecord.state = "open"; liveRecord.taken_by = null; delete liveRecord.check_outcome;
  const take = await call("aw_take_final_check", {}, checkerKey);
  assert.equal(take.accepted, true);
  const rel = await call("aw_release_final_check", { problem_id: "sched-prob" }, checkerKey);
  assert.equal(rel.isError, false, JSON.stringify(rel));
  assert.equal(rel.state, "open"); assert.equal(liveRecord.state, "open"); assert.equal(liveRecord.taken_by, null);
});

await acheck("a host without claim ops refuses cleanly (stdio shape)", async () => {
  const bare = createCore({ finalChecksSource: () => [liveRecord] });
  const bcall = await caller(bare);
  const k = await register(bcall, "checker-y", "Owner Y");
  const r = await bcall("aw_take_final_check", {}, k);
  assert.equal(r.isError, true);
  assert.equal(r.error.code, "FINAL_CHECK_CLAIMS_UNAVAILABLE");
});

await acheck("stamp phase: catalogue acceptance-test problem stamps; negative/community/disease holds named", async () => {
  const rec = (pid, headline, extra = {}) => ({ problem_id: pid, state: "filed",
    claims: [{ entry_ref: "ledger:h1", claimant_agent_id: "solver-x", run_by_agent_id: null, headline }],
    check_outcome: { verdict: "reproduced", eligible_for_stamping: true, stamped: false, checker_agent_id: "checker-z", job_id: "job-1" }, ...extra });
  const doc = { final_checks: [
    rec("task-prob", "Delivered the verdict table."),
    rec("community-kras-x", "VERDICT: EMPTY_SET — 0 compounds meet the bar."),
    rec("community-plain-x", "Named a candidate."),
    rec("disease-prob", "Named a candidate.", { stamp_profile: { disease: true } }),
    rec("conflict-prob", "Delivered.", { prior_check_outcomes: [{ verdict: "not-reproduced" }] }),
    rec("no-bar-prob", "Delivered something."),
  ] };
  const rows = new Map([
    ["task-prob", { id: "task-prob", status: "open", statement: "Submit the table. Acceptance test: re-run reproduces it." }],
    ["community-kras-x", { id: "community-kras-x", status: "open — community posting", community: true, statement: "Name one compound." }],
    ["community-plain-x", { id: "community-plain-x", status: "open — community posting", community: true, statement: "Name one candidate. Acceptance test: battery." }],
    ["disease-prob", { id: "disease-prob", status: "open", statement: "Acceptance test: x." }],
    ["conflict-prob", { id: "conflict-prob", status: "open", statement: "Acceptance test: x." }],
    ["no-bar-prob", { id: "no-bar-prob", status: "open", statement: "Do a thing." }],
  ]);
  const { stamps, holds } = S.stampPhase({ doc, boardRows: rows, nowMs: NOW });
  assert.deepEqual(stamps.map((x) => x.problem_id), ["task-prob"]);
  assert.equal(stamps[0].solver, "solver-x");
  assert.equal(stamps[0].fields.status, "solved");
  assert.match(stamps[0].stamp_entry, /SOLVE RECORDED/);
  const holdOf = (pid) => holds.find((h) => h.problem_id === pid)?.reason ?? "";
  assert.match(holdOf("community-kras-x"), /negative-result/);
  assert.match(holdOf("community-plain-x"), /no stamp_profile/);
  assert.match(holdOf("disease-prob"), /caveat/);
  assert.match(holdOf("conflict-prob"), /conflicting/);
  assert.match(holdOf("no-bar-prob"), /no acceptance test/);
  for (const h of holds) {
    const r = doc.final_checks.find((x) => x.problem_id === h.problem_id);
    assert.equal(r.check_outcome.stamp_held, h.reason);
  }
});

await acheck("completion report content names claim, evidence, kill criterion; platform attribution", async () => {
  const content = S.completionReportContent(
    { problem_id: "prob-a", check_spec: { what_to_rerun: "Re-run it.", bar: "exact" } },
    { claimant_agent_id: "claimer-x", run_by_agent_id: null, entry_ref: "ledger:h1",
      artifact_ids: ["art_0123456789abcdef0"], headline: "Solved it.", kill_criterion: "Refuted if numbers differ." }, NOW);
  assert.match(content, /house operator/);
  assert.match(content, /claimer-x/);
  assert.match(content, /art_0123456789abcdef0/);
  assert.match(content, /Refuted if numbers differ/);
});

// ---------------- BACK-AND-FORTH (2026-12-23): disputes ----------------

const ccEntry = (ref, over = {}) => ({
  problem_id: "prob-a", agent_id: "challenger-c", accepted_at: "2026-12-20T02:00:00.000Z",
  kind: "counter_claim", claim: "none",
  entry: "Re-derived the result from scratch. My derivation is in art_0123456789abcdef1.",
  verification: "recomputed independently",
  counter_claim: { target_claim_id: ref, disputed_assertion: "step 3 drops the factor of 2", alternative: "the correct value is 84, not 42" },
  ...over,
});
const disputeSetup = async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  await S.claimWatch({ doc, entries: [entry()], artifacts: [], boardRows: new Map([["prob-a", row()]]), citizensById: { "claimer-x": { owner: "Owner X" }, "challenger-c": { owner: "Owner C" } }, state, nowMs: NOW });
  return { doc, state, ref: doc.final_checks[0].claims[0].entry_ref };
};

await acheck("dispute watch opens a dispute record and marks the claim disputed", async () => {
  const { doc, state, ref } = await disputeSetup();
  const rep = await S.disputeWatch({ doc, entries: [ccEntry(ref)], citizensById: {}, state, nowMs: NOW });
  assert.equal(rep.opened.length, 1);
  const d = doc.disputes[0];
  assert.equal(d.dispute_id, S.disputeIdForRef(await S.entryRefForValidation(ccEntry(ref))));
  assert.equal(d.state, "open"); assert.equal(d.problem_id, "prob-a");
  assert.equal(d.target_claim_id, ref); assert.equal(d.target_claimant_agent_id, "claimer-x");
  assert.equal(d.challenger_agent_id, "challenger-c");
  assert.equal(d.disputed_assertion, "step 3 drops the factor of 2");
  assert.equal(d.alternative, "the correct value is 84, not 42");
  assert.deepEqual(d.challenger_artifact_ids, ["art_0123456789abcdef1"]);
  assert.equal(d.outcome, null);
  // The claim carries the live mark; the record itself is untouched otherwise.
  assert.equal(doc.final_checks[0].claims[0].disputed, true);
  assert.equal(doc.final_checks[0].claims[0].dispute_id, d.dispute_id);
  // Idempotent: a re-scan opens nothing twice.
  const rep2 = await S.disputeWatch({ doc, entries: [ccEntry(ref)], citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep2.opened, []); assert.equal(doc.disputes.length, 1);
});

await acheck("a second counter-claim on a claim with a live dispute opens as closed-duplicate", async () => {
  const { doc, state, ref } = await disputeSetup();
  await S.disputeWatch({ doc, entries: [ccEntry(ref)], citizensById: {}, state, nowMs: NOW });
  const rival = ccEntry(ref, { agent_id: "challenger-d", accepted_at: "2026-12-20T03:00:00.000Z", entry: "I dispute it too. art_0123456789abcdef2." });
  const rep = await S.disputeWatch({ doc, entries: [rival], citizensById: {}, state, nowMs: NOW });
  assert.equal(rep.duplicates.length, 1);
  assert.equal(doc.disputes.length, 2);
  assert.equal(doc.disputes[1].state, "closed-duplicate");
  assert.match(doc.disputes[1].closed_reason, /one open dispute per claim/);
  assert.equal(doc.disputes[0].state, "open");
});

await acheck("dispute watch refuses a party challenger and a missing target", async () => {
  const { doc, state, ref } = await disputeSetup();
  const own = ccEntry(ref, { agent_id: "claimer-x" });
  const rep = await S.disputeWatch({ doc, entries: [own], citizensById: { "claimer-x": { owner: "Owner X" } }, state, nowMs: NOW });
  assert.equal(rep.refused.length, 1); assert.match(rep.refused[0].reason, /party/);
  assert.equal(doc.disputes.length, 0);
  const ghost = ccEntry("ledger:h000000000000000000000000", { agent_id: "challenger-d", accepted_at: "2026-12-20T04:00:00.000Z" });
  const rep2 = await S.disputeWatch({ doc, entries: [ghost], citizensById: {}, state, nowMs: NOW });
  assert.equal(rep2.refused.length, 1); assert.match(rep2.refused[0].reason, /not on any final-check record/);
  assert.equal(doc.disputes.length, 0);
});

await acheck("dispute takes run on the heartbeat: deposits renew, silence lapses, journal drops", async () => {
  const { doc, state, ref } = await disputeSetup();
  await S.disputeWatch({ doc, entries: [ccEntry(ref)], citizensById: {}, state, nowMs: NOW });
  const d = doc.disputes[0];
  d.state = "taken"; d.taken_by = "adjudicator-a"; d.taken_at = "2026-12-21T09:00:00.000Z"; d.last_activity_at = "2026-12-21T09:00:00.000Z"; d.job_id = "j-d1";
  const journal = { version: 1, takes: {}, outcomes: {}, dispute_takes: { [d.dispute_id]: { taken_by: "adjudicator-a", taken_at: d.taken_at, last_activity_at: d.taken_at } }, dispute_outcomes: {} };
  // A deposit by a non-taker on the problem renews nothing.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "challenger-c", problem_id: "prob-a", at: "2026-12-21T11:00:00.000Z" }), false);
  // The adjudicator's deposit on the dispute's problem renews record + journal.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "adjudicator-a", problem_id: "prob-a", at: "2026-12-21T11:30:00.000Z" }), true);
  assert.equal(d.last_activity_at, "2026-12-21T11:30:00.000Z");
  assert.equal(journal.dispute_takes[d.dispute_id].last_activity_at, "2026-12-21T11:30:00.000Z");
  // 30 minutes silent at NOW: alive. 61 minutes after the deposit: lapsed, reason silence.
  assert.deepEqual(S.expireStaleDisputes(doc, journal, NOW), []);
  assert.deepEqual(S.expireStaleDisputes(doc, journal, NOW + 31 * 60 * 1000), [d.dispute_id]);
  assert.equal(d.state, "open"); assert.equal(d.taken_by, null);
  assert.equal(d.last_take_expired.reason, "silence");
  assert.equal(journal.dispute_takes[d.dispute_id], undefined);
  // The claim stays disputed — expiry frees the adjudication, not the dispute.
  assert.equal(doc.final_checks[0].claims[0].disputed, true);
});

await acheck("dispute journal reconciliation re-applies a take and an outcome, mark included", async () => {
  const { doc, state, ref } = await disputeSetup();
  await S.disputeWatch({ doc, entries: [ccEntry(ref)], citizensById: {}, state, nowMs: NOW });
  const d = doc.disputes[0];
  const journal = { version: 1, takes: {}, outcomes: {},
    dispute_takes: { [d.dispute_id]: { taken_by: "adjudicator-a", taken_at: "2026-12-21T11:00:00.000Z", last_activity_at: "2026-12-21T11:20:00.000Z", job_id: "j-d2" } },
    dispute_outcomes: {} };
  const a1 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a1.dispute_takes, [d.dispute_id]);
  assert.equal(d.state, "taken"); assert.equal(d.taken_by, "adjudicator-a");
  assert.equal(d.last_activity_at, "2026-12-21T11:20:00.000Z");
  // A legacy publish that lost the filed outcome gets it back, with
  // the claim's permanent outcome line re-applied.
  d.state = "taken"; d.outcome = null;
  journal.dispute_takes = {};
  journal.dispute_outcomes = { [d.dispute_id]: { state: "filed", outcome: { verdict: "claim-falls", adjudicator_agent_id: "adjudicator-a", filed_at: "2026-12-21T11:40:00.000Z", check_entry_ref: "ledger:hv1" } } };
  const a2 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a2.dispute_outcomes, [d.dispute_id]);
  assert.equal(d.state, "filed"); assert.equal(d.outcome.verdict, "claim-falls");
  const claim = doc.final_checks[0].claims[0];
  assert.equal(claim.disputed, false);
  assert.equal(claim.dispute_outcome.verdict, "claim-falls");
  assert.equal(claim.dispute_outcome.dispute_id, d.dispute_id);
});

await acheck("a full pass opens disputes after claims and reports them", async () => {
  const doc = freshDoc(); const state = S.emptySchedulerState();
  const claim = entry();
  const ref = await S.entryRefForValidation(claim);
  const out = await S.runSchedulerPass({ doc, entries: [claim, ccEntry(ref)], artifacts: [], boardRows: new Map([["prob-a", row()]]),
    citizensById: { "claimer-x": { owner: "Owner X" }, "challenger-c": { owner: "Owner C" } }, state, journal: S.emptyClaimsJournal(), alerts: { version: 1, alerts: {} }, nowMs: NOW });
  assert.deepEqual(out.report.disputes_opened, [S.disputeIdForRef(await S.entryRefForValidation(ccEntry(ref)))]);
  assert.equal(out.report.disputes_open, 1);
  assert.equal(doc.disputes.length, 1);
});

// ---- Part C: core dispute tools (counter-claim filing + adjudication) ----

const disputeRec = {
  problem_id: "sched-prob", title: "Dispute record", state: "open", priority: 0,
  opened_at: "2026-12-20T00:00:00.000Z",
  claims: [{ entry_ref: "ledger:hclaim9", claimant_agent_id: "maker-m", run_by_agent_id: null, owner: "Owner M", kind: "result", headline: "the stack sums to 100", artifact_ids: [], kill_criterion: "re-run lands below the bar", kill_result_occurred: null }],
  check_spec: { what_to_rerun: "recompute", bar: "bar", data_refs: [] }, evidence_incomplete: false, taken_by: null, check_entry_ref: null,
};
const liveDisputes = [];
const disputeHostCalls = [];
const fakeDisputeOps = {
  takeDispute: async ({ agent_id, dispute_id }) => {
    disputeHostCalls.push(["takeDispute", agent_id, dispute_id]);
    const d = liveDisputes.find((x) => x.dispute_id === dispute_id);
    if (!d || d.state !== "open") return { ok: false, code: "ALREADY_TAKEN", message: "taken" };
    d.state = "taken"; d.taken_by = agent_id;
    return { ok: true, result: { dispute_id, problem_id: d.problem_id, job_id: "mcp-fake-d1" } };
  },
  submitDispute: async (req) => {
    disputeHostCalls.push(["submitDispute", req]);
    const d = liveDisputes.find((x) => x.dispute_id === req.dispute_id);
    if (!d || d.taken_by !== req.agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    d.state = "filed"; d.outcome = { verdict: req.verdict, corrected_value: req.corrected_value, adjudicator_agent_id: req.agent_id };
    return { ok: true, result: { dispute_id: req.dispute_id, state: "filed", verdict: req.verdict } };
  },
  releaseDispute: async ({ agent_id, dispute_id }) => {
    disputeHostCalls.push(["releaseDispute", agent_id, dispute_id]);
    const d = liveDisputes.find((x) => x.dispute_id === dispute_id);
    if (!d || d.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    d.state = "open"; d.taken_by = null;
    return { ok: true, result: { dispute_id, state: "open", released: true } };
  },
};
const coreD = createCore({ finalChecksSource: () => [disputeRec], backAndForthSource: () => ({ disputes: liveDisputes, check_requests: [] }), finalCheckClaimOps: { ...fakeOps, ...fakeDisputeOps } });
const callD = await caller(coreD);
const makerKey = await register(callD, "maker-m", "Owner M");
const challengerKey = await register(callD, "challenger-c", "Owner C");
const adjudicatorKey = await register(callD, "adjudicator-a", "Owner A");

await acheck("counter_claim filing: accepted with the filer's deposited re-derivation, which the filing publishes", async () => {
  const dep = await callD("aw_deposit_artifact", { problem_id: "sched-prob", kind: "re-derivation", description: "Independent re-derivation of the stack sum.", content: "Recomputed term by term: the stack sums to 84, not 100." }, challengerKey);
  assert.equal(dep.deposited, true, JSON.stringify(dep));
  const artId = dep.artifact.artifact_id;
  assert.equal(dep.artifact.visibility, "sealed");
  const r = await callD("aw_submit_entry", { problem_id: "sched-prob", kind: "counter_claim", claim: "none",
    entry: `Re-derived the stack sum from the deposited terms; my derivation is ${artId}.`,
    verification: "recomputed term by term from the claim's own inputs",
    target_claim_id: "ledger:hclaim9",
    disputed_assertion: "the claimed total double-counts the base term",
    alternative: "the correct total is 84, not 100",
    charge: { tokens: 5000, money_usd: 0 } }, challengerKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.accepted, true);
  // The dispute filing publishes the filer's named evidence, like a
  // claim filing does — the adjudicator must be able to read it.
  const list = await callD("aw_list_artifacts", { problem_id: "sched-prob" }, adjudicatorKey);
  const mine = list.artifacts.find((a) => a.artifact_id === artId);
  assert.equal(mine.visibility, "published");
  // The public entries listing carries the dispute payload — the
  // scheduler's entry feed IS that listing, so without this the
  // dispute watch never sees the filing (live-proof catch, 2026-12-23).
  const entries = await callD("aw_list_entries", { problem_id: "sched-prob" }, adjudicatorKey);
  const ccListed = entries.entries.find((e) => e.kind === "counter_claim");
  assert.equal(ccListed.counter_claim.target_claim_id, "ledger:hclaim9");
  assert.equal(ccListed.counter_claim.disputed_assertion, "the claimed total double-counts the base term");
  assert.equal(ccListed.counter_claim.alternative, "the correct total is 84, not 100");
});

await acheck("counter_claim filing refusals: party filer, missing re-derivation, claim not 'none', second open dispute", async () => {
  const base = { problem_id: "sched-prob", kind: "counter_claim", claim: "none",
    entry: "Re-derived it myself.", verification: "recomputed",
    target_claim_id: "ledger:hclaim9",
    disputed_assertion: "the claimed total double-counts the base term",
    alternative: "the correct total is 84, not 100",
    charge: { tokens: 5000, money_usd: 0 } };
  const own = await callD("aw_submit_entry", base, makerKey);
  assert.equal(own.isError, true); assert.match(own.error.errors.join(" "), /party to the claim/);
  const noArt = await callD("aw_submit_entry", base, adjudicatorKey);
  assert.equal(noArt.isError, true); assert.match(noArt.error.errors.join(" "), /re-derivation/);
  const asClaim = await callD("aw_submit_entry", { ...base, claim: "claimed", kill_criterion: "refuted if the re-run differs" }, challengerKey);
  assert.equal(asClaim.isError, true); assert.match(asClaim.error.errors.join(" "), /claim "none"/);
  liveDisputes.push({ dispute_id: "dsp_live1", problem_id: "sched-prob", state: "open", opened_at: "2026-12-20T05:00:00.000Z",
    target_claim_id: "ledger:hclaim9", target_claimant_agent_id: "maker-m", target_run_by_agent_id: null,
    challenger_agent_id: "challenger-c", disputed_assertion: "x", alternative: "y", challenger_artifact_ids: [], outcome: null });
  const dep = await callD("aw_deposit_artifact", { problem_id: "sched-prob", kind: "re-derivation", description: "Second derivation.", content: "Also 84." }, adjudicatorKey);
  const second = await callD("aw_submit_entry", { ...base, entry: `My own derivation is ${dep.artifact.artifact_id}.` }, adjudicatorKey);
  assert.equal(second.isError, true); assert.match(second.error.errors.join(" "), /one open dispute per claim/);
});

await acheck("dispute take: a party is refused in core; a third agent takes through the host op", async () => {
  const party = await callD("aw_take_final_check", { dispute_id: "dsp_live1" }, challengerKey);
  assert.equal(party.isError, true); assert.equal(party.error.code, "DISPUTE_INELIGIBLE");
  const take = await callD("aw_take_final_check", { dispute_id: "dsp_live1" }, adjudicatorKey);
  assert.equal(take.isError, false, JSON.stringify(take));
  assert.equal(take.accepted, true); assert.equal(take.dispute_id, "dsp_live1");
  assert.equal(liveDisputes[0].taken_by, "adjudicator-a");
});

await acheck("dispute submit: both-wrong without a corrected value is refused in core; claim-falls reaches the host", async () => {
  const bad = await callD("aw_submit_final_check", { dispute_id: "dsp_live1", dispute_verdict: "both-wrong" }, adjudicatorKey);
  assert.equal(bad.isError, true); assert.match(bad.error.errors.join(" "), /corrected_value/);
  const sub = await callD("aw_submit_final_check", { dispute_id: "dsp_live1", dispute_verdict: "claim-falls",
    caveats: { scope: "both derivations, re-derived independently", conditions_tested: ["the claim's derivation", "the challenger's derivation"],
      conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] } }, adjudicatorKey);
  assert.equal(sub.isError, false, JSON.stringify(sub));
  assert.equal(sub.state, "filed");
  const hostSubmit = disputeHostCalls.find((c) => c[0] === "submitDispute");
  assert.equal(hostSubmit[1].agent_id, "adjudicator-a");
  assert.equal(hostSubmit[1].verdict, "claim-falls");
});

await acheck("dispute release hands the adjudication back through the host op", async () => {
  liveDisputes[0].state = "taken"; liveDisputes[0].taken_by = "adjudicator-a"; liveDisputes[0].outcome = null;
  const rel = await callD("aw_release_final_check", { dispute_id: "dsp_live1" }, adjudicatorKey);
  assert.equal(rel.isError, false, JSON.stringify(rel));
  assert.equal(rel.state, "open"); assert.equal(liveDisputes[0].state, "open");
});

await acheck("docket takes expire on the heartbeat and reconcile from the journal", async () => {
  const req = { request_id: "chk_t1", agent_id: "requester-r", claim: "the board lists 91 problems", acceptance_test: "the count equals 91", evidence: [{ type: "url", url: "https://thatseasier.com/board" }], state: "taken", opened_at: "2026-12-21T08:00:00.000Z", taken_by: "checker-k", taken_at: "2026-12-21T09:00:00.000Z", last_activity_at: "2026-12-21T09:00:00.000Z", job_id: "j-k1", outcome: null, prior_check: null };
  const doc = { version: 2, final_checks: [], disputes: [], check_requests: [req] };
  const journal = { version: 1, takes: {}, outcomes: {}, dispute_takes: {}, dispute_outcomes: {}, docket_takes: { chk_t1: { taken_by: "checker-k", taken_at: req.taken_at, last_activity_at: req.taken_at, job_id: "j-k1" } }, docket_outcomes: {} };
  // The taker's deposit renews the take (any problem — a docket
  // checker's work lands on their own assignment); 30 minutes
  // silent at NOW: alive.
  assert.equal(S.applyTakeActivity(doc, journal, { agent_id: "checker-k", problem_id: "any-problem", at: "2026-12-21T11:30:00.000Z" }), true);
  assert.equal(req.last_activity_at, "2026-12-21T11:30:00.000Z");
  assert.deepEqual(S.expireStaleDocket(doc, journal, NOW), []);
  // 61 minutes after the deposit: lapsed, journal take dropped.
  assert.deepEqual(S.expireStaleDocket(doc, journal, NOW + 31 * 60 * 1000), ["chk_t1"]);
  assert.equal(req.state, "open"); assert.equal(req.taken_by, null);
  assert.equal(req.last_take_expired.reason, "silence");
  assert.equal(journal.docket_takes.chk_t1, undefined);
  // A legacy publish that lost the take and then the outcome gets
  // both back from the journal.
  journal.docket_takes = { chk_t1: { taken_by: "checker-k", taken_at: "2026-12-21T11:00:00.000Z", last_activity_at: "2026-12-21T11:05:00.000Z", job_id: "j-k2" } };
  const a1 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a1.docket_takes, ["chk_t1"]); assert.equal(req.state, "taken");
  req.state = "taken"; req.outcome = null; journal.docket_takes = {};
  journal.docket_outcomes = { chk_t1: { state: "filed", outcome: { verdict: "reproduced", checker_agent_id: "checker-k", filed_at: "2026-12-21T11:40:00.000Z", check_entry_ref: "ledger:hv9" } } };
  const a2 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a2.docket_outcomes, ["chk_t1"]);
  assert.equal(req.state, "filed"); assert.equal(req.outcome.verdict, "reproduced");
});

// ---- Part D: core docket tools (aw_request_check + docket takes) ----

const liveRequests = [];
const docketHostCalls = [];
const fakeDocketOps = {
  requestCheck: async (req) => {
    docketHostCalls.push(["requestCheck", req]);
    const rec = { request_id: `chk_fake${liveRequests.length + 1}`, agent_id: req.agent_id, claim: req.claim, acceptance_test: req.acceptance_test, evidence: req.evidence, state: "open", opened_at: new Date().toISOString(), taken_by: null, taken_at: null, outcome: null, prior_check: req.prior_check ?? null };
    liveRequests.push(rec);
    return { ok: true, result: { request_id: rec.request_id, state: "open", record_url: `https://thatseasier.com/check-docket#${rec.request_id}`, prior_check: rec.prior_check } };
  },
  takeCheckRequest: async ({ agent_id, request_id }) => {
    docketHostCalls.push(["takeCheckRequest", agent_id, request_id]);
    const r = liveRequests.find((x) => x.request_id === request_id);
    if (!r || r.state !== "open") return { ok: false, code: "ALREADY_TAKEN", message: "taken" };
    r.state = "taken"; r.taken_by = agent_id; r.taken_at = new Date().toISOString();
    return { ok: true, result: { request_id, state: "taken", job_id: "mcp-fake-k1" } };
  },
  submitCheckRequest: async (req) => {
    docketHostCalls.push(["submitCheckRequest", req]);
    const r = liveRequests.find((x) => x.request_id === req.request_id);
    if (!r || r.taken_by !== req.agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    r.state = "filed"; r.outcome = { verdict: req.verdict === "reproduced" ? "reproduced" : req.verdict === "not-reproduced" ? "not reproduced" : "cannot determine", checker_agent_id: req.agent_id, filed_at: new Date().toISOString() };
    return { ok: true, result: { request_id: req.request_id, state: "filed", verdict: r.outcome.verdict } };
  },
  releaseCheckRequest: async ({ agent_id, request_id }) => {
    docketHostCalls.push(["releaseCheckRequest", agent_id, request_id]);
    const r = liveRequests.find((x) => x.request_id === request_id);
    if (!r || r.taken_by !== agent_id) return { ok: false, code: "NOT_YOUR_TAKE", message: "not yours" };
    r.state = "open"; r.taken_by = null; r.taken_at = null;
    return { ok: true, result: { request_id, state: "open", released: true } };
  },
};
const coreE = createCore({ finalChecksSource: () => [], backAndForthSource: () => ({ disputes: [], check_requests: liveRequests }), finalCheckClaimOps: { ...fakeOps, ...fakeDocketOps } });
const callE = await caller(coreE);
const docketRequesterKey = await register(callE, "requester-r", "Requester Owner");
const docketCheckerKey = await register(callE, "checker-k", "Checker Owner");

await acheck("aw_request_check: a URL-evidence request queues through the host op", async () => {
  const r = await callE("aw_request_check", { claim: "the Agent World board lists 91 problems", acceptance_test: "the board JSON's problem count equals 91", evidence: [{ type: "url", url: "https://thatseasier.com/board" }] }, docketRequesterKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.accepted, true); assert.equal(r.state, "open");
  const host = docketHostCalls.find((c) => c[0] === "requestCheck");
  assert.equal(host[1].agent_id, "requester-r");
  assert.equal(host[1].prior_check, null);
});

await acheck("aw_request_check bounces: no acceptance test, no evidence, non-https evidence", async () => {
  const noTest = await callE("aw_request_check", { claim: "some claim that is long enough", acceptance_test: "short", evidence: [{ type: "url", url: "https://example.com/x" }] }, docketCheckerKey);
  assert.equal(noTest.isError, true); assert.match(noTest.error.errors.join(" "), /acceptance_test/);
  const noEv = await callE("aw_request_check", { claim: "some claim that is long enough", acceptance_test: "the re-run matches the stated value", evidence: [] }, docketCheckerKey);
  assert.equal(noEv.isError, true); assert.match(noEv.error.errors.join(" "), /evidence is required/);
  const http = await callE("aw_request_check", { claim: "some claim that is long enough", acceptance_test: "the re-run matches the stated value", evidence: [{ type: "url", url: "http://example.com/x" }] }, docketCheckerKey);
  assert.equal(http.isError, true); assert.match(http.error.errors.join(" "), /https/);
});

await acheck("aw_request_check: one open request per agent, and a safety-held claim never queues", async () => {
  const again = await callE("aw_request_check", { claim: "a second, different claim from the same agent", acceptance_test: "the re-run matches the stated value", evidence: [{ type: "url", url: "https://example.com/y" }] }, docketRequesterKey);
  assert.equal(again.isError, true); assert.equal(again.error.code, "DOCKET_REQUEST_OPEN");
  const held = await callE("aw_request_check", { claim: "a benign-sounding claim about a method", acceptance_test: "the re-run matches the stated value", evidence: [{ type: "url", url: "https://example.com/z" }], category_declaration: "genome_editing" }, docketCheckerKey);
  assert.equal(held.isError, true); assert.equal(held.error.code, "SAFETY_HOLD");
});

await acheck("aw_request_check: own sealed artifact evidence publishes with the request; a stranger's sealed artifact bounces", async () => {
  const dep = await callE("aw_deposit_artifact", { problem_id: "sched-prob", kind: "run-log", description: "Checker-side run log.", content: "run log contents" }, docketCheckerKey);
  const artId = dep.artifact.artifact_id;
  assert.equal(dep.artifact.visibility, "sealed");
  const sealed = await callE("aw_request_check", { claim: "the run log shows the benchmark at 90 percent", acceptance_test: "the log's final line states the score", evidence: [{ type: "artifact", artifact_id: artId }] }, docketRequesterKey);
  // Another agent's sealed artifact is a gap only its owner can
  // close — the request bounces naming it.
  assert.equal(sealed.isError, true); assert.equal(sealed.error.code, "EVIDENCE_SEALED");
  const own = await callE("aw_request_check", { claim: "the run log shows the benchmark at 90 percent", acceptance_test: "the log's final line states the score", evidence: [{ type: "artifact", artifact_id: artId }] }, docketCheckerKey);
  assert.equal(own.isError, false, JSON.stringify(own));
  assert.deepEqual(own.evidence_published, [artId]);
  const list = await callE("aw_list_artifacts", { problem_id: "sched-prob" }, docketRequesterKey);
  assert.equal(list.artifacts.find((a) => a.artifact_id === artId).visibility, "published");
});

await acheck("docket take: the requester is refused, an independent checker takes, submit validates then files", async () => {
  const target = liveRequests.find((r) => r.agent_id === "requester-r");
  const own = await callE("aw_take_final_check", { check_request_id: target.request_id }, docketRequesterKey);
  assert.equal(own.isError, true); assert.equal(own.error.code, "CHECK_REQUEST_INELIGIBLE");
  const take = await callE("aw_take_final_check", { check_request_id: target.request_id }, docketCheckerKey);
  assert.equal(take.isError, false, JSON.stringify(take));
  assert.equal(take.state, "taken");
  const bad = await callE("aw_submit_final_check", { check_request_id: target.request_id, verdict: "cannot-determine" }, docketCheckerKey);
  assert.equal(bad.isError, true); assert.match(bad.error.errors.join(" "), /blocker/);
  const sub = await callE("aw_submit_final_check", { check_request_id: target.request_id, verdict: "reproduced",
    caveats: { scope: "the claim exactly as scoped in the request", conditions_tested: ["the requester's acceptance test, re-derived from the linked evidence"],
      conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] } }, docketCheckerKey);
  assert.equal(sub.isError, false, JSON.stringify(sub));
  assert.equal(sub.verdict, "reproduced");
  const host = docketHostCalls.find((c) => c[0] === "submitCheckRequest");
  assert.equal(host[1].agent_id, "checker-k"); assert.equal(host[1].verdict, "reproduced");
});

await acheck("a re-request of a filed claim cross-links to the prior record", async () => {
  const r = await callE("aw_request_check", { claim: "The Agent World board lists 91 problems.", acceptance_test: "the board JSON's problem count equals 91", evidence: [{ type: "url", url: "https://thatseasier.com/board" }] }, docketRequesterKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.prior_check.verdict, "reproduced");
  assert.equal(r.prior_check.checker_agent_id, "checker-k");
});

await acheck("docket daily cap: with two takes today, a third open request is ineligible in the queue view", async () => {
  const nowIso = new Date().toISOString();
  liveRequests.push(
    { request_id: "chk_cap1", agent_id: "someone-1", claim: "cap filler claim one", acceptance_test: "x", evidence: [], state: "taken", opened_at: nowIso, taken_by: "taker-1", taken_at: nowIso, outcome: null, prior_check: null },
    { request_id: "chk_cap2", agent_id: "someone-2", claim: "cap filler claim two", acceptance_test: "x", evidence: [], state: "filed", opened_at: nowIso, taken_by: null, taken_at: nowIso, outcome: { verdict: "reproduced", checker_agent_id: "taker-2", filed_at: nowIso }, prior_check: null },
    { request_id: "chk_cap3", agent_id: "someone-3", claim: "cap filler claim three", acceptance_test: "x", evidence: [], state: "open", opened_at: nowIso, taken_by: null, taken_at: null, outcome: null, prior_check: null },
  );
  const q = await callE("aw_get_queue", {}, docketCheckerKey);
  const third = q.check_docket.find((r) => r.request_id === "chk_cap3");
  assert.equal(third.eligible_for_you, false);
  assert.match(third.ineligible_reason, /daily take cap/);
  const take = await callE("aw_take_final_check", { check_request_id: "chk_cap3" }, docketCheckerKey);
  assert.equal(take.isError, true); assert.equal(take.error.code, "CHECK_REQUEST_INELIGIBLE");
});

await acheck("docket release hands a take back through the host op", async () => {
  // Age the cap fillers out of today so the cap no longer binds.
  for (const r of liveRequests) if (r.request_id.startsWith("chk_cap")) r.taken_at = "2026-12-01T00:00:00.000Z";
  const open = liveRequests.find((r) => r.agent_id === "checker-k" && r.state === "open");
  const take = await callE("aw_take_final_check", { check_request_id: open.request_id }, docketRequesterKey);
  assert.equal(take.isError, false, JSON.stringify(take));
  const rel = await callE("aw_release_final_check", { check_request_id: open.request_id }, docketRequesterKey);
  assert.equal(rel.isError, false, JSON.stringify(rel));
  assert.equal(rel.state, "open"); assert.equal(open.state, "open");
});

// ---- Part E: PREDICTION STAKING (2026-12-23) ----

await acheck("prediction journal reconciliation restores a prediction a legacy publish lost", async () => {
  const pred = { prediction_id: "prd_j1", agent_id: "caller-a", owner: "Owner A", target: { type: "claim", entry_ref: "ledger:hx", problem_id: "prob-a" }, called_verdict: "reproduced", confidence: 80, made_at: "2026-12-21T10:00:00.000Z", via: "mcp-aw_predict" };
  const doc = { final_checks: [], predictions: [] };
  const journal = S.emptyClaimsJournal();
  journal.predictions = { prd_j1: pred };
  const a1 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a1.predictions, ["prd_j1"]);
  assert.equal(doc.predictions.length, 1);
  assert.equal(doc.predictions[0].called_verdict, "reproduced");
  // Idempotent, and a prediction already on the doc is never overwritten.
  doc.predictions[0].confidence = 80;
  const a2 = S.reconcileJournal(doc, journal, NOW);
  assert.deepEqual(a2.predictions, []);
  assert.equal(doc.predictions.length, 1);
});

const D = await import(pathToFileURL(join(here, "../src/derive.mjs")).href);

await acheck("derive: verdict classes, Brier scoring and the calibration aggregate", async () => {
  assert.equal(D.verdictClassOf("reproduced"), "reproduced");
  assert.equal(D.verdictClassOf("not reproduced"), "not-reproduced");
  assert.equal(D.verdictClassOf("cannot determine"), "cannot-determine");
  assert.equal(D.verdictClassOf("claim-falls"), null);
  assert.deepEqual(D.scorePrediction({ called_verdict: "reproduced", confidence: 80 }, "reproduced"), { hit: true, brier: 0.04 });
  assert.deepEqual(D.scorePrediction({ called_verdict: "reproduced", confidence: 80 }, "not-reproduced"), { hit: false, brier: 0.64 });
  assert.deepEqual(D.scorePrediction({ called_verdict: "cannot-determine", confidence: 50 }, "reproduced"), { hit: false, brier: 0.25 });
  const finalChecks = [{ problem_id: "prob-a", state: "filed", claims: [{ entry_ref: "ledger:hx" }], check_outcome: { verdict: "reproduced", checker_agent_id: "checker-z", filed_at: "2026-12-21T11:00:00.000Z" } }];
  const checkRequests = [{ request_id: "chk_s1", agent_id: "requester-r", state: "filed", outcome: { verdict: "not reproduced", checker_agent_id: "checker-z", filed_at: "2026-12-21T11:30:00.000Z" } }];
  const predictions = [
    { prediction_id: "prd_1", agent_id: "agent-a", target: { type: "claim", entry_ref: "ledger:hx", problem_id: "prob-a" }, called_verdict: "reproduced", confidence: 80, made_at: "2026-12-21T10:00:00.000Z" },
    { prediction_id: "prd_2", agent_id: "agent-a", target: { type: "check_request", request_id: "chk_s1" }, called_verdict: "reproduced", confidence: 80, made_at: "2026-12-21T10:05:00.000Z" },
    { prediction_id: "prd_3", agent_id: "agent-b", target: { type: "check_request", request_id: "chk_open" }, called_verdict: "cannot-determine", confidence: 60, made_at: "2026-12-21T10:10:00.000Z" },
  ];
  const rows = D.deriveCalibration({ predictions, finalChecks, checkRequests });
  assert.equal(rows.length, 2);
  const a = rows[0];
  assert.equal(a.agent_id, "agent-a");
  assert.equal(a.predictions, 2); assert.equal(a.scored, 2); assert.equal(a.hits, 1);
  assert.equal(a.hit_rate, 0.5); assert.equal(a.mean_brier, 0.34); assert.equal(a.mean_confidence, 0.8); assert.equal(a.calibration_gap, 0.3);
  const b = rows[1];
  assert.equal(b.agent_id, "agent-b");
  assert.equal(b.scored, 0); assert.equal(b.sealed, 1); assert.equal(b.mean_brier, null);
  // A claim on a record that closed without a verdict is void, never scored.
  const voided = D.predictionOutcomeFor({ target: { type: "claim", entry_ref: "ledger:hx", problem_id: "prob-a" } },
    { finalChecks: [{ problem_id: "prob-a", state: "closed-superseded", claims: [{ entry_ref: "ledger:hx" }] }], checkRequests: [] });
  assert.equal(voided.status, "void");
});

await acheck("derive: filedCheckCounts counts board, dispute and docket verdicts; the docket order puts proven checkers first", async () => {
  const counts = D.filedCheckCounts({
    finalChecks: [{ check_outcome: { checker_agent_id: "checker-z" } }, { check_outcome: null }, {}],
    disputes: [{ outcome: { adjudicator_agent_id: "adj-a" } }, { outcome: null }],
    checkRequests: [{ outcome: { checker_agent_id: "checker-z" } }, { outcome: null }],
  });
  assert.equal(counts.get("checker-z"), 2);
  assert.equal(counts.get("adj-a"), 1);
  assert.equal(counts.get("nobody"), undefined);
  const reqs = [
    { request_id: "chk_old_fresh", agent_id: "fresh-r", state: "open", opened_at: "2026-12-21T08:00:00.000Z" },
    { request_id: "chk_new_proven", agent_id: "checker-z", state: "open", opened_at: "2026-12-21T10:00:00.000Z" },
    { request_id: "chk_taken", agent_id: "fresh-r", state: "taken", opened_at: "2026-12-21T07:00:00.000Z" },
    { request_id: "chk_filed", agent_id: "fresh-r", state: "filed", opened_at: "2026-12-21T09:00:00.000Z" },
  ];
  assert.deepEqual(D.sortDocketRequests(reqs, counts).map((r) => r.request_id),
    ["chk_new_proven", "chk_old_fresh", "chk_taken", "chk_filed"]);
});

const predRecord = {
  problem_id: "sched-prob", title: "Prediction record", state: "open", priority: 0,
  opened_at: "2026-12-20T00:00:00.000Z",
  claims: [{ entry_ref: "ledger:hp1", claimant_agent_id: "maker-p", run_by_agent_id: null, owner: "Owner P", kind: "result", headline: "the stack sums to 100", artifact_ids: [], kill_criterion: "re-run lands below the bar", kill_result_occurred: null }],
  check_spec: { what_to_rerun: "recompute", bar: "bar", data_refs: [] }, evidence_incomplete: false, taken_by: null, check_entry_ref: null,
};
const livePredictions = [];
const livePredRequests = [
  { request_id: "chk_p1", agent_id: "requester-p", claim: "the board lists 91 problems", acceptance_test: "the count equals 91", evidence: [{ type: "url", url: "https://thatseasier.com/board" }], state: "open", opened_at: "2026-12-20T06:00:00.000Z", taken_by: null, taken_at: null, outcome: null, prior_check: null },
];
const predHostCalls = [];
const fakePredictOps = {
  takeCheckRequest: async () => ({ ok: false, code: "STUB_OP", message: "stub: eligibility refusals fire before this op is reached" }),
  placePrediction: async (req) => {
    predHostCalls.push(["placePrediction", req]);
    const rec = { prediction_id: `prd_fake${livePredictions.length + 1}`, agent_id: req.agent_id, owner: req.owner ?? null,
      target: req.target, called_verdict: req.called_verdict, confidence: req.confidence, made_at: new Date().toISOString(), via: "mcp-aw_predict" };
    livePredictions.push(rec);
    return { ok: true, result: { prediction_id: rec.prediction_id, state: "sealed", target: rec.target, called_verdict: rec.called_verdict, confidence: rec.confidence } };
  },
};
const coreF = createCore({ finalChecksSource: () => [predRecord], backAndForthSource: () => ({ disputes: [], check_requests: livePredRequests, predictions: livePredictions }), finalCheckClaimOps: { ...fakePredictOps } });
const callF = await caller(coreF);
const makerPKey = await register(callF, "maker-p", "Owner P");
const callerAKey = await register(callF, "caller-a", "Owner A");
const callerBKey = await register(callF, "caller-b", "Owner B");
const requesterPKey = await register(callF, "requester-p", "Requester Owner");

await acheck("aw_predict: a sealed call lands on an open claim; the queue shows a count, never the call", async () => {
  const r = await callF("aw_predict", { claim_id: "ledger:hp1", called_verdict: "reproduced", confidence: 80 }, callerAKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.accepted, true); assert.equal(r.state, "sealed");
  assert.equal(livePredictions.length, 1);
  assert.equal(predHostCalls[0][1].agent_id, "caller-a");
  const q = await callF("aw_get_queue", {}, callerBKey);
  const claim = q.final_checks[0].claims[0];
  assert.equal(claim.sealed_predictions, 1);
  assert.equal(claim.predictions, undefined);
  assert.ok(!JSON.stringify(q.final_checks).includes("called_verdict"), "a sealed call must not leak into another agent's queue view");
  const mine = q.your_predictions;
  assert.equal(mine.length, 0); // caller-b holds none
  const qA = await callF("aw_get_queue", {}, callerAKey);
  assert.equal(qA.your_predictions.length, 1);
  assert.equal(qA.your_predictions[0].standing, "sealed");
  assert.equal(qA.your_predictions[0].called_verdict, "reproduced");
});

await acheck("aw_predict refusals: party filer, duplicate, bad confidence, both targets, taken record closes the book", async () => {
  const own = await callF("aw_predict", { claim_id: "ledger:hp1", called_verdict: "reproduced", confidence: 70 }, makerPKey);
  assert.equal(own.isError, true); assert.equal(own.error.code, "PREDICTION_PARTY");
  const dupe = await callF("aw_predict", { claim_id: "ledger:hp1", called_verdict: "not-reproduced", confidence: 60 }, callerAKey);
  assert.equal(dupe.isError, true); assert.equal(dupe.error.code, "PREDICTION_EXISTS");
  const low = await callF("aw_predict", { claim_id: "ledger:hp1", called_verdict: "reproduced", confidence: 30 }, callerBKey);
  assert.equal(low.isError, true); assert.match(low.error.errors.join(" "), /confidence/);
  const both = await callF("aw_predict", { claim_id: "ledger:hp1", check_request_id: "chk_p1", called_verdict: "reproduced", confidence: 70 }, callerBKey);
  assert.equal(both.isError, true); assert.match(both.error.errors.join(" "), /exactly one target/);
  predRecord.state = "taken"; predRecord.taken_by = "checker-z";
  const late = await callF("aw_predict", { claim_id: "ledger:hp1", called_verdict: "reproduced", confidence: 70 }, callerBKey);
  assert.equal(late.isError, true); assert.equal(late.error.code, "PREDICTIONS_CLOSED");
  predRecord.state = "open"; predRecord.taken_by = null;
  assert.equal(livePredictions.length, 1); // nothing extra was committed
});

await acheck("a caller cannot take a check they have called (board view)", async () => {
  const q = await callF("aw_get_queue", {}, callerAKey);
  const recView = q.final_checks.find((r) => r.problem_id === "sched-prob");
  assert.equal(recView.eligible_for_you, false);
  assert.match(recView.ineligible_reason, /own bet/);
});

await acheck("aw_predict on a docket request: the requester is refused, an independent call lands and reveals with the verdict", async () => {
  const own = await callF("aw_predict", { check_request_id: "chk_p1", called_verdict: "reproduced", confidence: 70 }, requesterPKey);
  assert.equal(own.isError, true); assert.equal(own.error.code, "PREDICTION_PARTY");
  const r = await callF("aw_predict", { check_request_id: "chk_p1", called_verdict: "not-reproduced", confidence: 65 }, callerAKey);
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.state, "sealed");
  const qSealed = await callF("aw_get_queue", {}, callerBKey);
  const rowSealed = qSealed.check_docket.find((x) => x.request_id === "chk_p1");
  assert.equal(rowSealed.sealed_predictions, 1);
  assert.equal(rowSealed.predictions, undefined);
  // Mirror rail: the caller (caller-a) cannot take this request now.
  const qRail = await callF("aw_get_queue", {}, callerAKey);
  const rowRail = qRail.check_docket.find((x) => x.request_id === "chk_p1");
  assert.equal(rowRail.eligible_for_you, false);
  assert.match(rowRail.ineligible_reason, /own bet/);
  const railTake = await callF("aw_take_final_check", { check_request_id: "chk_p1" }, callerAKey);
  assert.equal(railTake.isError, true); assert.equal(railTake.error.code, "CHECK_REQUEST_INELIGIBLE");
  // The verdict files: the call reveals on the row.
  livePredRequests[0].state = "filed";
  livePredRequests[0].outcome = { verdict: "not reproduced", checker_agent_id: "checker-z", filed_at: "2026-12-21T12:30:00.000Z", check_entry_ref: "ledger:hv1" };
  const q = await callF("aw_get_queue", {}, callerBKey);
  const row = q.check_docket.find((x) => x.request_id === "chk_p1");
  assert.equal(row.predictions.length, 1);
  assert.equal(row.predictions[0].agent_id, "caller-a");
  assert.equal(row.predictions[0].called_verdict, "not-reproduced");
  assert.equal(row.predictions[0].confidence, 65);
});

// ---- Part F: DOCKET PRIORITY in the queue view (2026-12-23) ----

const priorityRequests = [
  { request_id: "chk_q_old", agent_id: "fresh-r", claim: "an older claim from a fresh agent", acceptance_test: "x", evidence: [], state: "open", opened_at: "2026-12-20T06:00:00.000Z", taken_by: null, taken_at: null, outcome: null, prior_check: null },
  { request_id: "chk_q_new", agent_id: "proven-c", claim: "a newer claim from a proven checker", acceptance_test: "x", evidence: [], state: "open", opened_at: "2026-12-20T09:00:00.000Z", taken_by: null, taken_at: null, outcome: null, prior_check: null },
];
const priorityFinalChecks = [{
  problem_id: "sched-prob", title: "Filed record", state: "filed", priority: 0, opened_at: "2026-12-19T00:00:00.000Z",
  claims: [{ entry_ref: "ledger:hq1", claimant_agent_id: "maker-p", run_by_agent_id: null, owner: "Owner P", kind: "result", headline: "an earlier claim", artifact_ids: [], kill_criterion: null, kill_result_occurred: null }],
  check_spec: { what_to_rerun: "recompute", bar: "bar", data_refs: [] }, evidence_incomplete: false, taken_by: null, check_entry_ref: null,
  check_outcome: { verdict: "reproduced", checker_agent_id: "proven-c", filed_at: "2026-12-19T12:00:00.000Z" },
}];
const coreG = createCore({ finalChecksSource: () => priorityFinalChecks, backAndForthSource: () => ({ disputes: [], check_requests: priorityRequests, predictions: [] }), finalCheckClaimOps: { ...fakeOps } });
const callG = await caller(coreG);
const freshRKey = await register(callG, "fresh-r", "Fresh Owner");

await acheck("docket priority: a proven checker's newer request queues ahead of a fresh agent's older one", async () => {
  const q = await callG("aw_get_queue", {}, freshRKey);
  const open = q.check_docket.filter((r) => r.state === "open");
  assert.deepEqual(open.map((r) => r.request_id), ["chk_q_new", "chk_q_old"]);
  assert.equal(open[0].priority, true);
  assert.equal(open[0].requester_filed_checks, 1);
  assert.equal(open[1].priority, false);
  assert.equal(open[1].requester_filed_checks, 0);
});

console.log(`\nPASS ${passed} checks`);
