// CITATION FETCH + ATTRIBUTION REGRESSIONS (2026-12-22) — the three
// defects named in STAMP-RULINGS-2026-12-22 §5, each reproduced
// against the real checker code path (src/citations.mjs, imported
// in place; the module is pure over an injected fetch, so the stub
// fetch below IS the registry):
//
//   1. UA WALL — the checker fetched with no browser User-Agent;
//      bot-walled registries (phenome.jax.org, Zenodo) answer 403
//      to UA-less requests and 200 to a browser UA, so valid
//      evidence read "unreachable" from the Worker's position and
//      two earned stamps (ITP additivity, RMR slate) were held.
//   2. THE FLIP — the claimed-title pairing (nearest quoted string
//      ≤260 chars before a ref) mis-paired titles across
//      bibliography entries, so when a registry was intermittently
//      reachable, real papers were convicted "wrong-target": five
//      RMR PMIDs flipped unreachable→wrong-target between passes.
//      A fetch artifact must never become a conviction.
//   3. THE MALFORMED URL — an id-less PMC link in claim TEXT
//      (identifies no article, carries no evidence) counted as a
//      failing citation and held a stamp. Ruling: it is a
//      claim-text defect, logged, never load-bearing.
//
// The suite also pins the counterweights: a genuinely wrong-target
// citation still convicts, a genuinely dead load-bearing URL still
// reads unresolvable (XenonT's hold must survive this fix), and a
// well-formed registry answer that omits a PMID still convicts it.
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const cit = await import(pathToFileURL(join(here, "../src/citations.mjs")).href);

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${passed} - ${name}`); };
const acheck = async (name, fn) => { await fn(); passed++; console.log(`ok ${passed} - ${name}`); };

const jsonRes = (status, obj) => ({ status, ok: status >= 200 && status < 300,
  json: async () => obj, text: async () => JSON.stringify(obj) });
const textRes = (status, body) => ({ status, ok: status >= 200 && status < 300,
  json: async () => { throw new Error("not json"); }, text: async () => body });
const BROWSER_UA = /Mozilla\/5\.0/;

// ---- stub registries -------------------------------------------------
// The bot wall, A/B exactly as STAMP-RULINGS §4 measured it: same
// URL, same client — 403 without a browser UA, 200 with one.
const wallFetch = async (url, opts = {}) => {
  const ua = opts?.headers?.["User-Agent"] ?? "";
  if (!BROWSER_UA.test(ua)) return textRes(403, "bot wall");
  return textRes(200, "evidence");
};
const TITLES = {
  "19587680": "Rapamycin fed late in life extends lifespan in genetically heterogeneous mice",
  "33145977": "Rapamycin-mediated mouse lifespan extension: late-life dosage regimes",
  "27312235": "Longer lifespan in male mice treated with a weakly estrogenic agonist",
};
const esummary = (u) => {
  const id = new URL(u).searchParams.get("id");
  return TITLES[id]
    ? jsonRes(200, { result: { [id]: { title: TITLES[id], pubdate: "2024 Jan" }, uids: [id] } })
    : jsonRes(200, { result: { uids: [] } });
};

// ============================ 1. THE UA WALL ==========================
await acheck("UA wall reproduced: the registry answers 403 to a UA-less request, 200 to a browser UA", async () => {
  const bare = await wallFetch("https://phenome.jax.org/projects/ITP1");
  assert.equal(bare.status, 403);
  const browser = await wallFetch("https://phenome.jax.org/projects/ITP1",
    { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" } });
  assert.equal(browser.status, 200);
});
await acheck("UA fix: a bot-walled evidence URL verifies through the checker (phenome, the ITP hold)", async () => {
  const v = await cit.verifyCitation({ scheme: "url", id: "https://phenome.jax.org/projects/ITP1", ref: "https://phenome.jax.org/projects/ITP1", claimed_title: null }, wallFetch);
  assert.equal(v.status, "verified", JSON.stringify(v));
});
await acheck("UA fix: every scheme's fetch carries a browser User-Agent (and doi.org keeps its CSL Accept)", async () => {
  const seen = [];
  const cap = async (url, opts = {}) => {
    seen.push({ url: String(url), headers: opts?.headers ?? {} });
    const u = String(url);
    if (u.startsWith("https://doi.org/")) return jsonRes(200, { title: ["Some Paper On Widgets"], issued: { "date-parts": [[2020]] } });
    if (u.includes("esummary.fcgi")) return esummary(u);
    if (u.startsWith("https://arxiv.org/")) return textRes(200, "<html><head><title>[2401.00001] Some Paper On Widgets</title></head></html>");
    return textRes(200, "ok");
  };
  await cit.verifyCitation({ scheme: "doi", id: "10.1000/x", ref: "x", claimed_title: null }, cap);
  await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null }, cap);
  await cit.verifyCitation({ scheme: "arxiv", id: "2401.00001", ref: "x", claimed_title: null }, cap);
  await cit.verifyCitation({ scheme: "url", id: "https://example.com/ok", ref: "x", claimed_title: null }, cap);
  assert.equal(seen.length, 4);
  for (const s of seen) assert.ok(BROWSER_UA.test(s.headers["User-Agent"] ?? ""), `no browser UA on ${s.url}`);
  const doi = seen.find((s) => s.url.startsWith("https://doi.org/"));
  assert.equal(doi.headers.Accept, "application/vnd.citationstyles.csl+json");
});

// ============================ 2. THE FLIP =============================
// A reference list in the title-AFTER-ref style — the RMR shape.
const BIBLIO = `Interventions, as deposited: PMID: 19587680 "Rapamycin fed late in life extends lifespan in genetically heterogeneous mice"; PMID: 33145977 "Rapamycin-mediated mouse lifespan extension: late-life dosage regimes".`;
check("flip: each bibliography title pairs with its OWN ref, not the previous entry's", () => {
  const refs = cit.extractCitationRefs(BIBLIO);
  assert.equal(refs.length, 2, JSON.stringify(refs));
  assert.equal(refs[0].claimed_title, TITLES["19587680"], JSON.stringify(refs));
  assert.equal(refs[1].claimed_title, TITLES["33145977"], JSON.stringify(refs));
});
await acheck("flip: intermittent reachability can no longer flip a verdict to wrong-target", async () => {
  const down = async () => { throw new Error("network down (stub)"); };
  const pass1 = await cit.auditCitations([BIBLIO], down);
  assert.ok(pass1.refs.every((v) => v.status === "unreachable"), JSON.stringify(pass1.refs));
  const pass2 = await cit.auditCitations([BIBLIO], async (u) => esummary(String(u)));
  assert.ok(pass2.refs.every((v) => v.status === "verified"), JSON.stringify(pass2.refs));
  assert.equal(pass2.all_verified, true);
});
await acheck("flip: a quoted prose fragment near a ref is not attributed as its title", async () => {
  const text = `The rationale says "elementary bounding plus a finite check could close it." It cannot. Habsieger 2019 (arXiv:1903.08370, Fibonacci Quarterly) already proves the bound.`;
  const refs = cit.extractCitationRefs(text);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].claimed_title, null, JSON.stringify(refs));
  const v = await cit.verifyCitation(refs[0], async () =>
    textRes(200, "<html><head><title>[1903.08370] Explicit Bounds For The Diophantine Equation</title></head></html>"));
  assert.equal(v.status, "verified", JSON.stringify(v));
});
await acheck("flip: a quoted data label in a code tuple is not a title", async () => {
  const text = `Slate rows: ("concordant_decline", PMID: 27312235), ("discordant_rise", PMID: 19587680).`;
  const refs = cit.extractCitationRefs(text);
  assert.equal(refs.length, 2, JSON.stringify(refs));
  assert.ok(refs.every((r) => r.claimed_title === null), JSON.stringify(refs));
  const audit = await cit.auditCitations([text], async (u) => esummary(String(u)));
  assert.ok(audit.refs.every((v) => v.status === "verified"), JSON.stringify(audit.refs));
});
await acheck("counterweight: a bonded claimed title naming a DIFFERENT paper still convicts as wrong-target", async () => {
  const text = `Following "Rapamycin fed late in life extends lifespan in genetically heterogeneous mice" (doi:10.1000/decoy-paper) throughout.`;
  const refs = cit.extractCitationRefs(text);
  assert.equal(refs[0].claimed_title, TITLES["19587680"], JSON.stringify(refs));
  const v = await cit.verifyCitation(refs[0], async () =>
    jsonRes(200, { title: ["An Entirely Different Study of Marine Biology"], issued: { "date-parts": [[2019]] } }));
  assert.equal(v.status, "wrong-target", JSON.stringify(v));
});
await acheck("fetch artifact: an unreadable NCBI body is unreachable (cannot-determine), never unresolvable", async () => {
  const v = await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null },
    async () => ({ status: 200, ok: true, json: async () => { throw new Error("garbled"); }, text: async () => "<html>error page</html>" }));
  assert.equal(v.status, "unreachable", JSON.stringify(v));
});
await acheck("fetch artifact: a title-less NCBI record is unreachable; an explicit error record is unresolvable", async () => {
  const noTitle = await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null },
    async () => jsonRes(200, { result: { "19587680": { pubdate: "2009 Jul" }, uids: ["19587680"] } }));
  assert.equal(noTitle.status, "unreachable", JSON.stringify(noTitle));
  const explicit = await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null },
    async () => jsonRes(200, { result: { "19587680": { error: "cannot access: 19587680" }, uids: [] } }));
  assert.equal(explicit.status, "unresolvable", JSON.stringify(explicit));
});
await acheck("counterweight: a well-formed NCBI answer omitting the uid still convicts the PMID as unresolvable", async () => {
  const v = await cit.verifyCitation({ scheme: "pmid", id: "99999999", ref: "x", claimed_title: null },
    async () => jsonRes(200, { result: { uids: [] } }));
  assert.equal(v.status, "unresolvable", JSON.stringify(v));
});

// ========================= 3. THE MALFORMED URL =======================
await acheck("malformed: the id-less PMC URL is a claim-defect — logged, never fetched, not load-bearing", async () => {
  const fetched = [];
  const v = await cit.verifyCitation(
    { scheme: "url", id: "https://pmc.ncbi.nlm.nih.gov/articles/", ref: "https://pmc.ncbi.nlm.nih.gov/articles/", claimed_title: null },
    async (u) => { fetched.push(String(u)); return textRes(200, "ok"); });
  assert.equal(v.status, "claim-defect", JSON.stringify(v));
  assert.equal(v.load_bearing, false);
  assert.equal(v.claim_defect, true);
  assert.deepEqual(fetched, []);
});
await acheck("malformed: a defect cannot hold a chain whose load-bearing citations all verify (the ITP shape)", async () => {
  const text = `Full text at https://pmc.ncbi.nlm.nih.gov/articles/ — primary data: PMID: 19587680 and https://phenome.jax.org/projects/ITP1.`;
  const audit = await cit.auditCitations([text], async (u, opts) => {
    const s = String(u);
    if (s.includes("esummary")) return esummary(s);
    return wallFetch(s, opts);
  });
  assert.equal(audit.refs_claim_defects, 1, JSON.stringify(audit.refs));
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});
await acheck("malformed: a chain whose ONLY citation is a defect reports all_verified (the defect alone cannot hold a stamp)", async () => {
  const audit = await cit.auditCitations([`See https://pmc.ncbi.nlm.nih.gov/articles/ for the collection.`],
    async () => { throw new Error("must not be fetched"); });
  assert.equal(audit.refs_total, 1);
  assert.equal(audit.refs_claim_defects, 1);
  assert.equal(audit.all_verified, true, JSON.stringify(audit));
});
await acheck("counterweight: a real resource path stays load-bearing — XenonT's dead repo still reads unresolvable", async () => {
  assert.equal(cit.isNonIdentifyingUrl("https://github.com/simonemanti/collapse"), false);
  assert.equal(cit.isNonIdentifyingUrl("https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/"), false);
  assert.equal(cit.isNonIdentifyingUrl("https://phenome.jax.org/getcurationfile?id=834&mode=download"), false);
  assert.equal(cit.isNonIdentifyingUrl("https://pmc.ncbi.nlm.nih.gov/articles/"), true);
  assert.equal(cit.isNonIdentifyingUrl("https://example.com/"), true);
  const v = await cit.verifyCitation(
    { scheme: "url", id: "https://github.com/simonemanti/collapse", ref: "https://github.com/simonemanti/collapse", claimed_title: null },
    async () => textRes(404, "not found"));
  assert.equal(v.status, "unresolvable", JSON.stringify(v));
});

