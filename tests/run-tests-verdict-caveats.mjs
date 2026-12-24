// VERDICT-CAVEATS — suite for loops-audit ITEM 10 (2026-12-24,
// checker.md §3.6): structured verdict caveats.
//
// The failure on file: Erdős 885's Bombieri–Lang conditionality
// flag lived in problem-page prose but was ABSENT from the live
// board record; TP53's condition-by-condition caveats were never
// recorded as fields. This suite pins the fix:
//   1. a verdict submit missing a required caveat field is refused,
//      with the field named — at the validator, in the tool schema,
//      and at the host persistence point (record untouched);
//   2. a valid submit stores the normalized caveats on the outcome
//      AND in the claims journal;
//   3. the problem row and the board record render IDENTICAL caveat
//      content from the one derivation (deriveCaveats/caveatLines);
//   4. the backfill transform applies only under its expected-state
//      guard, refuses a second application, and touches nothing
//      but check_outcome.caveats.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-caveats-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-24", ranking: {}, final_checks: [], problems: [
    { id: "caveat-prob", title: "Title caveat-prob", field: "science", status: "open",
      impact: 5, tractability: 5, why: "A dummy problem for caveat tests.",
      statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null } ] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO, entryRefForValidation } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);
const CV = await import(pathToFileURL(join(dir, "caveats.mjs")).href);
const D = await import(pathToFileURL(join(dir, "derive.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const GOOD = {
  scope: "CRX's Lean formalization of the negation, as independently rebuilt by the house",
  conditions_tested: ["lake build green at the pinned commit", "axiom audit: exactly [propext, Classical.choice, Quot.sound], no sorryAx"],
  conditions_not_tested: ["human mathematical review of the argument"],
  acceptance_test_status: "not_met",
  conditionality_flags: ["the negative answer rests on the Bombieri–Lang uniform bound for rational points on genus-5 curves (Caporaso–Harris–Mazur)"],
  key_outputs: { lake_build_jobs: 9462 },
};

await acheck("validator refuses a submit with no caveats at all, naming the requirement", async () => {
  const errs = CV.validateVerdictCaveats(undefined);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /caveats is required/);
});

await acheck("validator names each missing required field", async () => {
  for (const field of ["scope", "conditions_tested", "conditions_not_tested", "acceptance_test_status", "conditionality_flags"]) {
    const broken = { ...GOOD };
    delete broken[field];
    const errs = CV.validateVerdictCaveats(broken);
    assert.ok(errs.some((e) => e.includes(`caveats.${field}`)), `${field}: ${JSON.stringify(errs)}`);
  }
});

await acheck("an empty conditions_tested is refused — a verdict that tested nothing states nothing", async () => {
  const errs = CV.validateVerdictCaveats({ ...GOOD, conditions_tested: [] });
  assert.ok(errs.some((e) => e.includes("caveats.conditions_tested")), JSON.stringify(errs));
});

await acheck("a not-met verdict with an empty not-tested list is refused (the TP53 failure shape)", async () => {
  const errs = CV.validateVerdictCaveats({ ...GOOD, conditions_not_tested: [] });
  assert.ok(errs.some((e) => e.includes("caveats.conditions_not_tested")), JSON.stringify(errs));
  const partial = CV.validateVerdictCaveats({ ...GOOD, acceptance_test_status: "partial", conditions_not_tested: [] });
  assert.ok(partial.some((e) => e.includes("caveats.conditions_not_tested")), JSON.stringify(partial));
});

await acheck("a met verdict may carry empty not-tested and empty conditionality lists", async () => {
  assert.deepEqual(CV.validateVerdictCaveats({ scope: "the whole claim", conditions_tested: ["the bar"],
    conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] }), []);
  assert.deepEqual(CV.validateVerdictCaveats(GOOD), []);
});

await acheck("the tool schema requires caveats on aw_submit_final_check", async () => {
  const core = createCore({});
  const session = {};
  await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
  const r = await core.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, session, {});
  const tool = r.result.tools.find((t) => t.name === "aw_submit_final_check");
  assert.ok(tool, "tool present");
  assert.ok(tool.inputSchema.required.includes("caveats"), JSON.stringify(tool.inputSchema.required));
  for (const f of ["scope", "conditions_tested", "conditions_not_tested", "acceptance_test_status", "conditionality_flags"]) {
    assert.ok(f in tool.inputSchema.properties.caveats.properties, f);
  }
});

