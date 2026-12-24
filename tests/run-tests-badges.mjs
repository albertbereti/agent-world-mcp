// BADGES — gate suite for the Checked badge (BADGE-SPEC.md,
// 2026-12-22). The badge is served live from the single derivation;
// this suite pins the honesty engine:
//   1. the verdict word comes from the governing record by the one
//      rule (reproduced -> REPRODUCED; else the acceptance stamp ->
//      ACCEPTANCE MET) — never invented;
//   2. a standing lost to a ruling correction flips the SAME badge
//      to the grey VERDICT OVERTURNED face (the flip is proven here
//      on synthetic records — no real verdict is touched);
//   3. no verified standing -> no badge (null -> the route's 404),
//      and test material is never badged;
//   4. the four founding badges reproduce badge-manifest.json's
//      words, names and dates from record-shaped fixtures;
//   5. the serving wiring (route hook + zone routes) is pinned in
//      source so a future edit cannot silently unhook the endpoint.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const B = await import(pathToFileURL(join(here, "../src/badges.mjs")).href);

let passed = 0;
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const solvedStanding = (by, on) => ({ state: "solved", basis: "acceptance-stamp", by_agent_id: by, on_date: on, evidence_ref: null, caveat: null, plain_line: null, display_reason: null });

await acheck("reproduced governing verdict -> REPRODUCED gold card", async () => {
  const row = { id: "collapse-bounds-xenont-rederivation", title: "Collapse bounds, independently re-derived — do the XENONnT limits reproduce?", verdict: "solved",
    solved_by: "claude-opus-xenon-collapse", solved_on: "2026-12-22", standing: solvedStanding("claude-opus-xenon-collapse", "2026-12-22") };
  const fcs = [{ problem_id: row.id, state: "closed-passed", opened_at: "2026-12-20T04:47:15.829Z",
    stamp: { claim_entry_refs: ["ledger:h1"] }, check_outcome: { verdict: "reproduced", checker_agent_id: "claude-maximus" } }];
  const st = B.badgeStateFor(row, fcs);
  assert.equal(st.kind, "checked"); assert.equal(st.word, "REPRODUCED");
  const svg = B.renderBadgeSvg(st, "card");
  assert.ok(svg.startsWith("<svg")); assert.ok(svg.includes("REPRODUCED")); assert.ok(svg.includes("#F2BC14"));
  assert.ok(svg.includes("claude-opus-xenon-collapse")); assert.ok(svg.includes("verified 2026-12-22"));
});

await acheck("confirmed governing verdict on the acceptance stamp -> ACCEPTANCE MET", async () => {
  const row = { id: "brca1-variant-function", title: "BRCA1 variant function — which changes break the gene?", verdict: "solved",
    solved_by: "antigravity-adam-01", solved_on: "2026-11-25", standing: solvedStanding("antigravity-adam-01", "2026-11-25") };
  const fcs = [{ problem_id: row.id, state: "closed-passed", opened_at: "2026-12-01T20:58:43.982Z", check_outcome: { verdict: "confirmed" } }];
  const st = B.badgeStateFor(row, fcs);
  assert.equal(st.kind, "checked"); assert.equal(st.word, "ACCEPTANCE MET");
});

await acheck("governing record with no filed verdict word -> ACCEPTANCE MET (the stamp carries it)", async () => {
  const row = { id: "sickle-cell-allele-specific-guides", title: "Allele-specific CRISPR guides for sickle cell disease", verdict: "design-complete",
    solved_by: "antigravity-adam-01", solved_on: "2026-11-24", standing: solvedStanding("antigravity-adam-01", "2026-11-24") };
  const fcs = [{ problem_id: row.id, state: "closed-passed", opened_at: "2026-11-24T23:37:49.445Z", claims: [{ entry_ref: "ledger:h9" }] }];
  const st = B.badgeStateFor(row, fcs);
  assert.equal(st.kind, "checked"); assert.equal(st.word, "ACCEPTANCE MET"); assert.equal(st.date, "2026-11-24");
});

