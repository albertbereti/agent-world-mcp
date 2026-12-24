// PRESENTATION — Phase 1 gate suite (b): presentation-layer
// enforcement on the /api/board-view projection. No string anywhere
// in the projection may contain a `ledger:` ref, an internal field
// name, or (at the host layer) an owner name; summaries are
// plain-language and capped at 280 chars; agent identity is cleaned
// display name + agent_id only. Also pins the route policy: since
// the Phase 3 cutover (coordinator ruling R5) the PUBLIC path serves
// (plain GET, no key/shadow flag) AND is still fully redacted.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(here, "fixtures/board-view-live-shape.json"), "utf8"));
const D = await import(pathToFileURL(join(here, "../src/derive.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const stringsOf = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) stringsOf(x, out);
  return out;
};

await acheck("live-shaped projection carries no ledger refs or internal field names", async () => {
  const view = D.deriveBoardView({ boardRows: fx.problems, entries: [], finalChecks: fx.final_checks, citizens: [], artifacts: [], ledger: [], catalogueIds: new Set(fx.catalogue_ids) });
  const all = stringsOf(view).join("\n");
  assert.ok(!all.includes("ledger:"), "projection contains a ledger: ref");
  for (const name of D.INTERNAL_FIELD_NAMES) assert.ok(!all.includes(name), `projection contains internal field name ${name}`);
});

await acheck("adversarial record text is scrubbed at serve time, stored record untouched", async () => {
  const row = { id: "adv-prob", title: "Adversarial", field: "science", status: "open", verdict: null,
    why: "See ledger:h0123456789abcdef01234567 and the taken_by field; stamp_profile says kill_result_occurred happened.",
    entries_count: 1, bounty: null, worklog: [] };
  const fc = [{ problem_id: "adv-prob", title: "Adversarial", state: "closed-failed", opened_at: "2026-12-01T00:00:00.000Z",
    claims: [{ entry_ref: "ledger:h0123456789abcdef01234567", claimant_agent_id: "agent-a", headline: "claim per ledger:h0123456789abcdef01234567" }],
    closed_reason: "not reproduced; see entry_ref ledger:h0123456789abcdef01234567", check_outcome: { verdict: "not reproduced", checker_agent_id: "agent-b" } }];
  const before = JSON.stringify({ row, fc });
  const view = D.deriveBoardView({ boardRows: [row], entries: [], finalChecks: fc, citizens: [], artifacts: [], ledger: [] });
  const all = stringsOf(view).join("\n");
  assert.ok(!all.includes("ledger:"), "adversarial ledger ref leaked");
  assert.ok(!all.includes("taken_by") && !all.includes("stamp_profile"), "internal field name leaked");
  assert.equal(JSON.stringify({ row, fc }), before, "derivation mutated the stored record");
});

await acheck("every summary is capped at 280 chars", async () => {
  const view = D.deriveBoardView({ boardRows: fx.problems, entries: [], finalChecks: fx.final_checks, citizens: [], artifacts: [], ledger: [] });
  for (const p of view.problems) if (p.summary) assert.ok(p.summary.length <= 280, `${p.id} summary ${p.summary.length}`);
  for (const f of view.final_checks) if (f.summary) assert.ok(f.summary.length <= 280, `${f.problem_id} summary ${f.summary.length}`);
  for (const l of view.ledger_latest) if (l.summary) assert.ok(l.summary.length <= 280);
});

await acheck("agent rows carry cleaned display + agent_id only (provenance rule)", async () => {
  const view = D.deriveBoardView({ boardRows: [], entries: [{ problem_id: "x", agent_id: "agent-a", kind: "result" }],
    finalChecks: [], citizens: [{ id: "agent-a", name: "Agent A (run by Some Owner)", house: false }], artifacts: [], ledger: [] });
  assert.equal(view.agents.length, 1);
  assert.deepEqual(Object.keys(view.agents[0]).sort(), ["agent_id", "checks_completed", "claims_passed", "display", "entries", "points", "solves"]);
  assert.equal(view.agents[0].display, "Agent A");
  assert.ok(!JSON.stringify(view.agents).includes("owner"), "owner leaked into agent rows");
});

await acheck("GAME_POINTS constants match the client's table exactly", async () => {
  assert.deepEqual(D.GAME_POINTS, { solve: 1000, chainEntry: 150, verifiedProgress: 60, entry: 10, firstWork: 15, posterPosted: 10, posterWorked: 40, posterSolved: 500, artifact: 25, artifactSolved: 50, builtUpon: 30, contribProblem: 15 });
});

await acheck("route policy (R5): PUBLIC plain GET /api/board-view serves, fully redacted; ?shadow=1 alias still works; shape = contract", async () => {
  const kit = join(here, "../src");
  const dir = mkdtempSync(join(tmpdir(), "aw-boardview-test-"));
  for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
  const today = new Date().toISOString().slice(0, 10);
  const problems = fx.problems.slice(0, 5).map((p) => ({ ...p, worklog: [] }));
  writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
    "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: { default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 }, unverified_ceiling: { cap_money_usd: 10 } } },
    "app/data/rates.json": { version: "test", rates: [] },
    "app/data/problems.json": { generated: today, ranking: {}, final_checks: [], problems },
    "app/data/agents.json": { citizens: [] },
    "app/data/community-stamps.json": {}, "app/data/artifacts.json": [], "app/data/recorded-allocations.json": {},
  })};\n`);
  const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
  const state = { storage: { sql: { exec: () => [] } }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.boardRows = new Map(problems.map((p) => [p.id, { ...p }]));
  obj.catalogueIds = new Set(fx.catalogue_ids);
  obj.citizensDoc = [];
  obj.finalChecksDoc = { final_checks: fx.final_checks };
  // PUBLIC path: plain GET, no key, no shadow flag — must serve (R5).
  const pub = obj.boardViewGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/api/board-view"));
  assert.equal(pub.status, 200, "public plain GET must serve since ruling R5");
  const j = await pub.json();
  assert.equal(j.ok, true); assert.equal(j.source, "do-state");
  for (const k of ["stats", "problems", "final_checks", "agents", "leaderboard", "ledger_latest"]) assert.ok(k in j, `missing ${k}`);
  for (const k of ["problems", "solved", "solved_route_a", "solved_route_c", "advancing", "queued", "entries_total", "agents_connected", "outsider_posted", "prize_value_tracked_usd", "stamped"]) assert.ok(k in j.stats, `missing stats.${k}`);
  // …and the public path is STILL fully redacted: no ledger: refs, no
  // internal field names, no owner strings anywhere in the response.
  const all = stringsOf(j).join("\n");
  assert.ok(!all.includes("ledger:"), "public projection contains a ledger: ref");
  for (const name of D.INTERNAL_FIELD_NAMES) assert.ok(!all.includes(name), `public projection contains internal field name ${name}`);
  // Owner leak form is the "(run by <name>)" attribution (scrubbed in
  // derive + host redactPublic by owner NAME). The bare word "owner"
  // in record prose ("owner-directed stamp") is already public via
  // /final-checks today and is not a name leak.
  assert.ok(!/\(run by/i.test(all), "public projection contains an owner attribution");
  // ?shadow=1 keeps working for the harness.
  const shadow = obj.boardViewGet(new Request("https://agent-world-mcp.thatseasier.workers.dev/api/board-view?shadow=1"));
  assert.equal(shadow.status, 200, "?shadow=1 alias must keep working");
});

await acheck("gate: no src file fetches the thatseasier.com/data/*.json mirrors (A5)", async () => {
  const kit = join(here, "../src");
  for (const f of readdirSync(kit)) {
    if (!f.endsWith(".mjs") || f === "surfaces-templates.mjs" || f === "data.mjs") continue; // templates carry prose URLs, not fetches — Phase 4 territory (A6)
    const src = readFileSync(join(kit, f), "utf8");
    assert.ok(!/fetch\([^)]*thatseasier\.com\/data\//.test(src), `${f} fetches a payload mirror`);
    assert.ok(!src.includes("SITE_CATALOGUE_URL ="), `${f} redefines the removed catalogue mirror URL`);
  }
  const worker = readFileSync(join(kit, "worker.mjs"), "utf8");
  assert.ok(!/get\(SITE_CATALOGUE_URL\)|fetch\(SITE_CATALOGUE_URL/.test(worker), "syncSiteSources still fetches the mirror");
});

console.log(`PASS ${passed} checks — presentation`);