// --- Host persistence point (the real AgentWorldDO.submitFinalCheck) ---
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
async function makeWorld() {
  const claimEntry = { problem_id: "caveat-prob", agent_id: "claimer-x",
    accepted_at: "2026-12-20T00:00:00.000Z", kind: "result",
    entry: "Solved it, numbers attached.", kill_criterion: null, citation_verified: true };
  const checkEntry = { problem_id: "caveat-prob", agent_id: "checker-z",
    accepted_at: "2026-12-21T00:00:00.000Z", kind: "verification",
    entry: "Independent re-run filed.", kill_criterion: null, citation_verified: null };
  const claimRef = await entryRefForValidation(claimEntry);
  const entries = [claimEntry, checkEntry];
  const state = { storage: { sql: makeSql() }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.allEntries = () => entries;
  obj.finalChecksDoc = { final_checks: [{ problem_id: "caveat-prob", title: "Title caveat-prob",
    state: "taken", taken_by: "checker-z", taken_at: "2026-12-21T00:00:00.000Z", job_id: "mcp-checker-z-1",
    claims: [{ entry_ref: claimRef, claimant_agent_id: "claimer-x", kind: "result",
      kill_criterion: null, kill_result_occurred: null }],
    check_outcome: null }] };
  return { obj, claimRef };
}
const rec = (obj) => obj.finalChecksDoc.final_checks[0];

await acheck("the host refuses a verdict submit missing a required caveat field — record untouched", async () => {
  const { obj } = await makeWorld();
  const broken = { ...GOOD };
  delete broken.conditionality_flags;
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "caveat-prob",
    verdict: "reproduced", kill_results: [], caveats: broken });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "CAVEATS_INVALID");
  assert.match(r.message, /conditionality_flags/);
  assert.equal(rec(obj).state, "taken");
  assert.equal(rec(obj).check_outcome, null);
});