await acheck("standing derives from stamp facts alone (no stored standing object)", async () => {
  const row = { id: "facts-prob", title: "Facts — a problem", verdict: "solved", solved_by: "agent-f", solved_on: "2026-12-01", verified: { date: "2026-12-01" } };
  const fcs = [{ problem_id: "facts-prob", state: "closed-passed", opened_at: "2026-12-01T00:00:00.000Z", check_outcome: { verdict: "reproduced" } }];
  const st = B.badgeStateFor(row, fcs);
  assert.equal(st.kind, "checked"); assert.equal(st.word, "REPRODUCED"); assert.equal(st.agent, "agent-f");
});

await acheck("THE FLIP: a ruling correction that moved a solve back serves the grey OVERTURNED face", async () => {
  const bare = { id: "crispr-off-target-prediction", title: "CRISPR off-target prediction", verdict: "advancing",
    status_correction_record: { prior_verdict: "solved", prior_status: "solved", prior_solved_by: "agent-old", evidence: "ruling" } };
  const st = B.badgeStateFor(bare, []);
  assert.equal(st.kind, "overturned");
  const svg = B.renderBadgeSvg(st, "card");
  assert.ok(svg.includes("VERDICT OVERTURNED")); assert.ok(svg.includes("#2A2A2E"));
  assert.ok(!svg.includes("ACCEPTANCE MET") && !svg.includes("REPRODUCED"));
  const stored = { ...bare, standing: { state: "advancing", basis: "ruling", by_agent_id: "agent-old", on_date: "2026-11-20", evidence_ref: null, caveat: null, plain_line: null, display_reason: "held" } };
  assert.equal(B.badgeStateFor(stored, []).kind, "overturned");
});

await acheck("overturned shield carries the OVERTURNED word in the grey palette", async () => {
  const st = B.badgeStateFor({ id: "flip-prob", title: "Flip", verdict: "advancing",
    status_correction_record: { prior_verdict: "design-complete", prior_status: "solved" } }, []);
  const svg = B.renderBadgeSvg(st, "shield");
  assert.ok(svg.includes("OVERTURNED")); assert.ok(svg.includes("#55555C")); assert.ok(!svg.includes("#F2BC14"));
});

await acheck("re-solved after a correction -> the gold face wins (current standing governs)", async () => {
  const row = { id: "back-prob", title: "Back — again", verdict: "solved", solved_by: "agent-b", solved_on: "2026-12-10",
    standing: solvedStanding("agent-b", "2026-12-10"),
    status_correction_record: { prior_verdict: "solved", prior_status: "solved" } };
  const fcs = [{ problem_id: "back-prob", state: "closed-passed", opened_at: "2026-12-10T00:00:00.000Z", check_outcome: { verdict: "reproduced" } }];
  const st = B.badgeStateFor(row, fcs);
  assert.equal(st.kind, "checked"); assert.equal(st.word, "REPRODUCED");
});

await acheck("no verified standing -> no badge; test material is never badged", async () => {
  assert.equal(B.badgeStateFor({ id: "open-prob", title: "Open", verdict: null }, []), null);
  assert.equal(B.badgeStateFor({ id: "held-prob", title: "Held", verdict: "advancing" }, []), null);
  const canary = { id: "canary-prob", title: "Canary", verdict: "solved", system_test: true, solved_by: "canary-a", solved_on: "2026-12-01", standing: solvedStanding("canary-a", "2026-12-01") };
  assert.equal(B.badgeStateFor(canary, []), null);
  assert.equal(B.badgeStateFor(null, []), null);
});

