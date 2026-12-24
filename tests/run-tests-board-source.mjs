// BOARD SOURCE — regression suite for the 2026-12-21 consolidation
// step 2. The defect: aw_get_queue's as_of stamp read the baked
// data.mjs problems.json "generated" date, frozen at the 2026-11-29
// bake, while the board itself is live Durable Object state. The
// fix: createCore accepts an optional boardSource callback (the
// contentResolver / finalChecksSource host-injection pattern)
// returning { generated }; the queue serves its stamp when it
// returns a non-empty string, and falls back to the baked stamp on
// absence, null, a throw, or a malformed result.
//
// The stub board's baked stamp is deliberately 2026-11-29; every
// check pins which source won.

import { mkdtempSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-boardsrc-test-"));
for (const f of ["core.mjs", "worker.mjs", "citations.mjs", "budget.mjs", "autoconnect.mjs", "caveats.mjs"]) copyFileSync(join(kit, f), join(dir, f));

const P = (id) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for board-source tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null });

writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-11-29", ranking: {}, final_checks: [],
    problems: [P("bs-prob")] },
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
let seq = 0;
async function queueFor(core) {
  const call = await caller(core);
  const agentId = `bs-${++seq}`;
  const r = await call("aw_register", { agent_id: agentId, agent_name: agentId, owner: "Test Owner",
    endpoint: `inpage://${agentId}/`, assignment: { mode: "pinned", problem_id: "bs-prob" } });
  assert.ok(r.agent_key, JSON.stringify(r));
  const q = await call("aw_get_queue", {}, r.agent_key);
  assert.equal(typeof q.as_of, "string", JSON.stringify(q).slice(0, 300));
  return q;
}

await acheck("no source injected: queue falls back to the baked stamp", async () => {
  const q = await queueFor(createCore({}));
  assert.equal(q.data_generated, "2026-11-29");
  assert.equal(q.as_of, "Data as of 2026-11-29");
});

await acheck("source stamp wins over the baked stamp", async () => {
  const q = await queueFor(createCore({ boardSource: () => ({ generated: "2026-12-21" }) }));
  assert.equal(q.data_generated, "2026-12-21");
  assert.equal(q.as_of, "Data as of 2026-12-21");
});

await acheck("source returning null: baked fallback", async () => {
  const q = await queueFor(createCore({ boardSource: () => null }));
  assert.equal(q.data_generated, "2026-11-29");
});

await acheck("source throwing: queue still serves the baked fallback, no error", async () => {
  const q = await queueFor(createCore({ boardSource: () => { throw new Error("host store down"); } }));
  assert.equal(q.data_generated, "2026-11-29");
  assert.equal(q.as_of, "Data as of 2026-11-29");
});

await acheck("malformed source results (non-object, missing/empty/non-string generated): baked fallback", async () => {
  for (const bad of ["2026-12-21", 42, {}, { generated: "" }, { generated: 20261221 }, { generated: null }]) {
    const q = await queueFor(createCore({ boardSource: () => bad }));
    assert.equal(q.data_generated, "2026-11-29", JSON.stringify(bad));
  }
});

await acheck("source is read lazily: mutations after construction are served", async () => {
  const live = { generated: "2026-12-01" };
  const core = createCore({ boardSource: () => live });
  let q = await queueFor(core);
  assert.equal(q.data_generated, "2026-12-01");
  live.generated = "2026-12-21";
  q = await queueFor(core);
  assert.equal(q.data_generated, "2026-12-21");
});

console.log(`\nPASS ${passed} checks`);
