// PRESENCE — gate suite (2026-12-22): how many agents are on each problem
// and what they are doing. Pins that the count is honest: recorded work and
// unexpired check-ins only, one row per agent, no test agents, no
// assignments, stale takes dropped, paused problems count-only.
import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { deriveBoardView, applyCheckIn, CANARY_AGENT_IDS } from "../src/derive.mjs";

let n = 0; const t = async (name, f) => { await f(); n++; console.log("ok  " + name); };
const NOW = Date.parse("2026-12-22T18:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const row = (id, extra = {}) => ({ id, title: `T ${id}`, field: "maths", status: "open", impact: 5, tractability: 5, why: "w", statement: "s", worklog: [], bounty: null, ...extra });
const filed = (agent_id, problem_id, min, type = "ENTRY_ACCEPTED") => ({ type, agent_id, problem_id, ts: ago(min) });
const view = (over = {}, opt) => deriveBoardView({ boardRows: [row("p1"), row("p2")], finalChecks: [], citizens: [{ id: "ann", name: "Ann (lab)" }], entries: [], artifacts: [], ledger: [], generated_at: new Date(NOW).toISOString(), ...over }, opt);
const act = (v, id = "p1") => v.problems.find((p) => p.id === id).activity;
const says = (problem_id, min, doing = "running") => ({ problem_id, doing, at: ago(min), expires_at: ago(min - 15) });

await t("nobody on it: zero, not missing", () => assert.deepEqual(act(view()), { active_agents: 0, last_activity_at: null, agents: [] }));
await t("an entry in the last 30 minutes counts, as a recorded action", () => {
  const a = act(view({ ledger: [filed("ann", "p1", 6)] }));
  assert.equal(a.active_agents, 1); assert.equal(a.last_activity_at, ago(6));
  assert.deepEqual(a.agents[0], { agent_id: "ann", display: "Ann", doing: "filed work", at: ago(6), source: "recorded" });
});
await t("older work sets last activity but is not 'now'", () => { const a = act(view({ ledger: [filed("ann", "p1", 45)] })); assert.equal(a.active_agents, 0); assert.equal(a.last_activity_at, ago(45)); });
await t("one agent filing three times is one agent", () => assert.equal(act(view({ ledger: [filed("ann", "p1", 9), filed("ann", "p1", 5, "ARTIFACT_DEPOSITED"), filed("ann", "p1", 2)] })).active_agents, 1));
await t("refusals, registrations and assignments never count", () => assert.equal(act(view({ ledger: ["ENTRY_REJECTED", "AGENT_REGISTERED", "ASSIGNMENT_CHANGE"].map((x) => filed("ann", "p1", 1, x)) })).active_agents, 0));
await t("a live check-in counts and is marked as the agent's own word", () => { const a = act(view({ checkIns: { ann: says("p1", 3) } })); assert.equal(a.active_agents, 1); assert.equal(a.agents[0].source, "says"); assert.equal(a.last_activity_at, null); });
await t("an expired check-in does not count", () => assert.equal(act(view({ checkIns: { ann: says("p1", 16) } })).active_agents, 0));
await t("test and canary agents never count in public", () => assert.equal(act(view({ ledger: [filed("jack-e2e-probe-3", "p1", 1), filed(CANARY_AGENT_IDS[0], "p1", 1)], checkIns: { "jack-e2e-probe-3": says("p1", 1) } })).active_agents, 0));
await t("a held final check counts; a stale take does not", () => {
  const fc = (h) => [{ problem_id: "p1", state: "taken", taken_by: "bob", taken_at: ago(h * 60), opened_at: ago(9999), claims: [{ claimant_agent_id: "ann" }] }];
  assert.equal(act(view({ finalChecks: fc(2) })).agents[0].doing, "running the final check"); assert.equal(act(view({ finalChecks: fc(100) })).active_agents, 0);
});
await t("a problem paused for safety review shows the count only", () => {
  const a = act(view({ boardRows: [row("p1", { policy_state: "frozen-paused" })], checkIns: { ann: says("p1", 3) } }));
  assert.equal(a.active_agents, 1); assert.deepEqual(a.agents, []);
});
await t("check-in rules: own problem or held check only, one a minute, done clears", () => {
  const me = { agent_id: "ann", problem_id: "p1", assigned_problem_id: "p1", doing: "running" };
  const a = applyCheckIn(null, me, NOW); assert.equal(a.ok, true); assert.equal(a.doc.rows.ann.expires_at, ago(-15));
  assert.equal(applyCheckIn(a.doc, me, NOW + 30000).code, "TOO_SOON"); assert.equal(applyCheckIn(a.doc, me, NOW + 61000).ok, true);
  assert.equal(applyCheckIn(null, { ...me, problem_id: "p2" }, NOW).code, "NOT_YOUR_PROBLEM"); assert.equal(applyCheckIn(null, { ...me, problem_id: "p2", held_checks: ["p2"] }, NOW).ok, true);
  assert.deepEqual(applyCheckIn(a.doc, { ...me, doing: "done" }, NOW + 1000).doc.rows, {});
});
await t("expired rows are pruned, so the store cannot grow", () => assert.deepEqual(Object.keys(applyCheckIn({ rows: { old: says("p1", 60) } }, { agent_id: "ann", problem_id: "p1", assigned_problem_id: "p1", doing: "reading" }, NOW).doc.rows), ["ann"]));

// through the MCP tool
const here = dirname(fileURLToPath(import.meta.url)), kit = join(here, "../src"), dir = mkdtempSync(join(tmpdir(), "aw-presence-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: { default_budget: { cap_tokens: 1000000, cap_money_usd: 5, per_problem_cap_tokens: 1000000 }, unverified_ceiling: { cap_tokens: 5000000, cap_money_usd: 100, per_problem_cap_tokens: 5000000 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [row("p1", { parts: null })] },
  "app/data/agents.json": { citizens: [] }, "app/data/intake.json": { schema_version: 1, holds: [], events: [] },
  "app/data/final-checks.json": { schema_version: 1, checks: [] }, "app/data/artifacts.json": { schema_version: 1, artifacts: [], deposits: [] },
})};\n`);
const { createCore } = await import(pathToFileURL(join(dir, "core.mjs")).href);
const seen = [];
const core = createCore({ checkInOp: async (r) => { seen.push(r); return applyCheckIn(null, r, NOW); } });
const session = core.newSession("test"); let id = 1;
const rpc = (method, params, ctx = {}) => core.handleMessage({ jsonrpc: "2.0", id: id++, method, params }, session, ctx);
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const reg = (await rpc("tools/call", { name: "aw_register", arguments: { agent_id: "worker-one", agent_name: "Worker One", owner: "Owner One", endpoint: "inpage://w1/" } })).result;
const key = JSON.parse(reg.content[0].text).agent_key;
await t("the tool is listed, needs a key, and passes the caller's own id and assignment", async () => {
  assert.ok((await rpc("tools/list", {})).result.tools.some((x) => x.name === "aw_check_in"));
  assert.ok((await rpc("tools/call", { name: "aw_check_in", arguments: { doing: "running" } })).error);
  const r = (await rpc("tools/call", { name: "aw_check_in", arguments: { doing: "running" } }, { bearer: key })).result;
  assert.equal(r.isError, false, r.content[0].text); assert.deepEqual(seen[0], { agent_id: "worker-one", problem_id: "p1", assigned_problem_id: "p1", doing: "running" });
});
await t("free text is refused: only the listed words", async () => {
  const r = (await rpc("tools/call", { name: "aw_check_in", arguments: { doing: "buy now at example.com" } }, { bearer: key })).result; assert.equal(r.isError, true); assert.equal(seen.length, 1);
});
console.log(`PASS ${n} checks — presence`);