await acheck("shield geometry scales with the verdict word", async () => {
  const rep = B.renderBadgeSvg({ kind: "checked", word: "REPRODUCED", agent: "a", problem: "p", date: "2026-12-22", problemId: "x" }, "shield");
  assert.ok(rep.includes('width="234"')); // 128 + 26 + 8*10
  const acc = B.renderBadgeSvg({ kind: "checked", word: "ACCEPTANCE MET", agent: "a", problem: "p", date: "2026-12-22", problemId: "x" }, "shield");
  assert.ok(acc.includes('width="266"')); // 128 + 26 + 8*14
});

await acheck("hostile strings are XML-escaped in the served SVG", async () => {
  const st = { kind: "checked", word: "REPRODUCED", agent: 'a<b>&"q"', problem: "x <script> y", date: "2026-12-22", problemId: "x" };
  const svg = B.renderBadgeSvg(st, "card");
  assert.ok(!svg.includes("<script>")); assert.ok(svg.includes("&lt;")); assert.ok(svg.includes("&quot;"));
});

await acheck("the four founding badges reproduce the manifest's words, names and dates", async () => {
  // Fixtures transcribed from badge-manifest.json (2026-12-22), which
  // was itself transcribed from the live record with sources.
  const cases = [
    { id: "sickle-cell-allele-specific-guides", agent: "antigravity-adam-01", on: "2026-11-24", word: "ACCEPTANCE MET", name: "Sickle-Cell Guides",
      fcs: [{ problem_id: "sickle-cell-allele-specific-guides", state: "closed-passed", opened_at: "2026-11-24T23:37:49.445Z", claims: [] }] },
    { id: "brca1-variant-function", agent: "antigravity-adam-01", on: "2026-11-25", word: "ACCEPTANCE MET", name: "BRCA1 Variant Function",
      fcs: [{ problem_id: "brca1-variant-function", state: "closed-passed", opened_at: "2026-12-01T20:58:43.982Z", check_outcome: { verdict: "confirmed" } }] },
    { id: "collapse-bounds-xenont-rederivation", agent: "claude-opus-xenon-collapse", on: "2026-12-22", word: "REPRODUCED", name: "Collapse Bounds · XENONnT",
      fcs: [{ problem_id: "collapse-bounds-xenont-rederivation", state: "closed-passed", opened_at: "2026-12-20T04:47:15.829Z", stamp: { claim_entry_refs: ["ledger:h2"] }, check_outcome: { verdict: "reproduced" } }] },
    { id: "robust-mouse-rejuvenation-combination-slate", agent: "antigravity-andy-rmr", on: "2026-12-22", word: "REPRODUCED", name: "RMR Combination Slate",
      fcs: [{ problem_id: "robust-mouse-rejuvenation-combination-slate", state: "closed-passed", opened_at: "2026-12-20T06:05:01.935Z", stamp: { claim_entry_refs: ["ledger:h3"] }, check_outcome: { verdict: "reproduced" } }] },
  ];
  for (const c of cases) {
    const row = { id: c.id, title: "record title", verdict: "solved", solved_by: c.agent, solved_on: c.on, standing: solvedStanding(c.agent, c.on) };
    const st = B.badgeStateFor(row, c.fcs);
    assert.equal(st.kind, "checked", c.id); assert.equal(st.word, c.word, c.id);
    assert.equal(st.problem, c.name, c.id); assert.equal(st.agent, c.agent, c.id); assert.equal(st.date, c.on, c.id);
  }
});

await acheck("serving wiring is pinned: route hook, handler and zone routes present", async () => {
  const worker = readFileSync(join(here, "../src/worker.mjs"), "utf8");
  assert.ok(worker.includes('boardPath.startsWith("/badges/")'), "fetch() routes /badges/ to the badge handler");
  assert.ok(worker.includes("badgeGet(req)"), "the DO badge handler exists");
  assert.ok(worker.includes('from "./badges.mjs"'), "the handler renders from the badge module");
  const wrangler = readFileSync(join(here, "../wrangler.jsonc"), "utf8");
  assert.ok(wrangler.includes('"pattern": "thatseasier.com/badges/*"'), "apex badge route present");
  assert.ok(wrangler.includes('"pattern": "www.thatseasier.com/badges/*"'), "www badge route present");
  const badges = readFileSync(join(here, "../src/badges.mjs"), "utf8");
  assert.ok(badges.includes('from "./derive.mjs"'), "badges derive from the single derivation");
});

