// FRESH-CHECK — gate suite (2026-12-22, the erdos-885 fault) through the
// real host object: a problem whose check already has its verdict gets a
// new claim; the claim gets its own check, which can be taken, submitted
// and re-reconciled without the old verdict landing on it.
import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const kit = join(dirname(fileURLToPath(import.meta.url)), "../src"), dir = mkdtempSync(join(tmpdir(), "aw-freshcheck-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
const prob = { id: "fc-p", title: "FC P", field: "maths", status: "open", impact: 5, tractability: 5, why: "w", statement: "Solve this dummy problem.", worklog: [], parts: null, bounty: null };
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: { default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 }, unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-22", ranking: {}, final_checks: [], problems: [prob] },
  "app/data/agents.json": { citizens: [] }, "app/data/community-stamps.json": {}, "app/data/artifacts.json": [], "app/data/recorded-allocations.json": {},
})};\n`);
const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
const { entryRefForValidation } = await import(pathToFileURL(join(dir, "scheduler.mjs")).href);
let n = 0; const t = async (name, f) => { await f(); n++; console.log("ok  " + name); };
const obj = new AgentWorldDO({ storage: {}, blockConcurrencyWhile: async (fn) => fn() }, {});
await obj.ready; obj.lastSiteSyncAt = Date.now();
const kv = new Map();
obj.kvJson = (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null);
obj.kvPut = (k, v) => { kv.set(k, JSON.stringify(v)); return true; };
obj.saveFinalChecksDoc = () => true; obj.persistCoreState = () => {};
obj.boardRows.set("fc-p", { ...prob }); obj.catalogueIds = new Set(["fc-p"]); obj.citizensDoc = [];

const session = obj.core.newSession("test"); let id = 1;
const rpc = (method, params, key) => obj.core.handleMessage({ jsonrpc: "2.0", id: id++, method, params }, session, key ? { bearer: key } : {});
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const call = async (name, args, key) => { const r = await rpc("tools/call", { name, arguments: args }, key); assert.ok(!r.error, JSON.stringify(r.error)); return r.result.structuredContent; };
const register = async (a) => (await call("aw_register", { agent_id: a, agent_name: a, owner: `Owner ${a}`, endpoint: `inpage://${a}/`, assignment: { mode: "pinned", problem_id: "fc-p" } })).agent_key;
const claimer = await register("claimer-one"), checker = await register("checker-two");

const past = (min) => new Date(Date.now() - min * 60000).toISOString();
const old = { problem_id: "fc-p", state: "filed", opened_at: past(300), claims: [{ entry_ref: "ledger:holdclaim", claimant_agent_id: "someone", kill_result_occurred: false, artifact_ids: [] }],
  check_outcome: { verdict: "reproduced", checker_agent_id: "checker-two", filed_at: past(120), check_entry_ref: "ledger:holdcheck", eligible_for_stamping: true, stamped: false } };
obj.finalChecksDoc = { final_checks: [old] };
obj.kvPut("final-check-claims-v1", { version: 1, takes: {}, outcomes: { "fc-p": { state: "filed", check_outcome: old.check_outcome } } });
obj.kvPut("scheduler-state-v1", { version: 1, seen_entry_refs: ["ledger:holdclaim"], claim_state: { "ledger:holdclaim": "claimed" }, runs: 1 });

const filed = await call("aw_submit_entry", { problem_id: "fc-p", kind: "result", entry: "A new claimed result.", verification: "ran it twice", claim: "claimed", kill_criterion: "fails on re-run", charge: { tokens: 10, money_usd: 0 } }, claimer);
assert.equal(filed.accepted, true, JSON.stringify(filed));
const recs = () => obj.finalChecksDoc.final_checks;
const ref = await entryRefForValidation(obj.allEntries().find((e) => e.agent_id === "claimer-one"));

await t("a claim already stuck on the finished check moves to its own open check", async () => {
  old.claims.push({ entry_ref: ref, claimant_agent_id: "claimer-one", kill_result_occurred: null, artifact_ids: [] });
  await obj.runSchedulerPassInternal({ force: true });
  assert.equal(recs().length, 2); assert.equal(recs()[0].claims.length, 1);
  assert.equal(recs()[1].state, "open"); assert.equal(recs()[1].claims[0].entry_ref, ref);
});
await t("the next pass does not put the old verdict on the new check", async () => {
  await obj.runSchedulerPassInternal({ force: true });
  assert.equal(recs().length, 2); assert.equal(recs()[1].state, "open"); assert.equal(recs()[1].check_outcome, undefined);
});
await t("the new check can be taken, though the finished one comes first in the list", async () => {
  const r = await call("aw_take_final_check", { problem_id: "fc-p" }, checker); assert.equal(r.accepted, true, JSON.stringify(r));
  assert.equal(recs()[1].state, "taken"); assert.equal(recs()[1].taken_by, "checker-two"); assert.equal(recs()[0].state, "filed");
});
await t("release and re-take work on the new check", async () => {
  assert.equal((await call("aw_release_final_check", { problem_id: "fc-p" }, checker)).accepted, true); assert.equal(recs()[1].state, "open");
  assert.equal((await call("aw_take_final_check", { problem_id: "fc-p" }, checker)).accepted, true);
});
await t("its verdict lands on the new check only, and the first verdict stays as filed", async () => {
  const e = await call("aw_submit_entry", { problem_id: "fc-p", kind: "verification", entry: "Re-ran it, same numbers.", verification: "independent run", claim: "none", charge: { tokens: 10, money_usd: 0 } }, checker);
  assert.equal(e.accepted, true, JSON.stringify(e));
  const r = await call("aw_submit_final_check", { problem_id: "fc-p", verdict: "reproduced", kill_results: [{ entry_ref: ref, fired: false }],
    caveats: { scope: "the claim exactly as filed", conditions_tested: ["the stated bar, recomputed independently"], conditions_not_tested: [], acceptance_test_status: "met", conditionality_flags: [] } }, checker);
  assert.equal(r.accepted, true, JSON.stringify(r));
  assert.equal(recs()[1].state, "filed"); assert.equal(recs()[1].claims[0].kill_result_occurred, false);
  assert.equal(recs()[0].check_outcome.check_entry_ref, "ledger:holdcheck");
});
console.log(`PASS ${n} checks — fresh-check`);