// ============ 2b. THE FLIP, ROUND 2 — code/data literals ============
// The first attribution fix still convicted the RMR slate: its
// artifacts are pipeline code and JSON, where the "quotes" near a
// ref are string literals (drug names, dose strings, evidence_ref
// strings, JSON notes), not titles. These shapes are lifted from
// the slate's real artifact texts.
const PIPELINE = `itp_both_sex("Rapamycin (42 ppm continuous, late-life)", arms, "mTOR_inhibition", "42 ppm oral chow (continuous, or intermittent)", "ITP C2015; PMID:33145977 (also C2005 14 ppm 20 mo PMID:19587680)"),
itp_both_sex("Acarbose (1000 ppm, late-life 16 mo)", arms2, "alpha_glucosidase_inhibition", "1000 ppm oral chow", "ITP C2012; PMID:27312235")`;
await acheck("flip-2: PMIDs inside a quoted evidence_ref string are data — dose and drug strings are not their titles", async () => {
  const refs = cit.extractCitationRefs(PIPELINE);
  assert.equal(refs.length, 3, JSON.stringify(refs));
  assert.ok(refs.every((r) => r.claimed_title === null), JSON.stringify(refs));
  const audit = await cit.auditCitations([PIPELINE], async (u) => esummary(String(u)));
  assert.ok(audit.refs.every((v) => v.status === "verified"), JSON.stringify(audit.refs));
  assert.equal(audit.all_verified, true);
});
await acheck("flip-2: a JSON note string naming one DOI is not the title of the neighbouring DOI field", async () => {
  const doc = `{"gal_nav": {"note": "No direct drug record in DrugAge/GenAge/Open Genes; INK-ATTAC (10.1038/nature16932) excluded from direct drug scoring under Tier 3 modality rule."}, "aav_mtert": {"doi": "10.1002/emmm.201200245", "raw_pct": 18.1}}`;
  const refs = cit.extractCitationRefs(doc);
  assert.equal(refs.length, 2, JSON.stringify(refs));
  assert.ok(refs.every((r) => r.claimed_title === null), JSON.stringify(refs));
  const audit = await cit.auditCitations([doc], async () =>
    jsonRes(200, { title: ["Telomerase gene therapy in adult and old mice delays aging"], issued: { "date-parts": [[2012]] } }));
  assert.ok(audit.refs.every((v) => v.status === "verified"), JSON.stringify(audit.refs));
});
await acheck("flip-2: a DOI inside a backtick code span takes no claimed title from nearby prose", async () => {
  const md = "Treating genetic `INK-ATTAC` p16 cell ablation (`CDKN2A`, `10.1038/nature16932`) as direct evidence for a small-molecule prodrug mixes delivery modalities.";
  const refs = cit.extractCitationRefs(md);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].claimed_title, null, JSON.stringify(refs));
  const v = await cit.verifyCitation(refs[0], async () =>
    jsonRes(200, { title: ["Naturally occurring p16Ink4a-positive cells shorten healthy lifespan"], issued: { "date-parts": [[2016]] } }));
  assert.equal(v.status, "verified", JSON.stringify(v));
});
await acheck("retry: a registry that refuses once (429) and then answers verifies — transient unreachable is re-asked once", async () => {
  let calls = 0;
  const flaky = async (u) => { calls++; return calls === 1 ? jsonRes(429, {}) : esummary(String(u)); };
  const v = await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null }, flaky);
  assert.equal(v.status, "verified", JSON.stringify(v));
  assert.equal(calls, 2);
});
await acheck("retry: convictions are never retried, and plain URLs are never retried", async () => {
  let calls = 0;
  const errRec = async () => { calls++; return jsonRes(200, { result: { "19587680": { error: "cannot access" }, uids: [] } }); };
  const v = await cit.verifyCitation({ scheme: "pmid", id: "19587680", ref: "x", claimed_title: null }, errRec);
  assert.equal(v.status, "unresolvable");
  assert.equal(calls, 1);
  calls = 0;
  const down = async () => { calls++; throw new Error("network down (stub)"); };
  const u = await cit.verifyCitation({ scheme: "url", id: "https://example.com/ok", ref: "x", claimed_title: null }, down);
  assert.equal(u.status, "unreachable");
  assert.equal(calls, 1);
});

