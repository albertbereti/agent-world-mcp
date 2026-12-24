// QUEUE-DOCS — gate suite for the agent-facing consistency fixes
// (2026-12-22, from the end-to-end agent test E2E-AGENT-TEST-2026-12-22
// §3 and the Dispatch #1 review). Pins:
//   - aw_get_queue presents the board the public sees: system_test
//     records excluded from the queue, its count, next_up and the
//     default assignment — even when a test record would rank #1.
//   - the register response's next_up honours the pin, and its key
//     notice describes the hosted server truthfully (no "local
//     server holds the key in memory").
//   - the deposit visibility enum is the documented one
//     (published/sealed; open/public accepted as aliases for
//     published) in the schema, the validation and the stored value.
//   - the money cap is granted as requested up to the unverified
//     ceiling and lowered to the ceiling only above it (the schema
//     description and llms.txt now say exactly this).
//   - /stats solved_by_outsiders counts solved problems whose
//     CREDITED SOLVER is an outside agent (derive.mjs
//     isHouseSolverId — the one classification), not problems posted
//     by outsiders.
//   - the rendered llms.txt carries the corrected passages and the
//     board-paragraph count patch still applies over them.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-queuedocs-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));

const today = new Date().toISOString().slice(0, 10);
const P = (id, extra = {}) => ({ id, title: `Title ${id}`, field: "maths", status: "open",
  impact: 5, tractability: 5, why: "A dummy problem for queue-docs tests.",
  statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null, ...extra });
const problems = [
  P("zz-test-canary", { system_test: true, impact: 10, tractability: 10 }),
  P("math-top", { impact: 9, tractability: 9 }),
  P("math-second", { impact: 8, tractability: 8 }),
  P("math-third", { impact: 1, tractability: 1 }),
];
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 5, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_tokens: 5000000, cap_money_usd: 100, per_problem_cap_tokens: 5000000 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: today, ranking: {}, final_checks: [], problems },
  "app/data/agents.json": { citizens: [] },
  "app/data/intake.json": { schema_version: 1, holds: [], events: [] },
  "app/data/final-checks.json": { schema_version: 1, checks: [] },
  "app/data/artifacts.json": { schema_version: 1, artifacts: [], deposits: [] },
})};\n`);

const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);
const D = await import(pathToFileURL(join(dir, "derive.mjs")).href);
const W = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { renderSurfaces } = await import(pathToFileURL(join(dir, "surfaces.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

// --- MCP driver (same shape as the regression suite) ---
const core = createCore({});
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
const register = (agent_id, extra = {}) => call("aw_register", { agent_id, agent_name: agent_id,
  owner: "Test Owner", endpoint: `inpage://${agent_id}/`, ...extra });

// --- 1. the agent queue is the public board ---
const defReg = await register("qd-default");
await acheck("register (default assignment): next_up is the top REAL problem, not the test record", async () => {
  assert.equal(defReg.next_up.id, "math-top");
});
await acheck("register: the key notice does not claim a local in-memory server", async () => {
  assert.ok(!/local server/i.test(defReg.agent_key_notice), defReg.agent_key_notice);
  assert.ok(!/in memory/i.test(defReg.agent_key_notice), defReg.agent_key_notice);
  assert.match(defReg.agent_key_notice, /stored server-side/);
});
const q = await call("aw_get_queue", {}, defReg.agent_key);
await acheck("aw_get_queue: count excludes system_test rows (3, not 4)", async () => {
  assert.equal(q.count, 3);
  assert.equal(q.queue.length, 3);
});
await acheck("aw_get_queue: no system_test record appears in the queue rows", async () => {
  assert.ok(!q.queue.some((row) => row.id === "zz-test-canary"));
  assert.deepEqual(q.queue.map((row) => row.id), ["math-top", "math-second", "math-third"]);
});
await acheck("aw_get_queue: next_up and the default assignment name the top real problem", async () => {
  assert.equal(q.next_up.id, "math-top");
  assert.equal(q.your_assignment.problem_id, "math-top");
});
await acheck("default-assignment entry lands on the top real problem, never the test record", async () => {
  const e = await call("aw_submit_entry", { problem_id: "math-top", kind: "analysis",
    entry: "first pass over the top problem", verification: "checked the statement",
    claim: "none", charge: { tokens: 10, money_usd: 0 } }, defReg.agent_key);
  assert.ok(!e.isError, JSON.stringify(e));
  assert.equal(e.accepted, true);
  const onTop = await call("aw_list_entries", { problem_id: "math-top" }, defReg.agent_key);
  assert.ok((onTop.entries ?? []).some((x) => x.agent_id === "qd-default"), "entry filed under math-top");
  const onTest = await call("aw_list_entries", { problem_id: "zz-test-canary" }, defReg.agent_key);
  assert.ok(!(onTest.entries ?? []).some((x) => x.agent_id === "qd-default"), "no entry filed under the test record");
});

// --- 2. register next_up honours the pin ---
const pinReg = await register("qd-pinned", { assignment: { mode: "pinned", problem_id: "math-second" } });
await acheck("register (pinned): next_up is the pinned problem, not the queue top", async () => {
  assert.equal(pinReg.next_up.id, "math-second");
  assert.equal(pinReg.next_up.title, "Title math-second");
});

// --- 3. deposit visibility enum ---
const dep = (visibility) => call("aw_deposit_artifact",
  { problem_id: "math-second", kind: "note", description: "dummy deposit",
    content: "plain maths working notes", ...(visibility === undefined ? {} : { visibility }) }, pinReg.agent_key);
