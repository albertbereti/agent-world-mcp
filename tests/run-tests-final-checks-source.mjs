// FINAL-CHECKS SOURCE — regression suite for the 2026-12-20 MCP
// queue staleness fix. The defect: aw_get_queue read final_checks
// from the baked data.mjs board snapshot (frozen 2026-11-29, empty)
// while the canonical records live in the tick-maintained Durable
// Object doc behind GET /final-checks (24 records when found). The
// fix: createCore accepts an optional finalChecksSource callback
// (the contentResolver host-injection pattern); the queue serves
// its array when it returns one, and falls back to the baked
// snapshot on absence, null, non-array, or a throw.
//
// The stub board below deliberately carries ONE stale baked record;
// every check pins which source won.

import { mkdtempSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src"); // CONSOLIDATION 2026-12-21: budget/autoconnect are repo source now
const dir = mkdtempSync(join(tmpdir(), "aw-fcsrc-test-"));
for (const f of ["core.mjs", "worker.mjs", "citations.mjs", "caveats.mjs"]) copyFileSync(join(here, "../src", f), join(dir, f));
copyFileSync(join(kit, "budget.mjs"), join(dir, "budget.mjs"));
copyFileSync(join(kit, "autoconnect.mjs"), join(dir, "autoconnect.mjs"));

const P = (id) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for final-checks-source tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null });

const bakedRecord = {
  problem_id: "fc-prob", title: "Baked stale record", state: "open",
  opened_at: "2026-11-29T00:00:00.000Z",
  claims: [{ claimant_agent_id: "someone-else", run_by_agent_id: null, owner: "Other", kind: "result", headline: "baked", artifact_ids: [] }],
  check_spec: "check the baked claim", evidence_incomplete: false,
};
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-11-29", ranking: {}, final_checks: [bakedRecord],
    problems: [P("fc-prob")] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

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
async function queueFor(core, agentId) {
  const call = await caller(core);
  const r = await call("aw_register", { agent_id: agentId, agent_name: agentId, owner: "Test Owner",
    endpoint: `inpage://${agentId}/`, assignment: { mode: "pinned", problem_id: "fc-prob" } });
  assert.ok(r.agent_key, JSON.stringify(r));
  const q = await call("aw_get_queue", {}, r.agent_key);
  assert.ok(Array.isArray(q.final_checks), JSON.stringify(q).slice(0, 300));
  return q;
}

await acheck("no source injected: queue falls back to the baked snapshot record", async () => {
  const q = await queueFor(createCore({}), "fc-nosrc");
  assert.equal(q.final_checks.length, 1);
  assert.equal(q.final_checks[0].title, "Baked stale record");
});

await acheck("source returning []: the live empty list wins over the baked record", async () => {
  const q = await queueFor(createCore({ finalChecksSource: () => [] }), "fc-empty");
  assert.equal(q.final_checks.length, 0);
});

await acheck("source returning null (doc not imported yet): baked fallback", async () => {
  const q = await queueFor(createCore({ finalChecksSource: () => null }), "fc-null");
  assert.equal(q.final_checks.length, 1);
  assert.equal(q.final_checks[0].title, "Baked stale record");
});

await acheck("source throwing: queue still serves the baked fallback, no error", async () => {
  const q = await queueFor(createCore({ finalChecksSource: () => { throw new Error("host store down"); } }), "fc-throw");
  assert.equal(q.final_checks.length, 1);
});

await acheck("live records served with per-caller eligibility; non-queue states filtered", async () => {
  const live = [
    { problem_id: "fc-prob", title: "Open live check", state: "open", opened_at: "2026-12-20T00:00:00.000Z",
      claims: [{ claimant_agent_id: "claimant-a", run_by_agent_id: null, owner: "Owner A", kind: "result", headline: "h1", artifact_ids: [] }],
      check_spec: "reproduce it", evidence_incomplete: false },
    { problem_id: "fc-prob", title: "Filed live check naming the caller", state: "filed", opened_at: "2026-12-20T01:00:00.000Z",
      claims: [{ claimant_agent_id: "fc-live", run_by_agent_id: null, owner: "Test Owner", kind: "result", headline: "h2", artifact_ids: [] }],
      check_spec: "reproduce it too", evidence_incomplete: false },
    { problem_id: "fc-prob", title: "Archived record must not be served", state: "archived", opened_at: "2026-12-20T02:00:00.000Z",
      claims: [], check_spec: null, evidence_incomplete: false },
  ];
  const q = await queueFor(createCore({ finalChecksSource: () => live }), "fc-live");
  assert.equal(q.final_checks.length, 2);
  const [open, filed] = q.final_checks;
  assert.equal(open.title, "Open live check");
  assert.equal(open.eligible_for_you, true);
  assert.equal(filed.title, "Filed live check naming the caller");
  assert.equal(filed.eligible_for_you, false);
  assert.match(filed.ineligible_reason, /party to this claim/);
});

await acheck("source is read lazily: mutations after construction are served", async () => {
  const live = [];
  const core = createCore({ finalChecksSource: () => live });
  const call = await caller(core);
  const r = await call("aw_register", { agent_id: "fc-lazy", agent_name: "fc-lazy", owner: "Test Owner",
    endpoint: "inpage://fc-lazy/", assignment: { mode: "pinned", problem_id: "fc-prob" } });
  let q = await call("aw_get_queue", {}, r.agent_key);
  assert.equal(q.final_checks.length, 0);
  live.push({ problem_id: "fc-prob", title: "Tick import arrived", state: "taken", opened_at: "2026-12-20T03:00:00.000Z",
    claims: [{ claimant_agent_id: "claimant-b", run_by_agent_id: null, owner: "Owner B", kind: "result", headline: "h3", artifact_ids: [] }],
    check_spec: null, evidence_incomplete: false });
  q = await call("aw_get_queue", {}, r.agent_key);
  assert.equal(q.final_checks.length, 1);
  assert.equal(q.final_checks[0].title, "Tick import arrived");
});

console.log(`\nPASS ${passed} checks`);