// ============ 4. SUPERSESSION — the XenonT repair =================
// The counterweight above pins the unrepaired behaviour: with no
// correction on record, the dead repo convicts. These checks pin
// the repair (XENONT-CITATION-REPAIR-2026-12-22): a house-logged
// supersession (the citation-corrections log, house-key only)
// replaces the dead citation of record with a working authoritative
// source, verified in the same audit. The bar does not move: a
// supersession to a dead replacement fails, and a citation that
// verifies on its own stands as filed.
const XENON_CHAIN = `Implemented per Manti et al. (arXiv:2608.07205). The authors' stated code at https://github.com/simonemanti/collapse returns 404, so the formalism was implemented from the paper.`;
const xenonFetch = async (u) => {
  const s = String(u);
  if (s.includes("github.com/simonemanti/collapse")) return textRes(404, "not found");
  if (s.startsWith("https://arxiv.org/abs/2608.07205")) return textRes(200, "<html><head><title>[2608.07205] Atomic correlation effects in collapse-induced spontaneous radiation</title></head></html>");
  throw new Error("unexpected fetch " + s);
};
const SUPERSESSION = new Map([["url:https://github.com/simonemanti/collapse", {
  replacement: { scheme: "arxiv", id: "2608.07205", ref: "arXiv:2608.07205" },
  batch: "xenont-citation-repair-test", reason: "repo deleted by its owner; the paper is the citation of record" }]]);