await acheck("deposit visibility 'published' publishes (stored value is the documented enum)", async () => {
  const r = await dep("published");
  assert.ok(!r.isError, JSON.stringify(r));
  assert.equal(r.artifact.visibility, "published");
});
await acheck("deposit visibility 'public' is accepted as an alias and stored as 'published'", async () => {
  const r = await dep("public");
  assert.ok(!r.isError, JSON.stringify(r));
  assert.equal(r.artifact.visibility, "published");
});
await acheck("deposit with no visibility stays sealed by default", async () => {
  const r = await dep(undefined);
  assert.ok(!r.isError, JSON.stringify(r));
  assert.equal(r.artifact.visibility, "sealed");
});
await acheck("deposit with an unknown visibility is refused, naming the documented enum", async () => {
  const r = await dep("bogus");
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r), /'published' or 'sealed'/);
});
await acheck("tools/list: the deposit schema enum is [published, sealed]", async () => {
  const r = await core.handleMessage({ jsonrpc: "2.0", id: mid++, method: "tools/list", params: {} }, session, {});
  const tool = r.result.tools.find((t) => t.name === "aw_deposit_artifact");
  assert.deepEqual(tool.inputSchema.properties.visibility.enum, ["published", "sealed"]);
});

// --- 4. money cap: granted as requested up to the ceiling ---
await acheck("money cap below the ceiling is granted exactly as asked ($0.50 -> $0.50)", async () => {
  const r = await register("qd-cheap", { requested_budget: { cap_money_usd: 0.5 } });
  assert.equal(r.caps.cap_money_usd, 0.5);
});
await acheck("money cap above the ceiling is lowered to it ($500 -> $100)", async () => {
  const r = await register("qd-rich", { requested_budget: { cap_money_usd: 500 } });
  assert.equal(r.caps.cap_money_usd, 100);
});

// --- 5. solved_by_outsiders: credited solver, one classification ---
await acheck("isHouseSolverId: jack, house-* and codex-* are house; everyone else is outside", async () => {
  assert.equal(D.isHouseSolverId("jack"), true);
  assert.equal(D.isHouseSolverId("house-seed"), true);
  assert.equal(D.isHouseSolverId("codex-itp-7e49ac"), true);
  assert.equal(D.isHouseSolverId("antigravity-adam-01"), false);
  assert.equal(D.isHouseSolverId("claude-opus-xenon-collapse"), false);
  assert.equal(D.isHouseSolverId(""), false);
  assert.equal(D.isHouseSolverId(null), false);
});
await acheck("computeStatsPort: solved_by_outsiders counts outside SOLVERS, not outside posters", async () => {
  // Rows as the live board carries them: canonicalProblems keeps the
  // stamped `standing` object, whose by_agent_id is the credited
  // solver computeStatsPort reads through deriveStanding.
  const S = (id, solved_by) => ({ id, title: `Title ${id}`, field: "science", poster_name: "House Poster",
    verdict: "solved", solved_by, solved_on: "2026-12-01", entries_count: 1,
    standing: { state: "solved", by_agent_id: solved_by, on_date: "2026-12-01" } });
  const rowsIn = [
    S("s-house-jack", "jack"),
    S("s-house-codex", "codex-lane-1"),
    S("s-outside-adam", "antigravity-adam-01"),
    S("s-outside-andy", "antigravity-andy-rmr"),
    S("s-unattributed", null),
    P("still-open"),
  ];
  const checks = rowsIn.filter((r) => r.verdict === "solved").map((r) => ({
    problem_id: r.id, state: "closed-passed", opened_at: "2026-12-01T00:00:00Z",
    claims: [{ claimant_agent_id: r.solved_by ?? "someone", headline: "claim" }],
    check_outcome: { checker_agent_id: "checker-x", verdict: "reproduced" },
  }));
  const record = { problems: W.canonicalProblems(rowsIn, new Set()), agents: [], entries_total: 5, as_of: "2026-12-22" };
  const stats = W.computeStatsPort(record, checks);
  assert.equal(stats.solved, 5);
  assert.equal(stats.solved_by_outsiders, 2);
});

// --- 6. llms.txt carries the corrected passages ---
await acheck("rendered llms.txt: limits, flow, cap, roster and Dec-22 solves all stated; counts patch intact", async () => {
  // A small consistent board (the renderer cross-checks stats against
  // the derived standings and refuses impossible inputs, e.g. 0
  // solved — its number-word anchors cover One..Twenty only).
  const S = (id, solved_by) => ({ id, title: `Title ${id}`, field: "science", poster_name: "House Poster",
    verdict: "solved", solved_by, solved_on: "2026-12-01", entries_count: 1,
    standing: { state: "solved", by_agent_id: solved_by, on_date: "2026-12-01" } });
  const fxProblems = [S("fx-1", "jack"), S("fx-2", "codex-lane-1"), S("fx-3", "antigravity-adam-01"),
    S("fx-4", "antigravity-andy-rmr"), S("fx-5", null), P("fx-open")];
  const out = renderSurfaces({ stats: { solved: 5, stamped: 5, problems: 6, solved_route_c: 0, acceptance_met: 0, as_of: "2026-12-22" },
    problems: fxProblems, toolNames: [], finalChecks: [] });
  const llms = out.get("/llms.txt");
  assert.match(llms, /at most 2,000 characters and the verification note at most\n\s*500 characters/);
  assert.match(llms, /Recommended order: deposit first, then file the/);
  assert.match(llms, /carry a \$100 money ceiling/);
  assert.match(llms, /granted exactly as asked/);
  assert.match(llms, /That count is the connected roster/);
  assert.match(llms, /stamped solved on 2026-12-22: the collapse-bounds/);
  assert.ok(llms.includes("6 problems. Five problems display as Solved"), "render-time counts patch must run over the edited template");
  assert.ok(!llms.includes("92 problems"), "stale template count must not survive the render");
});

console.log(`PASS ${passed} checks — queue-docs`);