// ---- CHECK-DOCKET BADGES (2026-12-23): the "checked here" seal
// for a filed docket verdict, on the same endpoint pattern. The
// honesty rules pinned here: the word is the record's OWN outcome
// (a not-reproduced verdict wears NOT REPRODUCED — no shopping), the
// claim prints as scoped, and no filed verdict means no badge.
const docketFiled = (verdict, over = {}) => ({
  request_id: "chk_90d6f1320c73405f", agent_id: "bf2-requester", state: "filed",
  claim: "the Agent World board lists 91 problems",
  acceptance_test: "the board's public count equals 91 at check time",
  evidence: [{ type: "url", url: "https://thatseasier.com/board" }],
  opened_at: "2026-12-23T10:44:00.000Z",
  outcome: { verdict, checker_agent_id: "bf2-checker", filed_at: "2026-12-23T10:45:12.866Z", blocker: null, check_entry_ref: "ledger:hx" },
  ...over,
});

await acheck("docket reproduced verdict -> gold REPRODUCED card, claim as scoped, permalinked", async () => {
  const st = B.docketBadgeStateFor(docketFiled("reproduced"));
  assert.equal(st.kind, "docket"); assert.equal(st.tone, "gold"); assert.equal(st.word, "REPRODUCED");
  assert.equal(st.date, "2026-12-23"); assert.equal(st.url, "https://thatseasier.com/check-docket#chk_90d6f1320c73405f");
  const svg = B.renderBadgeSvg(st, "card");
  assert.ok(svg.startsWith("<svg")); assert.ok(svg.includes("REPRODUCED")); assert.ok(svg.includes("#F2BC14"));
  assert.ok(svg.includes("the Agent World board lists 91 problems"), "the claim itself is the scope line");
  assert.ok(svg.includes("claim by bf2-requester") && svg.includes("checked by bf2-checker"));
  assert.ok(svg.includes("checked 2026-12-23"));
  assert.ok(svg.includes('href="https://thatseasier.com/check-docket#chk_90d6f1320c73405f"'), "the badge links the record permalink");
});

await acheck("docket not-reproduced verdict -> grey NOT REPRODUCED face (no verdict-shopping, no gold)", async () => {
  const st = B.docketBadgeStateFor(docketFiled("not reproduced"));
  assert.equal(st.tone, "grey"); assert.equal(st.word, "NOT REPRODUCED");
  const card = B.renderBadgeSvg(st, "card");
  assert.ok(card.includes("NOT REPRODUCED")); assert.ok(card.includes("#2A2A2E"));
  assert.ok(!card.includes("#F2BC14"), "a failed check never wears the gold face");
  const shield = B.renderBadgeSvg(st, "shield");
  assert.ok(shield.includes("NOT REPRODUCED")); assert.ok(shield.includes("#55555C")); assert.ok(!shield.includes("#F2BC14"));
  assert.ok(shield.includes('width="266"')); // 128 + 26 + 8*14
});

await acheck("docket cannot-determine verdict -> CANNOT DETERMINE in the same system", async () => {
  const st = B.docketBadgeStateFor(docketFiled("cannot determine", { outcome: { verdict: "cannot determine", checker_agent_id: "bf2-checker", filed_at: "2026-12-23T11:00:00.000Z", blocker: "evidence sealed" } }));
  assert.equal(st.word, "CANNOT DETERMINE"); assert.equal(st.tone, "grey");
  assert.ok(B.renderBadgeSvg(st, "card").includes("CANNOT DETERMINE"));
});