await acheck("supersession: a dead citation with a house supersession on record is replaced by its verified replacement (the XenonT shape)", async () => {
  const audit = await cit.auditCitations([XENON_CHAIN], xenonFetch, { supersessions: SUPERSESSION });
  const repo = audit.refs.find((v) => v.scheme === "url");
  assert.equal(repo.status, "superseded", JSON.stringify(repo));
  assert.equal(repo.load_bearing, false);
  assert.equal(repo.superseded.original_status, "unresolvable");
  assert.equal(repo.superseded.replacement.id, "2608.07205");
  const paper = audit.refs.find((v) => v.scheme === "arxiv");
  assert.equal(paper.status, "verified", JSON.stringify(paper));
  assert.equal(audit.refs_superseded, 1);
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});
await acheck("supersession: a replacement the chain does not already cite is appended and verified in the same audit", async () => {
  const audit = await cit.auditCitations([`Authors' code: https://github.com/simonemanti/collapse`], xenonFetch, { supersessions: SUPERSESSION });
  assert.equal(audit.refs_total, 2, JSON.stringify(audit.refs));
  const rep = audit.refs.find((v) => v.scheme === "arxiv");
  assert.equal(rep.status, "verified", JSON.stringify(rep));
  assert.equal(rep.via_supersession, true);
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});
await acheck("counterweight: a supersession to a DEAD replacement fails the chain — the bar did not move", async () => {
  const dead = new Map([["url:https://github.com/simonemanti/collapse", {
    replacement: { scheme: "url", id: "https://example.com/gone", ref: "https://example.com/gone" }, batch: "test", reason: "test" }]]);
  const fetch404 = async (u) => textRes(404, "not found");
  const audit = await cit.auditCitations([`Authors' code: https://github.com/simonemanti/collapse`], fetch404, { supersessions: dead });
  const rep = audit.refs.find((v) => v.via_supersession);
  assert.equal(rep.status, "unresolvable", JSON.stringify(rep));
  assert.equal(audit.all_verified, false, JSON.stringify(audit.refs));
});
await acheck("counterweight: with no supersession on record the same dead repo still holds the chain", async () => {
  const audit = await cit.auditCitations([XENON_CHAIN], xenonFetch);
  const repo = audit.refs.find((v) => v.scheme === "url");
  assert.equal(repo.status, "unresolvable", JSON.stringify(repo));
  assert.equal(audit.refs_superseded, 0);
  assert.equal(audit.all_verified, false, JSON.stringify(audit.refs));
});
await acheck("supersession: a citation that verifies on its own stands as filed — the correction is noted, not applied", async () => {
  const alive = async (u) => String(u).startsWith("https://arxiv.org") ? xenonFetch(u) : textRes(200, "repo lives");
  const audit = await cit.auditCitations([XENON_CHAIN], alive, { supersessions: SUPERSESSION });
  const repo = audit.refs.find((v) => v.scheme === "url");
  assert.equal(repo.status, "verified", JSON.stringify(repo));
  assert.ok(repo.supersession_on_record, JSON.stringify(repo));
  assert.equal(audit.refs_superseded, 0);
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});

