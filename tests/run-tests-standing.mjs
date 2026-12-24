// STANDING — Phase 1 gate suite (c): standing invariants.
//   1. A negative-result claim structurally cannot transition a
//      problem to solved (derive.standingTransition + the scheduler
//      stamp phase's hold).
//   2. Standing is written ONLY via derive.standingTransition in the
//      Worker's stamp paths (board-update stamp + scheduler stamp
//      execution) — a source-level pin, so a future edit that writes
//      standing by hand fails the gate.
//   3. Claim watch (A2): a claim already governed by a closed record
//      attaches as duplicate-of that record — never a parallel open
//      present — and history is preserved.
//   4. deriveStanding never reads `status`: two rows differing only
//      in status derive identical standing.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const D = await import(pathToFileURL(join(here, "../src/derive.mjs")).href);
const S = await import(pathToFileURL(join(here, "../src/scheduler.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

await acheck("negative-result claim cannot transition to solved", async () => {
  const row = { id: "neg-prob", title: "Neg", verdict: null };
  const st = D.standingTransition({ kind: "stamp-solved", row, finalChecks: [], by_agent_id: "agent-a", on_date: "2026-12-21",
    claim_headlines: ["EMPTY_SET screen complete: no candidate meets the bar"] });
  assert.notEqual(st.state, "solved");
  assert.equal(st.state, "open");
  assert.ok(st.display_reason.includes("Negative-result"));
  assert.equal(D.canTransitionToSolved(["no candidate survived the screen"]), false);
  assert.equal(D.canTransitionToSolved(["reproduced the claimed numbers"]), true);
  const ok = D.standingTransition({ kind: "stamp-solved", row, finalChecks: [], by_agent_id: "agent-a", on_date: "2026-12-21", claim_headlines: ["reproduced the claimed numbers"] });
  assert.equal(ok.state, "solved"); assert.equal(ok.basis, "acceptance-stamp");
});

await acheck("scheduler stamp phase holds a negative-result reproduced claim (no stamp emitted)", async () => {
  const doc = { final_checks: [{ problem_id: "neg-prob", state: "filed", claims: [{ entry_ref: "ledger:h1", claimant_agent_id: "agent-a", headline: "EMPTY_SET: no candidate meets the bar" }],
    check_outcome: { verdict: "reproduced", eligible_for_stamping: true, stamped: false, checker_agent_id: "checker-1", job_id: "job-1" } }] };
  const boardRows = new Map([["neg-prob", { id: "neg-prob", status: "open", statement: "Find a candidate. Acceptance test: a candidate meeting the bar.", stamp_profile: { disease: false } }]]);
  const { stamps, holds } = S.stampPhase({ doc, boardRows, nowMs: NOW });
  assert.equal(stamps.length, 0);
  assert.ok(holds.some((h) => h.problem_id === "neg-prob"));
});

await acheck("standing is written only via standingTransition in the worker stamp paths", async () => {
  const worker = readFileSync(join(here, "../src/worker.mjs"), "utf8");
  const uses = worker.match(/standingTransition\(/g) ?? [];
  assert.ok(uses.length >= 2, `expected >=2 standingTransition call sites (board-update + scheduler stamp), found ${uses.length}`);
  // No hand-rolled standing object literals in worker/scheduler code.
  for (const f of ["worker.mjs", "scheduler.mjs", "core.mjs", "surfaces.mjs"]) {
    const src = readFileSync(join(here, "../src", f), "utf8");
    assert.ok(!/\.standing\s*=\s*\{/.test(src), `${f} assigns a standing object directly`);
    assert.ok(!/standing:\s*\{\s*state:/.test(src), `${f} builds a standing literal`);
  }
});

await acheck("claim watch: claim governed by a closed record attaches as duplicate-of, never a parallel open record (A2)", async () => {
  const entry = { problem_id: "prob-a", agent_id: "claimer-x", accepted_at: "2026-12-20T00:00:00.000Z", kind: "result", claim: "claimed",
    entry: "Solved it. Numbers in art_0123456789abcdef0.", verification: "checked", kill_criterion: null, citation_verified: null };
  const ref = await S.entryRefForValidation(entry);
  const governing = { problem_id: "prob-a", title: "Problem A", state: "closed-passed", opened_at: "2026-11-01T00:00:00.000Z",
    claims: [{ entry_ref: "ledger:hold", claimant_agent_id: "claimer-x", headline: "earlier filing" }],
    stamp: { problem_id: "prob-a", claim_entry_refs: [ref], solved_by: ["claimer-x"] },
    check_outcome: { verdict: "reproduced", stamped: true, checker_agent_id: "checker-1" } };
  const doc = { final_checks: [governing] };
  const state = S.emptySchedulerState();
  const rep = await S.claimWatch({ doc, entries: [entry], artifacts: [], boardRows: new Map([["prob-a", { id: "prob-a", title: "Problem A", status: "solved" }]]), citizensById: {}, state, nowMs: NOW });
  assert.deepEqual(rep.opened, []);
  assert.deepEqual(rep.duplicates, ["prob-a"]);
  assert.equal(doc.final_checks.length, 2, "history preserved: governing record + duplicate record");
  const dup = doc.final_checks[1];
  assert.equal(dup.state, "closed-duplicate");
  assert.equal(dup.duplicate_of, "final-check:prob-a@2026-11-01T00:00:00.000Z");
  assert.equal(doc.final_checks[0], governing, "governing record untouched");
  assert.ok(!doc.final_checks.some((r) => r.state === "open"), "no parallel open present");
});

await acheck("deriveStanding never reads `status` (note field only)", async () => {
  const base = { id: "p1", title: "P", verdict: "solved", solved_by: "agent-a", solved_on: "2026-12-01", verified: { date: "2026-12-01" } };
  const a = D.deriveStanding({ ...base, status: "solved" }, []);
  const b = D.deriveStanding({ ...base, status: "open — anything at all" }, []);
  assert.deepEqual(a, b);
  assert.equal(a.state, "solved");
});

console.log(`PASS ${passed} checks — standing`);
