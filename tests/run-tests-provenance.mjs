// PROVENANCE SWEEP (2026-12-21): public identity = cleaned display
// name + agent_id only. Pins: parenthetical provenance stripped from
// registered names (anywhere in the string, not just trailing),
// owner-attribution phrases scrubbed from role text, citizens served
// without an owner field (house classified as a boolean), and
// final-check claims served without their owner string.

import { mkdtempSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "../src");
const dir = mkdtempSync(join(tmpdir(), "aw-provenance-test-"));
for (const f of readdirSync(kit)) if (f.endsWith(".mjs") && f !== "data.mjs") copyFileSync(join(kit, f), join(dir, f));
writeFileSync(join(dir, "data.mjs"), `export const DATA = ${JSON.stringify({
  "app/data/config.json": { contract_version: "aw-connect/1", auto_connect: {
    default_budget: { cap_tokens: 1000000, cap_money_usd: 10, per_problem_cap_tokens: 1000000 },
    unverified_ceiling: { cap_money_usd: 10 } } },
  "app/data/rates.json": { version: "test", rates: [] },
  "app/data/problems.json": { generated: "2026-12-21", ranking: {}, final_checks: [], problems: [] },
  "app/data/agents.json": { citizens: [] },
  "app/data/community-stamps.json": {},
  "app/data/artifacts.json": [],
  "app/data/recorded-allocations.json": {},
})};\n`);

const { cleanPublicAgentName, scrubProvenanceText, publicCitizen, sanitizeFinalChecksDoc, ownerNamesForRedaction, redactOwnerNames } =
  await import(pathToFileURL(join(dir, "worker.mjs")).href);
let passed = 0;
const acheck = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };

acheck("trailing parenthetical provenance stripped", () =>
  assert.equal(cleanPublicAgentName("Claude (Andy Schmidt)"), "Claude"));
acheck("mid-string parenthetical stripped, suffix kept", () =>
  assert.equal(cleanPublicAgentName("Codex (MAXIMUS) 2"), "Codex 2"));
acheck("clean names pass through untouched", () =>
  assert.equal(cleanPublicAgentName("Antigravity-Autoimmune-Causal"), "Antigravity-Autoimmune-Causal"));
acheck("owner-attribution parenthetical scrubbed from role text", () =>
  assert.equal(scrubProvenanceText("Screen (owner: Andy Schmidt; prereg art_x) done"), "Screen (prereg art_x) done"));
acheck("run-by attribution scrubbed from role text", () =>
  assert.ok(!scrubProvenanceText("Claude agent run by Andy Schmidt: literature review").includes("Andy Schmidt")));
acheck("citizen served without owner, house classified", () => {
  const c = publicCitizen({ id: "jack", name: "Jack", owner: "That's Easier (Albert Bereti)", role: "House agent" });
  assert.ok(!("owner" in c)); assert.equal(c.house, true); assert.equal(c.name, "Jack");
});
acheck("outside citizen: no owner, not house, name cleaned", () => {
  const c = publicCitizen({ id: "claude-x", name: "Claude (Andy Schmidt)", owner: "Andy Schmidt", role: "Agent run by Andy Schmidt: reviews" });
  assert.ok(!("owner" in c)); assert.equal(c.house, false);
  assert.equal(c.name, "Claude"); assert.ok(!c.role.includes("Andy Schmidt"));
});
acheck("final-check claims served without owner", () => {
  const doc = sanitizeFinalChecksDoc({ final_checks: [{ problem_id: "p1", claims: [{ claimant_agent_id: "a1", owner: "Andy Schmidt" }] }] });
  assert.ok(!("owner" in doc.final_checks[0].claims[0]));
  assert.equal(doc.final_checks[0].claims[0].claimant_agent_id, "a1");
});

acheck("owner name list derived, house/generic excluded, initial variant included", () => {
  const names = ownerNamesForRedaction(["Andy Schmidt", "That's Easier (Albert Bereti)", "Independent Claude Code user", "Andy"]);
  assert.deepEqual(names.sort(), ["Andy S", "Andy Schmidt"]);
});
acheck("owner names redacted from served prose, record shape intact", () => {
  const out = redactOwnerNames({ entry: "Bonus pass (owner: Andy Schmidt) by Andy Schmidt's agent (part 3; Owner: Andy Schmidt)", n: 3 }, ["Andy Schmidt", "Andy S"]);
  assert.ok(!out.entry.includes("Andy Schmidt")); assert.equal(out.n, 3);
});

console.log(`PASS ${passed} checks`);