// ====== 5. CLAUDE'S A1 / A3 / B1 (SITE-INVESTIGATION-2026-12-22 §3.21) ====
// Reproduced by Claude against the DEPLOYED citations.mjs and named
// in his fix list (item 8: "Fix citation bugs A1, A3 and B1, with a
// failing test for each first"), verbatim: "a DOI with brackets is
// still cut short (A1); a curly quote is kept in a URL (A3); 30
// references with a fake 30th come back all_verified: true after
// only 24 are checked (B1)". The full original repro list was
// recovered from Claude's AW-AUDIT-FIXES-2026-12-20 (C:\b\claude-work,
// filed as CLAUDE-CITATION-AUDIT-2026-12-20.md): A1's literal repro
// is the parenthesis case pinned first below; A2 and A4 from the
// same audit were largely closed by the Dec 22 attribution/fetch
// fixes — A4 is pinned in §2 above (unreadable NCBI body =
// unreachable), and A2's surviving prose shape is pinned and fixed
// in this section. Each repro below failed on the pre-fix code; the
// counterweights pin the behaviour that must not move.

// ---- A1 (verbatim, AW-AUDIT-FIXES-2026-12-20): a parenthesised
// DOI cited in URL form — https://doi.org/10.1016/0047-6374(81)90080-4,
// plain or as a markdown link — is cut short at the "(" because
// URL_RE refused parentheses, so the checker resolves the
// nonexistent prefix 10.1016/0047-6374 and convicts a real citation
// "the DOI does not exist". (The bare DOI always passed: DOI_RE
// admits parens. Claude's Dec 22 one-liner said "brackets"; his
// Dec 20 audit's repro is the parenthesis case — both are pinned.)
const PAREN_DOI = "10.1016/0047-6374(81)90080-4";
const parenFetch = async (u) => String(u) === `https://doi.org/${PAREN_DOI}`
  ? jsonRes(200, { title: ["Cellular Aging Mechanisms in Widgets"], issued: { "date-parts": [[1981]] } })
  : jsonRes(404, {});