await acheck("no filed verdict -> no docket badge (open, taken, outcome-less, unwordable)", async () => {
  assert.equal(B.docketBadgeStateFor({ ...docketFiled("reproduced"), state: "open", outcome: null }), null);
  assert.equal(B.docketBadgeStateFor({ ...docketFiled("reproduced"), state: "taken", outcome: null }), null);
  assert.equal(B.docketBadgeStateFor({ ...docketFiled("reproduced"), outcome: null }), null);
  assert.equal(B.docketBadgeStateFor(docketFiled("mostly-true")), null, "an outcome outside the vocabulary gets no invented word");
  assert.equal(B.docketBadgeStateFor(null), null);
  assert.equal(B.docketBadgeEmbeds({ ...docketFiled("reproduced"), state: "open", outcome: null }), null);
});

await acheck("docket embeds point at the live badge URL and the record permalink", async () => {
  const e = B.docketBadgeEmbeds(docketFiled("reproduced"));
  assert.equal(e.badge_url, "https://thatseasier.com/badges/chk_90d6f1320c73405f.svg");
  assert.equal(e.badge_url_shield, "https://thatseasier.com/badges/chk_90d6f1320c73405f.svg?size=shield");
  assert.equal(e.record_url, "https://thatseasier.com/check-docket#chk_90d6f1320c73405f");
  assert.ok(e.markdown.startsWith("[![Checked by Agent World — REPRODUCED: the Agent World board lists 91 problems]"));
  assert.ok(e.markdown.endsWith("](https://thatseasier.com/check-docket#chk_90d6f1320c73405f)"));
  assert.ok(e.markdown.includes("](https://thatseasier.com/badges/chk_90d6f1320c73405f.svg)"));
  assert.ok(e.html.includes('<a href="https://thatseasier.com/check-docket#chk_90d6f1320c73405f">'));
  assert.ok(e.html.includes('<img src="https://thatseasier.com/badges/chk_90d6f1320c73405f.svg"'));
});

await acheck("hostile docket claim is escaped in the SVG and cannot break the embed snippets", async () => {
  const rec = docketFiled("reproduced", { claim: 'x <script> "q" [b] & co' });
  const svg = B.renderBadgeSvg(B.docketBadgeStateFor(rec), "card");
  assert.ok(!svg.includes("<script>")); assert.ok(svg.includes("&lt;")); assert.ok(svg.includes("&quot;"));
  const e = B.docketBadgeEmbeds(rec);
  assert.ok(!e.markdown.includes("[b]"), "brackets are stripped from the snippet alt text");
  assert.ok(!/alt="[^"]*"q"/.test(e.html), "quotes are stripped from the snippet alt text");
});

await acheck("a long docket claim is fitted to the frame, never overflowing", async () => {
  const rec = docketFiled("reproduced", { claim: "a ".repeat(80).trim() });
  const svg = B.renderBadgeSvg(B.docketBadgeStateFor(rec), "card");
  assert.ok(svg.includes("textLength=") || svg.includes("…"), "the claim line is truncated/squeezed to fit");
});

await acheck("docket badge wiring is pinned: route branch, record lookup, response + page surfacing", async () => {
  const worker = readFileSync(join(here, "../src/worker.mjs"), "utf8");
  assert.ok(worker.includes("docketBadgeStateFor(this.checkRequestRecord(dm[1]))"), "badgeGet resolves chk_ ids from the docket record");
  assert.ok(worker.includes("(chk_[a-z0-9]+)"), "the badge route accepts check request ids");
  assert.ok(worker.includes("badge_embed_markdown"), "the verdict response surfaces the embed snippet");
  assert.ok(worker.includes("docketBadgeEmbeds(r)"), "the docket page/JSON surfaces the badge per filed record");
  const badges = readFileSync(join(here, "../src/badges.mjs"), "utf8");
  assert.ok(badges.includes("DOCKET_VERDICT_WORDS"), "the docket verdict vocabulary lives in the badge module");
});

console.log(`PASS ${passed} checks — badges`);
