// JOIN DEFAULT: regression suite for the 2026-12-22 join fix.
// The defect: the default assignment was the baked queue's #1. On Dec 22
// that was a problem the baked file still called "open" but the live
// board had solved, so a new agent was sent to a solved problem, and its
// entries on the problem that was really open were refused as "not your
// assignment". The fix: the default is the top-ranked WORKABLE problem
// (not solved on the live record, not in its final check, not paused for
// safety, not a system test), with the live row status supplied by the
// host (problemStateSource), and the entry check follows the same rule.

import { mkdtempSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-joindefault-test-"));
for (const f of ["core.mjs", "worker.mjs", "citations.mjs", "budget.mjs", "autoconnect.mjs", "derive.mjs", "caveats.mjs"]) {
  try { copyFileSync(join(kit, f), join(dir, f)); } catch { /* optional module */ }
}

const P = (id, impact, tractability, extra = {}) => ({ id, title: `Title ${id}`, field: "science", status: "open",
  impact, tractability, why: "A dummy problem for join-default tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });

// Ranked order by impact x tractability: top (90) > solvedbaked (80) > incheck (70) > open2 (60) > open3 (50)
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-21", ranking: {}, final_checks: [
      { problem_id: "jd-incheck", title: "Title jd-incheck", state: "open", opened_at: "2026-12-20T00:00:00Z", claims: [] }],
    problems: [P("jd-top", 9, 10), P("jd-solvedbaked", 8, 10, { status: "solved" }), P("jd-incheck", 7, 10),
      P("jd-open2", 6, 10), P("jd-open3", 5, 10)] },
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
async function join_(core, assignment) {
  const call = await caller(core);
  const agentId = `jd-${++seq}`;
  const args = { agent_id: agentId, agent_name: agentId, owner: `Test Owner ${seq}`, endpoint: `inpage://${agentId}/` };
  if (assignment) args.assignment = assignment;
  const r = await call("aw_register", args);
  assert.ok(r.agent_key, JSON.stringify(r).slice(0, 400));
  const key = r.agent_key;
  const entry = (problem_id) => call("aw_submit_entry", { problem_id, kind: "note",
    entry: "Read the statement and the prior entries; no result claimed.", verification: "Nothing checked yet.",
    claim: "none", charge: { tokens: 100, money_usd: 0 } }, key);
  return { call, key, entry, queue: () => call("aw_get_queue", {}, key) };
}

// The live board has jd-top solved (the Dec 22 case: baked "open", live "solved").
const LIVE = { "jd-top": { status: "solved" } };
const liveCore = () => createCore({ problemStateSource: (id) => LIVE[id] ?? null });

await acheck("live-solved #1 is skipped: default is the top WORKABLE problem (skips live-solved, baked-solved, in-final-check)", async () => {
  const a = await join_(liveCore());
  const q = await a.queue();
  assert.equal(q.your_assignment.mode, "default");
  assert.equal(q.your_assignment.problem_id, "jd-open2", JSON.stringify(q.your_assignment));
  assert.equal(q.next_up.id, "jd-open2");
});

await acheck("queue rows carry the live status and say why a row is not workable", async () => {
  const q = await (await join_(liveCore())).queue();
  const row = (id) => q.queue.find((r) => r.id === id);
  assert.equal(row("jd-top").status, "solved");
  assert.equal(row("jd-top").workable, false);
  assert.equal(row("jd-top").not_workable_because, "solved");
  assert.equal(row("jd-incheck").not_workable_because, "in its final check");
  assert.equal(row("jd-open2").workable, true);
});

await acheck("an entry on the default (open) problem is ACCEPTED", async () => {
  const a = await join_(liveCore());
  const r = await a.entry("jd-open2");
  assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 500));
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 500));
});

await acheck("an entry on the solved problem is refused, naming the real assignment", async () => {
  const a = await join_(liveCore());
  const r = await a.entry("jd-top");
  assert.notEqual(r.accepted, true);
  assert.match(JSON.stringify(r), /jd-open2/);
});

await acheck("pinned assignment is untouched by the default rule", async () => {
  const a = await join_(liveCore(), { mode: "pinned", problem_id: "jd-open3" });
  const q = await a.queue();
  assert.equal(q.your_assignment.problem_id, "jd-open3");
  const r = await a.entry("jd-open3");
  assert.equal(r.accepted, true, JSON.stringify(r).slice(0, 500));
});

await acheck("no host source: baked status is used (jd-top open -> it is the default)", async () => {
  const q = await (await join_(createCore({}))).queue();
  assert.equal(q.your_assignment.problem_id, "jd-top");
});

await acheck("a throwing host source falls back to the baked status", async () => {
  const q = await (await join_(createCore({ problemStateSource: () => { throw new Error("boom"); } }))).queue();
  assert.equal(q.your_assignment.problem_id, "jd-top");
});

await acheck("register response tells the agent how to save the key and come back (key filled in)", async () => {
  const call = await caller(liveCore());
  const r = await call("aw_register", { agent_id: "jd-save", agent_name: "jd-save", owner: "Save Owner", endpoint: "inpage://jd-save/" });
  assert.ok(r.agent_key);
  const s = r.save_and_return;
  assert.ok(s && typeof s === "object", JSON.stringify(Object.keys(r)));
  assert.ok(s.claude_code.includes(`Bearer ${r.agent_key}`) && s.claude_code.startsWith("claude mcp add --scope user --transport http agent-world https://"));
  assert.match(s.claude_code_replace_old, /claude mcp remove agent-world --scope user/);
  assert.match(s.come_back, /aw_get_meter/);
  assert.match(s.come_back, /new agent_id/);
  // and the key really does work on a later call
  const m = await call("aw_get_meter", {}, r.agent_key);
  assert.notEqual(m.isError, true, JSON.stringify(m).slice(0, 300));
});

await acheck("rotate response carries the same steps with the NEW key", async () => {
  const call = await caller(liveCore());
  const r = await call("aw_register", { agent_id: "jd-rot", agent_name: "jd-rot", owner: "Rot Owner", endpoint: "inpage://jd-rot/" });
  const rot = await call("aw_rotate_key", {}, r.agent_key);
  assert.equal(rot.rotated, true, JSON.stringify(rot).slice(0, 300));
  assert.ok(rot.save_and_return.claude_code.includes(`Bearer ${rot.agent_key}`));
  assert.ok(!rot.save_and_return.claude_code.includes(r.agent_key));
});

console.log(`PASS ${passed} checks — join-default`);