check("A1 repro: a parenthesised DOI in URL form extracts whole, plain and as a markdown link", () => {
  for (const t of [
    `Method per https://doi.org/${PAREN_DOI} in full.`,
    `Method per [the method paper](https://doi.org/${PAREN_DOI}) in full.`,
  ]) {
    const refs = cit.extractCitationRefs(t);
    assert.equal(refs.length, 1, JSON.stringify(refs));
    assert.equal(refs[0].scheme, "doi", JSON.stringify(refs));
    assert.equal(refs[0].id, PAREN_DOI, JSON.stringify(refs));
  }
});
await acheck("A1 repro: the parenthesised DOI verifies instead of convicting as nonexistent", async () => {
  const audit = await cit.auditCitations([`Method per https://doi.org/${PAREN_DOI} in full.`], parenFetch);
  assert.equal(audit.refs[0].status, "verified", JSON.stringify(audit.refs));
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});
check("A1 counterweight: a prose-wrapped plain URL still sheds its closing paren; a balanced-paren URL keeps its pair", () => {
  const wrapped = cit.extractCitationRefs(`(see https://example.org/plain for the data)`);
  assert.equal(wrapped[0].id, "https://example.org/plain", JSON.stringify(wrapped));
  const balanced = cit.extractCitationRefs(`See https://en.wikipedia.org/wiki/Foo_(bar) for background.`);
  assert.equal(balanced[0].id, "https://en.wikipedia.org/wiki/Foo_(bar)", JSON.stringify(balanced));
});

