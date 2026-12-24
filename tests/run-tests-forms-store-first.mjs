// FORMS-STORE-FIRST — suite for the 2026-12-22 lead-loss fix.
//
// The defect: POST /forms/submit answered 503 mail_not_configured BEFORE
// storing anything, so with no RESEND_API_KEY (the live state on Dec 22)
// the "store-first" pipe stored nothing. And the site chat had no lead type
// at all. This suite drives the real Durable Object handler with stub
// storage and pins:
//   1 no mail key: a lead is STORED and answered 200 {stored:true, mailed:false}
//   2 the stored record carries the submitted fields and the owed business send
//   3 the chat is a lead type: stored, business-only, no visitor mail, no follow-ups
//   4 the honeypot still stores nothing
//   5 wrong origin still refused, nothing stored
//   6 the tick with no mail key leaves owed sends untouched (no attempts burned)
//   7 with a mail key and a failing sender the lead is still stored and the
//     answer still says stored:true (mailed:false) — never a bare failure

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-forms-store-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
const today = new Date().toISOString().slice(0, 10);
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: today, ranking: {}, final_checks: [], problems: [{ id: "p1", title: "P1", field: "science", status: "open", impact: 5, tractability: 5, why: "x", statement: "y", worklog: [], parts: null, bounty: null }] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { AgentWorldDO } = await import(pathToFileURL(join(dir, "worker.mjs")).href);
let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

function makeObj(env = {}) {
  const state = { storage: { sql: { exec: () => [] } }, blockConcurrencyWhile: async (fn) => fn() };
  const obj = new AgentWorldDO(state, env);
  const kv = new Map();
  obj.kvJson = (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null);
  obj.kvPut = (k, v) => { kv.set(k, JSON.stringify(v)); };
  return { obj, kv };
}
const formRows = (kv) => [...kv.keys()].filter((k) => k.startsWith("formsub:")).map((k) => JSON.parse(kv.get(k)));

const SUBMIT = "https://agent-world-mcp.thatseasier.workers.dev/forms/submit";
const post = (obj, body, origin = "https://thatseasier.com") => obj.formsSubmit(new Request(SUBMIT, {
  method: "POST", headers: { "content-type": "application/json", origin, "cf-connecting-ip": "203.0.113.9" }, body: JSON.stringify(body),
}));
const Q = { form: "questionnaire", name: "ZZTEST Store", email: "zztest-store@example.com", fields: { fullName: "ZZTEST Store", businessName: "ZZTEST Co", industry: "dentists" } };
const CHAT = { form: "chat", name: "ZZTEST Chat", email: "zztest-chat@example.com", fields: { lead_name: "ZZTEST Chat", transcript: "visitor: hi\nop: hello" } };

await acheck("no mail key: a lead is stored and answered 200 stored:true mailed:false", async () => {
  const { obj, kv } = makeObj({});
  const r = await post(obj, Q);
  assert.equal(r.status, 200, `expected 200, got ${r.status}`);
  const j = await r.json();
  assert.equal(j.ok, true); assert.equal(j.stored, true); assert.equal(j.mailed, false);
  assert.match(j.id, /^frm_[0-9a-f]{18}$/);
  assert.equal(formRows(kv).length, 1);
});

await acheck("the stored record carries the fields and the owed business send", async () => {
  const { obj, kv } = makeObj({});
  await post(obj, Q);
  const [rec] = formRows(kv);
  assert.equal(rec.fields.businessName, "ZZTEST Co");
  assert.equal(rec.email, "zztest-store@example.com");
  assert.ok(rec.pending.includes("business"));
});

await acheck("chat is a lead type: stored, business-only, no visitor mail, no follow-ups", async () => {
  const { obj, kv } = makeObj({});
  const r = await post(obj, CHAT);
  assert.equal(r.status, 200);
  const [rec] = formRows(kv);
  assert.equal(rec.form, "chat");
  assert.deepEqual(rec.pending, ["business"]);
  assert.deepEqual(rec.followups, []);
});

await acheck("the honeypot still stores nothing", async () => {
  const { obj, kv } = makeObj({});
  const r = await post(obj, { ...Q, _hp: "bot" });
  assert.equal(r.status, 200);
  assert.equal(formRows(kv).length, 0);
});

await acheck("a foreign origin is refused and nothing is stored", async () => {
  const { obj, kv } = makeObj({});
  const r = await post(obj, Q, "https://evil.example");
  assert.equal(r.status, 403);
  assert.equal(formRows(kv).length, 0);
});

await acheck("tick with no mail key leaves owed sends untouched", async () => {
  const { obj, kv } = makeObj({});
  await post(obj, Q);
  const before = formRows(kv)[0];
  const r = await obj.formsTick(new Request("https://agent-world-mcp.internal/forms/tick", { method: "POST" }));
  assert.equal(r.status, 200);
  const after = formRows(kv)[0];
  assert.deepEqual(after.attempts, before.attempts);
  assert.deepEqual(after.pending, before.pending);
});

await acheck("mail key + failing sender: still stored, answered stored:true mailed:false", async () => {
  const { obj, kv } = makeObj({ RESEND_API_KEY: "test-not-a-real-key" });
  obj.formsSendMail = async () => ({ ok: false, error: "resend HTTP 500" });
  const r = await post(obj, Q);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.stored, true); assert.equal(j.mailed, false);
  const [rec] = formRows(kv);
  assert.ok(rec.pending.includes("business"), "the failed send stays owed for the tick");
});

console.log(`PASS ${passed} checks — forms-store-first`);
