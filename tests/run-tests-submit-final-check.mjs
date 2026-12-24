// SUBMIT-FINAL-CHECK — regression suite for the 2026-12-21
// closing-verdict bug (FINAL-CHECK-CLAUDE-LANE-2026-12-21.md), plus
// the 2026-12-22 scoping regression (FINAL-CHECK-UNBLOCK-2026-12-22.md):
// the submit path validated the WHOLE final-checks doc, so two
// stamped records whose per-claim kill grades were never backfilled
// (kill_result_occurred null on criterion-carrying claims) refused
// EVERY verdict board-wide with KILL_CRITERION_VIOLATION. The submit
// path now validates only the filing's own problem; the whole-doc
// form remains for /board-update publishes.
// submitFinalCheck set kill_result_occurred only at record level
// while validateFinalChecksClaims requires the boolean on EACH
// claim object, so every verdict that closes a record
// (not-reproduced, or a fired kill criterion) was refused with
// KILL_CRITERION_VIOLATION — while reproduced verdicts, which land
// in "filed" and never trip the closed-record rule, filed fine.
// The asymmetry is exactly what an end-to-end submit test catches
// and what the scheduler suite's fake host could not: this suite
// drives the REAL AgentWorldDO.submitFinalCheck against a stub
// in-memory aw_kv store.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-submit-test-"));
// Copy the whole src module graph (worker.mjs imports core,
// citations, budget, autoconnect, surfaces, scheduler, data stub).
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-21", ranking: {}, final_checks: [], problems: [
    { id: "submit-prob", title: "Title submit-prob", field: "science", status: "open",
      impact: 5, tractability: 5, why: "A dummy problem for submit tests.",
      statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null } ] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO, entryRefForValidation, validateFinalChecksClaims } = await import(pathToFileURL(join(dir, "worker.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// A tiny in-memory aw_kv: just enough SQL surface for kvJson /
// kvPut / saveFinalChecksDoc; every other statement is a no-op miss
// (the same tolerance the health suite's stub relies on).
function makeSql() {
  const kv = new Map();
  return { exec: (query, ...params) => {
    const q = String(query);
    if (/INSERT OR REPLACE INTO aw_kv/i.test(q)) {
      if (params.length >= 2) { kv.set(params[0], params[1]); return []; }
      const m = q.match(/VALUES \('([^']+)'/);
      if (m) { kv.set(m[1], params[0]); return []; }
      return [];
    }
    if (/SELECT v FROM aw_kv WHERE k = \?/i.test(q)) {
      const v = kv.get(params[0]);
      return v === undefined ? [] : [{ v }];
    }
    return [];
  } };
}

const KC = "the independent re-run lands below the stated bar";
// ITEM 10 (2026-12-24): verdict submits now require structured
// caveats; every filing in this suite carries a valid set.
const CAVEATS = { scope: "the claim exactly as filed", conditions_tested: ["the stated bar, recomputed independently"],
  conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] };
const KC2 = "the sibling claim dies if the re-run misses its bar";
async function makeWorld() {
  const claimEntry = { problem_id: "submit-prob", agent_id: "claimer-x",
    accepted_at: "2026-12-20T00:00:00.000Z", kind: "result",
    entry: "Solved it, numbers attached.", kill_criterion: KC, citation_verified: true };
  const checkEntry = { problem_id: "submit-prob", agent_id: "checker-z",
    accepted_at: "2026-12-21T00:00:00.000Z", kind: "verification",
    entry: "Independent re-run filed.", kill_criterion: null, citation_verified: null };
  const claimRef = await entryRefForValidation(claimEntry);
  const entries = [claimEntry, checkEntry];
  const state = { storage: { sql: makeSql() }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.allEntries = () => entries;
  obj.finalChecksDoc = { final_checks: [{ problem_id: "submit-prob", title: "Title submit-prob",
    state: "taken", taken_by: "checker-z", taken_at: "2026-12-21T00:00:00.000Z", job_id: "mcp-checker-z-1",
    claims: [{ entry_ref: claimRef, claimant_agent_id: "claimer-x", kind: "result",
      kill_criterion: KC, kill_result_occurred: null }],
    check_outcome: null }] };
  return { obj, entries, claimRef };
}
const rec = (obj) => obj.finalChecksDoc.final_checks[0];

await acheck("not-reproduced verdict with an unfired kill criterion closes the record", async () => {
  const { obj, entries, claimRef } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "not-reproduced", kill_results: [{ entry_ref: claimRef, fired: false }] , caveats: CAVEATS });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.state, "closed-failed");
  assert.equal(rec(obj).state, "closed-failed");
  assert.equal(rec(obj).closed_reason, "not reproduced");
  // The fix: the grade is on the CLAIM, not only on the record.
  assert.equal(rec(obj).claims[0].kill_result_occurred, false);
  assert.equal(rec(obj).kill_result_occurred, false);
  assert.deepEqual(await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries), []);
});