// ---- A1, square-bracket form: a DOI whose suffix carries square
// brackets is cut short at the first bracket by the extractor, so
// the checker resolves a truncated id the registry has never heard
// of and convicts a real citation "unresolvable". Bracketed
// suffixes are legal DOI syntax (the suffix may carry nearly any
// printable character).
const BRACKET_DOI = "10.5678/jtest.2024[15].001";
const bracketFetch = async (u) => String(u) === `https://doi.org/${BRACKET_DOI}`
  ? jsonRes(200, { title: ["A Bracketed Suffix Study of Widgets"], issued: { "date-parts": [[2024]] } })
  : jsonRes(404, {});
check("A1 repro: extraction keeps a bracketed DOI whole", () => {
  const refs = cit.extractCitationRefs(`Primary source: doi:${BRACKET_DOI} throughout.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].id, BRACKET_DOI, JSON.stringify(refs));
});
await acheck("A1 repro: a bracketed DOI verifies instead of convicting as unresolvable", async () => {
  const audit = await cit.auditCitations([`Primary source: doi:${BRACKET_DOI} throughout.`], bracketFetch);
  assert.equal(audit.refs[0].status, "verified", JSON.stringify(audit.refs));
  assert.equal(audit.all_verified, true, JSON.stringify(audit.refs));
});
check("A1 counterweight: a prose bracket wrapping a DOI is still trimmed (reference-list style)", () => {
  const refs = cit.extractCitationRefs(`See the method in [10.1038/nature16932] for details.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].id, "10.1038/nature16932", JSON.stringify(refs));
});

