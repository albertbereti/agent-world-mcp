// JOIN-COUNTS — gate suite for join-test faults 5 and 6 (2026-12-22,
// agent join test, Slack #agents). Pins:
//   (5) entries by test registrations (swarmprobe-* style ids, and
//       citizens flagged by system_test / name / owner) and by the two
//       canaries are left out of every public count: a board row's
//       entries_count, /stats entries_total, and the board-view
//       leaderboard. The rows themselves stay in the served worklog.
//   (6) one piece of work counts once: the same filing held as the
//       row's stored item, a re-dated "board-worklog" copy and the
//       agent's own "agent-entry" record is ONE entry in the served
//       worklog, entries_count, entries_total, aw_list_entries and the
//       leaderboard's entries/points.
//   + core.mjs's inline workKey equals derive.mjs's workKey.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-joincounts-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const TEXT_A = "Checked the n=12 case by exhaustive search; no counterexample.";
const VER_A = "re-ran the search script; same output";
const TEXT_B = "Second pass:   bounded the tail term.";
const VER_B = "hand-checked the inequality";
const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for join-counts tests.",
  statement: "Solve this dummy combinatorial problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
// The baked copy carries the seed-era worklog item (listed as board-worklog).
const baked = P("jc-real", { worklog: [{ agent: "jack", date: "2026-11-24", entry: TEXT_A, verification: VER_A }] });
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [baked] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const W = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const D = await import(pathToFileURL(join(dir, "derive.mjs")).href);
const C = await import(pathToFileURL(join(dir, "core.mjs")).href);
const { AgentWorldDO } = W;

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const state = { storage: {}, blockConcurrencyWhile: async (fn) => fn() };
const obj = new AgentWorldDO(state, {});
await obj.ready; obj.lastSiteSyncAt = Date.now();

// The live DO row: the seed item stored once plain and once more as a
// re-dated board-worklog copy (the sickle-cell shape), plus test and
// canary filings and an item that is also the agent's own entry.
obj.boardRows.set("jc-real", P("jc-real", { worklog: [
  { agent: "jack", date: "2026-11-24", entry: TEXT_A, verification: VER_A, telemetry: { tokens: 5 } },
  { agent: "jack", date: "2026-11-25", entry: TEXT_A, verification: VER_A, source: "board-worklog" },
  { agent: "swarmprobe-03", date: "2026-12-20", entry: "probe filing", verification: "none" },
  { agent: "canary-a", date: "2026-12-20", entry: "canary filing", verification: "none" },
  { agent: "lab-x", date: "2026-12-20", entry: "launch-check filing", verification: "none" },
  { agent: "jc-agent", date: "2026-12-21", entry: TEXT_B, verification: VER_B, source: "agent-entry" },
] }));
obj.catalogueIds = new Set(["jc-real"]);
// A citizen flagged as test material by its OWNER only (id is clean).
obj.citizensDoc = [
  { id: "jc-agent", name: "JC Agent", owner: "Outside Lab" },
  { id: "lab-x", name: "Lab X", owner: "Launch check team" },
  { id: "jack", name: "Jack", owner: "That's Easier" },
];

// The agent files the SAME work through the tools (an agent-entry record).
const core = obj.core;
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
const reg = await call("aw_register", { agent_id: "jc-agent", agent_name: "JC Agent", owner: "Outside Lab",
  endpoint: "inpage://jc-agent/", assignment: { mode: "pinned", problem_id: "jc-real" } });
assert.ok(reg.agent_key, JSON.stringify(reg));
const sub = await call("aw_submit_entry", { problem_id: "jc-real", kind: "analysis", entry: TEXT_B.replace(/\s+/g, " "),
  verification: VER_B, claim: "none", charge: { tokens: 10, money_usd: 0 } }, reg.agent_key);
assert.equal(sub.accepted, true, JSON.stringify(sub));

const getJson = async (path) => {
  const res = await obj.fetch(new Request(`https://example.invalid${path}`));
  assert.equal(res.status, 200, `${path} status`);
  return res.json();
};