await acheck("a fired kill criterion closes the record even on a reproduced verdict", async () => {
  const { obj, entries, claimRef } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "reproduced", kill_results: [{ entry_ref: claimRef, fired: true }] , caveats: CAVEATS });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.state, "closed-failed");
  assert.equal(rec(obj).claims[0].kill_result_occurred, true);
  assert.ok(rec(obj).closed_reason.includes(KC), "closed_reason names the fired criterion");
  assert.equal(rec(obj).check_outcome.eligible_for_stamping, false);
  assert.deepEqual(await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries), []);
});

await acheck("reproduced with an unfired kill still files (the asymmetry control)", async () => {
  const { obj, entries, claimRef } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "reproduced", kill_results: [{ entry_ref: claimRef, fired: false }] , caveats: CAVEATS });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.state, "filed");
  assert.equal(rec(obj).check_outcome.eligible_for_stamping, true);
  assert.equal(rec(obj).claims[0].kill_result_occurred, false);
  assert.deepEqual(await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries), []);
});

await acheck("an ungraded kill criterion is still refused, record untouched", async () => {
  const { obj } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "not-reproduced" , caveats: CAVEATS });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "KILL_RESULT_MISSING");
  assert.equal(rec(obj).state, "taken");
  assert.equal(rec(obj).claims[0].kill_result_occurred, null);
});

// A malformed sibling: a CLOSED record on an unrelated problem
// whose criterion-carrying claim never got its kill_result_occurred
// grade — the exact live shape that froze the board on 2026-12-22.
async function addMalformedSibling(obj, entries) {
  const sibEntry = { problem_id: "other-prob", agent_id: "claimer-y",
    accepted_at: "2026-12-19T00:00:00.000Z", kind: "result",
    entry: "Sibling claim, stamped in an earlier phase.", kill_criterion: KC2, citation_verified: true };
  const sibRef = await entryRefForValidation(sibEntry);
  entries.push(sibEntry);
  obj.finalChecksDoc.final_checks.push({ problem_id: "other-prob", title: "Title other-prob",
    state: "closed-passed",
    claims: [{ entry_ref: sibRef, claimant_agent_id: "claimer-y", kind: "result",
      kill_criterion: KC2, kill_result_occurred: null }],
    check_outcome: { verdict: "reproduced", kill_criterion_fired: null, stamped: true } });
  return sibRef;
}

await acheck("a filing on a clean problem succeeds while another problem's closed record is malformed", async () => {
  const { obj, entries, claimRef } = await makeWorld();
  await addMalformedSibling(obj, entries);
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "reproduced", kill_results: [{ entry_ref: claimRef, fired: false }] , caveats: CAVEATS });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.state, "filed");
  // The sibling's malformation is untouched by the filing.
  const sib = obj.finalChecksDoc.final_checks.find((x) => x.problem_id === "other-prob");
  assert.equal(sib.claims[0].kill_result_occurred, null);
});

await acheck("the scoped validator reports only the scoped problem's violations", async () => {
  const { obj, entries } = await makeWorld();
  await addMalformedSibling(obj, entries);
  const all = await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries);
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.ok(all[0].includes("other-prob"), "the whole-doc form still detects the sibling");
  assert.deepEqual(await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries, { problem_id: "submit-prob" }), []);
  const scopedSib = await validateFinalChecksClaims(obj.finalChecksDoc.final_checks, entries, { problem_id: "other-prob" });
  assert.equal(scopedSib.length, 1, JSON.stringify(scopedSib));
});

await acheck("a filing on a problem whose own claim record is malformed is still refused", async () => {
  const { obj, claimRef } = await makeWorld();
  rec(obj).claims[0].kill_criterion = "an altered criterion, not the filer's words";
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "not-reproduced", kill_results: [{ entry_ref: claimRef, fired: false }] , caveats: CAVEATS });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "KILL_CRITERION_VIOLATION");
  assert.ok(r.message.includes("submit-prob"), "the refusal names the filing's own problem");
  assert.equal(rec(obj).state, "taken");
  assert.equal(rec(obj).claims[0].kill_result_occurred, null);
});

await acheck("the journaled outcome carries the per-claim grades for re-application", async () => {
  const { obj, claimRef } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "submit-prob",
    verdict: "not-reproduced", kill_results: [{ entry_ref: claimRef, fired: false }] , caveats: CAVEATS });
  assert.equal(r.ok, true, JSON.stringify(r));
  const journal = obj.claimsJournalLoad();
  const outcome = journal.outcomes["submit-prob"];
  assert.ok(outcome, "outcome journaled");
  assert.equal(outcome.kill_result_occurred, false);
  assert.deepEqual(outcome.claim_kill_results, { [claimRef]: false });
});

console.log(`\nPASS ${passed} checks`);