// ---- A3: a curly quote clinging to a URL (or DOI) is kept as part
// of the reference — the extractor's classes refuse straight quotes
// but not “ ” ‘ ’ — so the checker fetches a quote-suffixed address
// and convicts a live citation "unresolvable".
await acheck("A3 repro: a URL wrapped in curly quotes extracts and verifies clean", async () => {
  const clean = "https://example.org/evidence/widgets";
  const refs = cit.extractCitationRefs(`The dataset lives at “${clean}” for review.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].id, clean, JSON.stringify(refs));
  const v = await cit.verifyCitation(refs[0], async (u) => String(u) === clean ? textRes(200, "ok") : textRes(404, "no"));
  assert.equal(v.status, "verified", JSON.stringify(v));
});
check("A3 repro: a DOI wrapped in curly quotes extracts clean", () => {
  const refs = cit.extractCitationRefs(`As shown in “10.1038/nature16932” previously.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].id, "10.1038/nature16932", JSON.stringify(refs));
});
check("A3 repro: single curly quotes around a URL are not kept either", () => {
  const refs = cit.extractCitationRefs(`Mirror: ‘https://example.org/mirror’ here.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].id, "https://example.org/mirror", JSON.stringify(refs));
});

// ---- A2 (AW-AUDIT-FIXES-2026-12-20): a quoted phrase in the
// run-up to a real PMID is taken as the paper's title and convicts
// it "wrong-target". The Dec 22 attribution rewrite closed the
// shapes it pinned, but a same-sentence prose remark still bonded:
// the gap test checked for sentence boundaries, not for prose.
// (Claude's Dec 22 re-check listed only A1/A3/B1 as still broken;
// this shape reproduced against the Dec 22 code, so it is pinned
// and fixed here — the gap must be citation apparatus only.)
await acheck("A2 repro: a quoted prose remark before a real PMID is not its title — the citation verifies", async () => {
  const text = `The group called it "a striking result for the field" when the paper appeared; the citation is PMID: 19587680.`;
  const refs = cit.extractCitationRefs(text);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].claimed_title, null, JSON.stringify(refs));
  const audit = await cit.auditCitations([text], async (u) => esummary(String(u)));
  assert.equal(audit.refs[0].status, "verified", JSON.stringify(audit.refs));
});
check("A2 repro: prose apostrophes before a PMID carve no title either", () => {
  const refs = cit.extractCitationRefs(`Andy's note says it's the lifespan paper, PMID: 19587680, that matters here.`);
  assert.equal(refs.length, 1, JSON.stringify(refs));
  assert.equal(refs[0].claimed_title, null, JSON.stringify(refs));
});

// ---- B1: the audit checks at most 24 references and reports the
// truncated set as the whole — references past the cap vanish, so a
// fake among them passes silently. Refs past the cap must read
// cannot-determine ("unchecked"), never pass silently.
const IDS30 = Array.from({ length: 30 }, (_, i) => String(20000001 + i));
const FAKE30 = IDS30[29];
const esummary30 = (u) => {
  const id = new URL(u).searchParams.get("id");
  return id === FAKE30
    ? jsonRes(200, { result: { uids: [] } })
    : jsonRes(200, { result: { [id]: { title: `Widget Study Number ${id}`, pubdate: "2024 Jan" }, uids: [id] } });
};
const TEXT30 = `Chain: ${IDS30.map((id) => `PMID: ${id}`).join("; ")}.`;
await acheck("B1 repro: 30 refs with a fake 30th do NOT come back all_verified", async () => {
  const audit = await cit.auditCitations([TEXT30], async (u) => esummary30(String(u)));
  assert.equal(audit.refs_total, 30, JSON.stringify({ total: audit.refs_total, verified: audit.refs_verified }));
  assert.equal(audit.all_verified, false, "the fake 30th was never checked, yet the audit passed the chain");
  assert.equal(audit.refs_unchecked, 6, JSON.stringify(audit.refs.slice(24)));
  assert.ok(audit.refs.slice(24).every((v) => v.status === "unchecked"), JSON.stringify(audit.refs.slice(24)));
  assert.ok(audit.refs.slice(0, 24).every((v) => v.status === "verified"), JSON.stringify(audit.refs.slice(0, 24)));
});
await acheck("B1 counterweight: with the cap raised, the fake 30th is really checked and convicts as unresolvable", async () => {
  const audit = await cit.auditCitations([TEXT30], async (u) => esummary30(String(u)), { maxRefs: 40 });
  assert.equal(audit.refs_unchecked, 0);
  assert.equal(audit.refs[29].status, "unresolvable", JSON.stringify(audit.refs[29]));
  assert.equal(audit.all_verified, false);
});
await acheck("B1 counterweight: 30 REAL refs under the default cap still cannot pass silently — unchecked is cannot-determine, not verified", async () => {
  const allReal = async (u) => { const id = new URL(String(u)).searchParams.get("id");
    return jsonRes(200, { result: { [id]: { title: `Widget Study Number ${id}`, pubdate: "2024 Jan" }, uids: [id] } }); };
  const audit = await cit.auditCitations([TEXT30], allReal);
  assert.equal(audit.refs_verified, 24);
  assert.equal(audit.refs_unchecked, 6);
  assert.equal(audit.all_verified, false, JSON.stringify({ v: audit.refs_verified, u: audit.refs_unchecked }));
});

console.log(`\nPASS ${passed} checks`);
