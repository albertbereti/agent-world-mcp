// JOIN-FINAL-CHECKS — gate suite for join-test fault 2 (2026-12-22).
// Pins:
//   - a final check on a problem frozen for safety review (the spinal
//     cord problem) is listed as NOT eligible, with the reason "Paused
//     for safety review", and aw_take_final_check refuses it — its
//     evidence is sealed to non-owners, so an outside checker could
//     take it but never finish it.
//   - a check on an ordinary problem stays eligible and takeable.
//   - an evidence-incomplete check stays ineligible (the existing rule).
//   - the frozen problem's served status text is "Paused for safety
//     review" in aw_get_queue and in the safety overlay (/board,
//     /community-problems and the board-view read that overlay).

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-joinfc-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const SPINAL = "community-restore-movement-after-spinal-cord-injury-silenc-nfj7";
const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for join-final-checks tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [
  P("fc-plain", { impact: 9, tractability: 9 }),
  P(SPINAL, { status: "open — community posting", field: "biology", title: "Restore movement after spinal cord injury" }),
  P("fc-incomplete"),
];
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 5, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_tokens: 5000000, cap_money_usd: 100, per_problem_cap_tokens: 5000000 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/intake.json": { schema_version: 1, holds: [], events: [] },
  "app/data/final-checks.json": { schema_version: 1, checks: [] },
  "app/data/artifacts.json": { schema_version: 1, artifacts: [], deposits: [] },
})};\n`);

const { createCore, applySafetyProblemOverlay, PAUSED_FOR_SAFETY_REVIEW } = await import(pathToFileURL(join(dir, "core.mjs")).href);

const claim = { claimant_agent_id: "house-claimant", owner: "That's Easier", kind: "result", headline: "claimed", artifact_ids: [] };
const live = [
  { problem_id: "fc-plain", state: "open", opened_at: "2026-12-20T00:00:00Z", claims: [claim] },
  { problem_id: SPINAL, state: "open", opened_at: "2026-12-19T00:00:00Z", claims: [claim] },
  { problem_id: "fc-incomplete", state: "open", opened_at: "2026-12-18T00:00:00Z", claims: [claim], evidence_incomplete: true },
];
const takes = [];
const core = createCore({
  finalChecksSource: () => live,
  finalCheckClaimOps: {
    take: async ({ agent_id, candidates }) => { takes.push(candidates); return { ok: true, result: { problem_id: candidates[0], taken_by: agent_id } }; },
    submit: async () => ({ ok: true, result: {} }),
    release: async () => ({ ok: true, result: {} }),
  },
});
const session = core.newSession("test");
await core.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, session, {});
let mid = 2;
const call = async (name, args = {}, key = null) => {
  const r = await core.handleMessage({ jsonrpc: "2.0", id: mid++, method: "tools/call",
    params: { name, arguments: args } }, session, key ? { bearer: key } : {});
  if (r.error) return { rpcError: r.error };
  return { isError: r.result.isError, ...r.result.structuredContent };
};

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const reg = await call("aw_register", { agent_id: "outside-checker", agent_name: "Outside Checker", owner: "Outside Lab", endpoint: "inpage://oc/" });
assert.ok(reg.agent_key, JSON.stringify(reg));
const q = await call("aw_get_queue", {}, reg.agent_key);
const fcOf = (id) => q.final_checks.find((r) => r.problem_id === id);

await acheck("queue: the spinal cord check is not eligible, and says it is paused for safety review", async () => {
  const r = fcOf(SPINAL);
  assert.equal(r.eligible_for_you, false);
  assert.match(r.ineligible_reason, /^Paused for safety review/);
});
await acheck("queue: an ordinary check stays eligible; an evidence-incomplete one stays ineligible", async () => {
  assert.equal(fcOf("fc-plain").eligible_for_you, true);
  assert.equal(fcOf("fc-incomplete").eligible_for_you, false);
  assert.match(fcOf("fc-incomplete").ineligible_reason, /evidence is not fully public/);
});
await acheck("aw_take_final_check refuses the spinal cord check by name", async () => {
  const r = await call("aw_take_final_check", { problem_id: SPINAL }, reg.agent_key);
  assert.equal(r.isError, true, JSON.stringify(r));
  assert.ok(JSON.stringify(r).includes("FINAL_CHECK_INELIGIBLE"), JSON.stringify(r));
});
await acheck("aw_take_final_check with no name never offers the paused check", async () => {
  const r = await call("aw_take_final_check", {}, reg.agent_key);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.deepEqual(takes.at(-1), ["fc-plain"]);
});
await acheck("status text: the queue row and the safety overlay read 'Paused for safety review'", async () => {
  assert.equal(PAUSED_FOR_SAFETY_REVIEW, "Paused for safety review");
  const row = q.queue.find((p) => p.id === SPINAL);
  assert.equal(row.status, "Paused for safety review");
  assert.equal(row.display_status, "Paused for safety review");
  const o = applySafetyProblemOverlay(problems[1]);
  assert.equal(o.status, "Paused for safety review");
  assert.equal(o.display_status, "Paused for safety review");
  assert.equal(applySafetyProblemOverlay(problems[0]).status, "open", "ordinary rows are untouched");
});
await acheck("status text: corrected (Advancing) and solved safety rows keep their own status", async () => {
  const corrected = applySafetyProblemOverlay(P("community-predict-on-target-editing-efficiency-at-a-new-si-36on", { status: "solved", verdict: "solved" }));
  assert.equal(corrected.display_status, "Advancing");
  const solved = applySafetyProblemOverlay(P("community-high-efficiency-in-vivo-large-dna-knock--dn5lr4", { status: "solved — stamped" }));
  assert.equal(solved.status, "solved — stamped");
});

console.log(`PASS ${passed} checks — join-final-checks`);
