// STAMP-PROFILE — suite for the board_stamp_profile section of
// POST /board-update (2026-12-24, stamp-profile unblock).
//
// The failure on file: two community verdicts (garden, financial aid)
// sat filed REPRODUCED + eligible_for_stamping while the scheduler
// held both — a community problem with no stamp_profile on record is
// never auto-stamped, and NO write route could author the profile
// (the whole-doc final_checks replace would have destroyed sealed
// predictions from the sanitized GET). This suite pins the new
// field-scoped section:
//   1. house-key (jack) auth, exactly like every boardUpdate section;
//   2. validation mirrors the scheduler's own expectations — the
//      profile is an object, `disease` is a required boolean, and
//      disease:true requires non-empty caveat_text + plain_summary;
//   3. a valid write moves ONLY the row's stamp_profile field and
//      persists it under the board-problem key.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-stamp-profile-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-24", ranking: {}, final_checks: [], problems: [
    { id: "stamp-prob", title: "Title stamp-prob", field: "community", status: "open",
      impact: 5, tractability: 5, why: "A dummy problem for stamp-profile tests.",
      statement: "Solve this dummy problem exactly.", worklog: [], parts: null, bounty: null } ] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

function makeSql() {
  const kv = new Map();
  return { kv, exec: (query, ...params) => {
    const q = String(query);
    if (/INSERT OR REPLACE INTO aw_kv/i.test(q)) {
      if (params.length >= 2) { kv.set(params[0], params[1]); return []; }
      const m = q.match(/VALUES \('([^']+)'/);
      if (m) { kv.set(m[1], params[0]); return []; }
      return [];
    }
    if (/SELECT v FROM aw_kv WHERE k = \?/i.test(q)) {
      const v = kv.get(params[0]); return v === undefined ? [] : [{ v }];
    }
    const lit = q.match(/SELECT v FROM aw_kv WHERE k = '([^']+)'/i);
    if (lit) { const v = kv.get(lit[1]); return v === undefined ? [] : [{ v }]; }
    return [];
  } };
}

async function makeWorld() {
  const sql = makeSql();
  const state = { storage: { sql }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, {});
  obj.core = { agentIdForKey: (k) => (k === "test-jack-key" ? "jack" : null) };
  obj.boardRows.set("stamp-prob", { id: "stamp-prob", title: "Title stamp-prob",
    field: "community", status: "open", why: "A dummy problem for stamp-profile tests." });
  return { obj, sql };
}

const post = (obj, body, key = "test-jack-key") => obj.boardUpdate(new Request("https://test/board-update", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify(body),
}));
const row = (obj) => obj.boardRows.get("stamp-prob");

await acheck("a non-house key is refused before anything is read or written", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: false } } }, "someone-else");
  assert.equal(res.status, 403);
  assert.equal(row(obj).stamp_profile, undefined);
});

await acheck("an unknown problem is refused and named", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "nope", stamp_profile: { disease: false } } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.ok, false);
  assert.equal(body.board_stamp_profile.error, "no_such_problem");
});

await acheck("a bare { disease: false } lands on the row, persists, and touches no other field", async () => {
  const { obj, sql } = await makeWorld();
  const before = { ...row(obj) };
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: false } } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.board_stamp_profile, { ok: true, problem_id: "stamp-prob", disease: false });
  assert.deepEqual(row(obj).stamp_profile, { disease: false });
  const { stamp_profile: _sp, ...rest } = row(obj);
  assert.deepEqual(rest, before, "no other row field moved");
  const persisted = [...sql.kv.entries()].find(([k]) => k.includes("stamp-prob"));
  assert.ok(persisted, "the write reached storage under the board-problem key");
  assert.deepEqual(JSON.parse(persisted[1]).stamp_profile, { disease: false });
});

await acheck("a missing disease flag is refused, naming the field", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: {} } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile");
  assert.match(body.board_stamp_profile.message, /disease/);
  assert.equal(row(obj).stamp_profile, undefined);
});

await acheck("a non-boolean disease flag is refused", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: "yes" } } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile");
  assert.match(body.board_stamp_profile.message, /disease/);
});

await acheck("a non-object profile is refused", async () => {
  const { obj } = await makeWorld();
  for (const bad of ["disease-free", [{ disease: false }], null]) {
    const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: bad } });
    const body = await res.json();
    assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile", JSON.stringify(bad));
  }
  assert.equal(row(obj).stamp_profile, undefined);
});

await acheck("an unknown field on the profile is refused, naming it", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: false, bogus: 1 } } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile");
  assert.match(body.board_stamp_profile.message, /bogus/);
});

await acheck("disease:true without caveat_text is refused — the scheduler would hold the stamp anyway", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: true, plain_summary: "In plain words." } } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile");
  assert.match(body.board_stamp_profile.message, /caveat_text/);
  assert.equal(row(obj).stamp_profile, undefined);
});

await acheck("disease:true without plain_summary is refused, naming it", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: { disease: true, caveat_text: "Solved with this caveat." } } });
  const body = await res.json();
  assert.equal(body.board_stamp_profile.error, "invalid_stamp_profile");
  assert.match(body.board_stamp_profile.message, /plain_summary/);
});

await acheck("a full disease profile lands exactly as authored", async () => {
  const { obj } = await makeWorld();
  const profile = { disease: true, caveat_text: "Solved with this caveat.", plain_summary: "In plain words." };
  const res = await post(obj, { board_stamp_profile: { problem_id: "stamp-prob", stamp_profile: profile } });
  assert.equal(res.status, 200);
  assert.deepEqual(row(obj).stamp_profile, profile);
});

await acheck("an empty update body is refused, and the refusal lists the new section", async () => {
  const { obj } = await makeWorld();
  const res = await post(obj, {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, "invalid_update");
  assert.match(body.message, /board_stamp_profile/);
});

console.log(`\nPASS ${passed} checks`);