await acheck("derive: workKey is date-independent and whitespace-normalised; core's copy agrees", async () => {
  const a = { agent: "x", date: "2026-11-24", entry: "a  b", verification: "v" };
  const b = { agent_id: "x", date: "2026-11-25", entry: "a b", verification: " v " };
  assert.equal(D.workKey(a, "p"), D.workKey(b, "p"));
  assert.notEqual(D.workKey(a, "p"), D.workKey({ ...a, verification: "other" }, "p"));
  for (const s of [a, b, { agent_id: "y", problem_id: "q", entry: null, verification: { o: 1 } }]) assert.equal(C.workKey(s, s.problem_id ?? "p"), D.workKey(s, s.problem_id ?? "p"));
});

await acheck("derive: countPublicWork drops canaries, test-pattern ids and flagged ids, and counts each work once", async () => {
  const items = [{ agent: "jack", entry: "e", verification: "v" }, { agent: "jack", entry: "e", verification: "v", source: "board-worklog" },
    { agent: "swarmprobe-01", entry: "t" }, { agent: "canary-b", entry: "c" }, { agent: "lab-x", entry: "l" }, { agent: "andy", entry: "r" }];
  assert.equal(D.countPublicWork(items, { problemId: "p", excludedIds: new Set(["lab-x"]) }), 2);
  assert.equal(D.isCountExcludedAgentId("canary-a"), true);
  assert.equal(D.isCountExcludedAgentId("swarmprobe-check-1"), true);
  assert.equal(D.isCountExcludedAgentId("antigravity-adam-01"), false);
});

await acheck("/board: entries_count counts each piece of work once and skips test/canary authors (2, not 7)", async () => {
  const board = await getJson("/board");
  const row = board.problems.find((p) => p.id === "jc-real");
  assert.equal(row.entries_count, 2);
  const texts = row.worklog.map((w) => `${w.agent}:${w.entry}`);
  assert.equal(texts.filter((t) => t === `jack:${TEXT_A}`).length, 1, "the seed item is served once");
  assert.equal(row.worklog.filter((w) => w.agent === "jc-agent").length, 1, "the agent's filing is served once");
  assert.equal(row.worklog[0].telemetry?.tokens, 5, "the stored copy (with telemetry) is the one kept");
  assert.ok(texts.includes("swarmprobe-03:probe filing"), "test filings stay on the record; only counts change");
});

await acheck("/stats: entries_total is the same public work count", async () => {
  const stats = await getJson("/stats");
  assert.equal(stats.entries_total, 2);
});

await acheck("aw_list_entries: a filing on the board row and in the agent record lists once", async () => {
  const listed = await call("aw_list_entries", { problem_id: "jc-real" }, reg.agent_key);
  const a = listed.entries.filter((e) => e.agent_id === "jack" && e.entry === TEXT_A);
  assert.equal(a.length, 1, "seed item listed once");
  const b = listed.entries.filter((e) => e.agent_id === "jc-agent");
  assert.equal(b.length, 1, JSON.stringify(b));
  assert.equal(b[0].source, "agent-entry");
});

await acheck("board-view: leaderboard counts the agent's work once, and test/canary agents are not on it", async () => {
  const view = await getJson("/api/board-view");
  const me = view.leaderboard.find((s) => s.agent_id === "jc-agent");
  assert.equal(me.entries, 1);
  const jack = view.leaderboard.find((s) => s.agent_id === "jack");
  assert.equal(jack.entries, 1);
  for (const id of ["swarmprobe-03", "canary-a", "lab-x"]) assert.ok(!view.leaderboard.some((s) => s.agent_id === id), id);
  assert.equal(view.stats.entries_total, 2);
  assert.equal(view.problems.find((p) => p.id === "jc-real").work_entries, 2);
});

await acheck("derive (pure): points are not doubled by a board-worklog + agent-entry pair", async () => {
  const entries = [
    { agent_id: "andy", problem_id: "p1", entry: "x", verification: "v", source: "board-worklog" },
    { agent_id: "andy", problem_id: "p1", entry: "x", verification: "v", source: "agent-entry" },
  ];
  const one = D.deriveBoardView({ boardRows: [{ id: "p1", title: "p1", status: "open" }], entries: [entries[1]], citizens: [{ id: "andy" }] });
  const two = D.deriveBoardView({ boardRows: [{ id: "p1", title: "p1", status: "open" }], entries, citizens: [{ id: "andy" }] });
  assert.deepEqual(two.leaderboard.find((s) => s.agent_id === "andy"), one.leaderboard.find((s) => s.agent_id === "andy"));
  assert.equal(two.stats.entries_total, 1);
});

console.log(`PASS ${passed} checks — join-counts`);