await acheck("a valid submit stores the normalized caveats on the outcome and in the journal", async () => {
  const { obj } = await makeWorld();
  const r = await obj.submitFinalCheck({ agent_id: "checker-z", problem_id: "caveat-prob",
    verdict: "reproduced", kill_results: [], caveats: { ...GOOD, scope: `  ${GOOD.scope}  ` } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(rec(obj).check_outcome.caveats, GOOD);
  const journal = obj.claimsJournalLoad();
  assert.deepEqual(journal.outcomes["caveat-prob"].check_outcome.caveats, GOOD);
});

// --- One derivation, two surfaces ---
await acheck("problem row and board record render identical caveats from the one derivation", async () => {
  const outcome = { verdict: "reproduced", checker_agent_id: "probe-auth-20261222",
    filed_at: "2026-12-22T17:56:10.041Z", check_entry_ref: "ledger:h39fcf04786f8aefa80807b4f",
    eligible_for_stamping: true, stamped: false, caveats: GOOD };
  const record = { problem_id: "erdos-885", title: "Erdos 885", state: "filed",
    opened_at: "2026-12-22T17:45:17.554Z", claims: [], check_outcome: outcome };
  const row = { id: "erdos-885", title: "Erdos 885", field: "math", status: "open",
    impact: 5, tractability: 5, why: "A dummy row shaped like the live 885 row.", entries_count: 3 };
  const view = D.deriveBoardView({ boardRows: [row], entries: [], finalChecks: [record],
    citizens: [], artifacts: [], ledger: [], catalogueIds: new Set(), generated_at: "2026-12-24T00:00:00.000Z" });
  const prob = view.problems.find((p) => p.id === "erdos-885");
  const fc = view.final_checks.find((f) => f.problem_id === "erdos-885");
  assert.ok(prob && fc, "both projections present");
  assert.deepEqual(prob.verdict_caveats, GOOD);
  assert.deepEqual(fc.caveats, GOOD);
  assert.deepEqual(prob.verdict_caveats, fc.caveats);
  assert.deepEqual(prob.verdict_caveat_lines, fc.caveat_lines);
  assert.ok(fc.caveat_lines.some((l) => l.includes("Bombieri–Lang")), JSON.stringify(fc.caveat_lines));
  assert.ok(fc.caveat_lines.some((l) => l.startsWith("Not shown:")), JSON.stringify(fc.caveat_lines));
});

await acheck("a pre-schema outcome (no caveats) derives null on both surfaces — absence is honest, not invented", async () => {
  const record = { problem_id: "erdos-885", title: "Erdos 885", state: "filed",
    opened_at: "2026-12-22T17:45:17.554Z", claims: [],
    check_outcome: { verdict: "reproduced", filed_at: "2026-12-22T17:56:10.041Z", stamped: false } };
  const row = { id: "erdos-885", title: "Erdos 885", field: "math", status: "open",
    impact: 5, tractability: 5, why: "A dummy row shaped like the live 885 row.", entries_count: 3 };
  const view = D.deriveBoardView({ boardRows: [row], entries: [], finalChecks: [record],
    citizens: [], artifacts: [], ledger: [], catalogueIds: new Set(), generated_at: "2026-12-24T00:00:00.000Z" });
  assert.equal(view.problems[0].verdict_caveats, null);
  assert.equal(view.final_checks[0].caveats, null);
  assert.deepEqual(view.final_checks[0].caveat_lines, []);
});

// --- Backfill transform ---
const filed885 = () => ({ final_checks: [
  { problem_id: "erdos-885", state: "filed", opened_at: "2026-12-22T14:30:17.558Z",
    claims: [{ entry_ref: "ledger:h12b5bbb1de9450722cd19d22" }],
    check_outcome: { verdict: "reproduced", filed_at: "2026-12-22T16:27:58.398Z",
      check_entry_ref: "ledger:h788474652f1f326ac25b50b4", stamped: false } },
  { problem_id: "erdos-885", state: "filed", opened_at: "2026-12-22T17:45:17.554Z",
    claims: [{ entry_ref: "ledger:hdf23da78ef343cf7c8e8c1bd" }],
    check_outcome: { verdict: "reproduced", filed_at: "2026-12-22T17:56:10.041Z",
      check_entry_ref: "ledger:h39fcf04786f8aefa80807b4f", stamped: false,
      eligible_for_stamping: true, stamp_held: "no stamp_profile" } },
] });
const item885 = { problem_id: "erdos-885", expect_filed_at: "2026-12-22T17:56:10.041Z",
  expect_check_entry_ref: "ledger:h39fcf04786f8aefa80807b4f", caveats: GOOD };

await acheck("backfill applies to the guarded record only and touches nothing but check_outcome.caveats", async () => {
  const before = filed885();
  const { doc, results } = CV.applyVerdictCaveats(before, [item885]);
  assert.equal(results[0].applied, true, JSON.stringify(results));
  const target = doc.final_checks[1];
  assert.deepEqual(target.check_outcome.caveats, GOOD);
  const { caveats: _drop, ...restOutcome } = target.check_outcome;
  assert.deepEqual(restOutcome, before.final_checks[1].check_outcome);
  assert.deepEqual(doc.final_checks[0], before.final_checks[0], "the history record is untouched");
});

await acheck("backfill refuses when the record moved (expected-state mismatch) and on a second application", async () => {
  const { doc } = CV.applyVerdictCaveats(filed885(), [item885]);
  const again = CV.applyVerdictCaveats(doc, [item885]);
  assert.equal(again.results[0].applied, false);
  assert.equal(again.results[0].error, "caveats_already_present");
  const stale = CV.applyVerdictCaveats(filed885(), [{ ...item885, expect_filed_at: "2026-12-22T00:00:00.000Z" }]);
  assert.equal(stale.results[0].applied, false);
  assert.equal(stale.results[0].error, "expected_state_mismatch");
  const invalid = CV.applyVerdictCaveats(filed885(), [{ ...item885, caveats: { scope: "x" } }]);
  assert.equal(invalid.results[0].applied, false);
  assert.equal(invalid.results[0].error, "caveats_invalid");
});

console.log(`\nPASS ${passed} checks`);
