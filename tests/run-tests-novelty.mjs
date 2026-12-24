// NOVELTY — suite for the PULL LIST BUILD (2026-12-21): the
// Novelty Pass (src/novelty.mjs), its pre-dispatch gate inside the
// scheduler's claim watch (src/scheduler.mjs), the problem-page
// schema v2 validator, and the funnel bookkeeping (tools/funnel.mjs).
//
// The novelty pass is the critic layer the board's verification
// stack lacked: citation checking verifies sources, the final
// check reproduces a filed result — the novelty pass checks,
// BEFORE final-check dispatch, whether the claimed result is
// already in the published literature. Verdicts are checks, not
// claims: NOVEL / KNOWN / PARTIALLY_KNOWN / UNRESOLVED.

import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const N = await import(pathToFileURL(join(here, "../src/novelty.mjs")).href);
const S = await import(pathToFileURL(join(here, "../src/scheduler.mjs")).href);
const F = await import(pathToFileURL(join(here, "../tools/funnel.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const goodCheck = (over = {}) => ({
  date: "2026-12-21", verdict: "NOVEL", checker: "critic-1",
  scope: "PubMed + Crossref sweep for the claimed target and metric, 2026-12-21",
  ...over,
});

// ---------------- Part A: validateNoveltyCheck ----------------

await acheck("a valid NOVEL check normalizes", async () => {
  const v = N.validateNoveltyCheck(goodCheck(), NOW);
  assert.equal(v.ok, true);
  assert.equal(v.check.verdict, "NOVEL");
  assert.equal(v.check.date, "2026-12-21T00:00:00.000Z");
  assert.deepEqual(v.check.citations, []);
});

await acheck("KNOWN without a citation is refused", async () => {
  const v = N.validateNoveltyCheck(goodCheck({ verdict: "KNOWN" }), NOW);
  assert.equal(v.ok, false); assert.equal(v.error, "invalid_novelty_citations");
});

await acheck("KNOWN with a citation is accepted", async () => {
  const v = N.validateNoveltyCheck(goodCheck({ verdict: "KNOWN", citations: [{ ref: "doi:10.0000/example" }] }), NOW);
  assert.equal(v.ok, true); assert.equal(v.check.citations.length, 1);
});

await acheck("PARTIALLY_KNOWN needs a note saying what is known and what remains", async () => {
  const cites = [{ ref: "PMID 12345678" }];
  assert.equal(N.validateNoveltyCheck(goodCheck({ verdict: "PARTIALLY_KNOWN", citations: cites }), NOW).ok, false);
  const v = N.validateNoveltyCheck(goodCheck({ verdict: "PARTIALLY_KNOWN", citations: cites, note: "Known: the target. Remains: the claimed metric." }), NOW);
  assert.equal(v.ok, true);
});

await acheck("UNRESOLVED needs a note and no citation", async () => {
  assert.equal(N.validateNoveltyCheck(goodCheck({ verdict: "UNRESOLVED" }), NOW).ok, false);
  const v = N.validateNoveltyCheck(goodCheck({ verdict: "UNRESOLVED", note: "Two databases unreachable; sweep inconclusive." }), NOW);
  assert.equal(v.ok, true);
});

await acheck("bad verdict, future date, missing checker, missing scope are each refused", async () => {
  assert.equal(N.validateNoveltyCheck(goodCheck({ verdict: "PROBABLY NEW" }), NOW).ok, false);
  assert.equal(N.validateNoveltyCheck(goodCheck({ date: "2027-01-01" }), NOW).error, "invalid_novelty_date");
  assert.equal(N.validateNoveltyCheck(goodCheck({ checker: "" }), NOW).ok, false);
  assert.equal(N.validateNoveltyCheck(goodCheck({ scope: " " }), NOW).ok, false);
});

// ---------------- Part B: noveltyGate ----------------

await acheck("gate: no check on record is pending, never blocked", async () => {
  assert.equal(N.noveltyGate({ id: "p" }).state, "pending");
  assert.equal(N.noveltyGate({ id: "p", last_novelty_check: { verdict: "SOMEWHAT" } }).state, "pending");
});

await acheck("gate: KNOWN blocks; NOVEL / PARTIALLY_KNOWN / UNRESOLVED clear", async () => {
  const row = (verdict) => ({ id: "p", last_novelty_check: { date: "2026-12-21T00:00:00.000Z", verdict, checker: "c", scope: "s", citations: [] } });
  assert.equal(N.noveltyGate(row("KNOWN")).state, "blocked");
  for (const v of ["NOVEL", "PARTIALLY_KNOWN", "UNRESOLVED"]) assert.equal(N.noveltyGate(row(v)).state, "clear");
});

// ---------------- Part C: the gate inside claimWatch ----------------

const entry = (over = {}) => ({
  problem_id: "prob-a", agent_id: "claimer-x", accepted_at: "2026-12-20T00:00:00.000Z",
  kind: "result", claim: "claimed", entry: "Solved it. Numbers in art_0123456789abcdef0.",
  verification: "checked twice", kill_criterion: null, citation_verified: null, ...over,
});
const rowWith = (verdict) => ({
  id: "prob-a", title: "Problem A", status: "open", stated_test: "recompute X", bar_text: "X = 42", data_refs: [],
  ...(verdict ? { last_novelty_check: { date: "2026-12-21T00:00:00.000Z", verdict, checker: "critic-1", scope: "s", citations: verdict === "NOVEL" ? [] : [{ ref: "doi:10.0000/example" }] } } : {}),
});
const watch = (doc, state, row) => S.claimWatch({ doc, entries: [entry()], artifacts: [], boardRows: new Map([["prob-a", row]]), citizensById: {}, state, nowMs: NOW });

await acheck("claim watch: a KNOWN verdict stands the claim down before dispatch", async () => {
  const doc = { final_checks: [] }; const state = S.emptySchedulerState();
  const rep = await watch(doc, state, rowWith("KNOWN"));
  assert.deepEqual(rep.opened, []); assert.deepEqual(rep.novelty_blocked, ["prob-a"]);
  assert.equal(doc.final_checks.length, 0);
  const ref = await S.entryRefForValidation(entry());
  assert.equal(state.claim_state[ref], "novelty-blocked");
});

await acheck("claim watch: a superseding NOVEL verdict unblocks the stood-down claim", async () => {
  const doc = { final_checks: [] }; const state = S.emptySchedulerState();
  await watch(doc, state, rowWith("KNOWN"));
  const rep = await watch(doc, state, rowWith("NOVEL"));
  assert.deepEqual(rep.opened, ["prob-a"]);
  assert.equal(doc.final_checks.length, 1);
  assert.equal(doc.final_checks[0].novelty_check.verdict, "NOVEL");
});

await acheck("claim watch: no novelty check opens the record with the pending state in the open", async () => {
  const doc = { final_checks: [] }; const state = S.emptySchedulerState();
  const rep = await watch(doc, state, rowWith(null));
  assert.deepEqual(rep.opened, ["prob-a"]);
  assert.equal(doc.final_checks[0].novelty_check, null);
  assert.equal(doc.final_checks[0].novelty_pending, true);
});

// ---------------- Part D: validateSchemaV2Fields ----------------

await acheck("schema v2: a full valid field set is picked", async () => {
  const v = N.validateSchemaV2Fields({
    significance_if_true: "A confirmed result would change the screening standard.",
    evidence_blocks: [{ title: "Screen v1", data: "PRISM 19Q4", method: "pre-registered screen", outputs: "candidate table", limitations: "in-silico only" }],
    limitations: "No wet-lab confirmation yet.",
    stage: "Checked",
    decisive_external_test: "A blinded wet-lab assay of the named candidate.",
  });
  assert.equal(v.ok, true);
  assert.equal(v.fields.evidence_blocks.length, 1);
  assert.equal(v.fields.stage, "Checked");
});

await acheck("schema v2: unknown fields and last_novelty_check are refused here", async () => {
  assert.equal(N.validateSchemaV2Fields({ why: "nope" }).ok, false);
  assert.equal(N.validateSchemaV2Fields({ last_novelty_check: { verdict: "NOVEL" } }).ok, false);
  assert.equal(N.validateSchemaV2Fields({}).ok, false);
});

await acheck("schema v2: bad stage, oversized text, malformed block refused; null clears", async () => {
  assert.equal(N.validateSchemaV2Fields({ stage: "Almost" }).ok, false);
  assert.equal(N.validateSchemaV2Fields({ limitations: "x".repeat(4001) }).ok, false);
  assert.equal(N.validateSchemaV2Fields({ evidence_blocks: [{ bogus: "x" }] }).ok, false);
  assert.equal(N.validateSchemaV2Fields({ evidence_blocks: [{}] }).ok, false);
  const v = N.validateSchemaV2Fields({ limitations: null });
  assert.equal(v.ok, true); assert.equal(v.fields.limitations, null);
});

// ---------------- Part E: funnel bookkeeping ----------------

await acheck("funnel: a valid batch validates and its ratio line carries the three ratios", async () => {
  const v = F.validateBatch({ campaign: "genome-gazing-pilot", generated_by_model: "model-x", leads: 1000, candidates: 100, filed: 10 }, NOW);
  assert.equal(v.ok, true);
  const line = F.ratioLine(v.batch);
  assert.ok(line.includes("Leads 1000 → Candidates 100 → Filed 10"));
  assert.ok(line.includes("lead→candidate 10.0%"));
  assert.ok(line.includes("lead→filed 1.0%"));
});

await acheck("funnel: a widening funnel and a missing model stamp are refused", async () => {
  assert.equal(F.validateBatch({ campaign: "c", generated_by_model: "m", leads: 10, candidates: 20, filed: 1 }, NOW).ok, false);
  assert.equal(F.validateBatch({ campaign: "c", leads: 10, candidates: 5, filed: 1 }, NOW).ok, false);
  assert.equal(F.validateBatch({ campaign: "c", generated_by_model: "m", leads: 10.5, candidates: 5, filed: 1 }, NOW).ok, false);
});

await acheck("funnel: an all-zero batch renders ratios without NaN", async () => {
  const v = F.validateBatch({ campaign: "empty-run", generated_by_model: "m", leads: 0, candidates: 0, filed: 0 }, NOW);
  assert.equal(v.ok, true);
  assert.ok(!F.ratioLine(v.batch).includes("NaN"));
  assert.ok(F.renderRatioTable([v.batch]).includes("empty-run"));
});

console.log(`\nPASS ${passed} checks`);
