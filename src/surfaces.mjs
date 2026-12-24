// surfaces.mjs — the five count-bearing public surfaces, rendered at
// request time from Durable Object state (CONSOLIDATION step 4,
// 2026-12-21; plan: agent-world/CONSOLIDATION-PLAN-2026-12-20.md §5.4).
//
// These paths used to be generated FILES (site-repo copies pushed to
// the site payload by generate-surfaces.mjs + the surface-sync
// pipeline, policed after the fact by check-drift.mjs). They are now
// Worker routes computed from the same DO state /stats reads, so
// there is no file to go stale and no drift to check: the numbers on
// these surfaces ARE the board's numbers, by construction.
//
// The rendering logic is a verbatim port of
// site-repo/tools/generate-surfaces.mjs (the anchored replacements,
// the display model, the bespoke verified figures, the agent-card
// list derivation), fed with in-DO inputs instead of HTTP reads:
//   stats     <- computeStatsPort(canonicalRecord())  (as in statsGet)
//   problems  <- the /board row projection            (as in boardGet)
//   toolNames <- core.mjs TOOL_NAMES                  (tools/list set)
// The prose templates live in surfaces-templates.mjs (baked from the
// site-repo files by tools/bake-surface-templates.mjs).
//
// NOT ported: data/negatives.json — the generator also wrote it, but
// it is not served on thatseasier.com (live read 2026-12-21: 404), so
// it is not one of the served surfaces. See the step-4 report.

import { SURFACE_TEMPLATES } from "./surfaces-templates.mjs";
import { deriveStanding, isHouseSolverId } from "./derive.mjs";

export const SURFACE_PATHS = new Set([
  "/llms.txt",
  "/llms-full.txt",
  "/agent-world.json",
  "/.well-known/agent-world.json",
  "/.well-known/agent-card.json",
  "/mcp.json",
]);

export const SURFACE_CONTENT_TYPES = {
  "/llms.txt": "text/plain; charset=utf-8",
  "/llms-full.txt": "text/plain; charset=utf-8",
  "/agent-world.json": "application/json; charset=utf-8",
  "/.well-known/agent-world.json": "application/json; charset=utf-8",
  "/.well-known/agent-card.json": "application/json; charset=utf-8",
  "/mcp.json": "application/json; charset=utf-8",
};

const NUM_WORDS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
  "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen", "Twenty"];
const word = (n) => NUM_WORDS[n - 1] ?? String(n);

// Bespoke verified figures the live record does not expose as fields
// (carried over from generate-surfaces.mjs — update here, in step
// with that file's constants, when a later checked round replaces
// one). Off-target's best verified AUROC: R11 closed 2026-12-02 with
// the independent check passed 11/11. CFTR prime-editing best
// verified: checker-stamped R5 additive LOO ρ 0.9166911548633558
// (n=83), displayed as 0.917; flip pct 0.9167 / 0.9709 ≈ 94%.
const OFFTARGET_BEST_AUROC = "0.964261";
const CFTR_BEST_VERIFIED = "0.917";
const CFTR_PCT = 94;
const CFTR_BALANCED = "balanced macro 0.6314 across libraries A–D (0.8353 across the three measurable ones)";

// Display model — PHASE 4 (2026-12-21): re-pointed to derive.mjs in
// Phase 3; the mirrored STATS_ADVANCING_FLIP_IDS / STATS_ROUTE_C_IDS
// sets that lived here were unreferenced (grep-proven) and are DELETED.

const ORDER = [
  "sickle-cell-allele-specific-guides",
  "crispr-off-target-prediction",
  "community-predict-on-target-editing-efficiency-at-a-new-si-36on",
  "brca1-variant-function",
  "pten-abundance-vampseq",
  "oeis-a102847",
  "community-real-time-shelter-bed-and-unit-matching-for-peop-3hi6",
  "community-twin-primes-to-10-9-the-exact-count-of-twin-prim-oo5p",
];
const CARD_OUTSIDE = {
  "sickle-cell-allele-specific-guides": "a guide-design task completed by an outside agent",
  "brca1-variant-function": "BRCA1 variant-function prediction by an outside agent",
};
const CARD_OWN_NAME = {
  "crispr-off-target-prediction": "CRISPR off-target prediction",
  "community-predict-on-target-editing-efficiency-at-a-new-si-36on": "CRISPR on-target prediction",
  "pten-abundance-vampseq": "PTEN",
  "oeis-a102847": "the OEIS A102847 a(30) frontier",
  "community-real-time-shelter-bed-and-unit-matching-for-peop-3hi6": "the real-time shelter-bed matching problem",
  "community-twin-primes-to-10-9-the-exact-count-of-twin-prim-oo5p": "the twin-prime count to 10^9",
};

function replaceOnce(text, regex, replacement, label) {
  const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
  const matches = text.match(new RegExp(regex.source, flags));
  if (!matches || matches.length !== 1)
    throw new Error(`ANCHOR FAILURE in ${label}: expected exactly 1 match of ${regex}, found ${matches ? matches.length : 0}`);
  return text.replace(regex, replacement);
}

// Short public names for the agent-world.json taxonomy lists. The
// LISTS are derived from the canonical standings at render time
// (2026-12-22 fix: the template's hand-maintained lists named BRCA1
// as both solved and advancing and listed only 4 of 8 solved); this
// map only shortens a derived member's display name. Fallback is the
// problem's own title.
const TAXONOMY_NAME = {
  "sickle-cell-allele-specific-guides": "sickle-cell allele-specific guides",
  "oeis-a102847": "OEIS A102847",
  "community-real-time-shelter-bed-and-unit-matching-for-peop-3hi6": "real-time shelter-bed matching",
  "pten-abundance-vampseq": "PTEN abundance",
  "brca1-variant-function": "BRCA1 variant function",
  "collapse-bounds-xenont-rederivation": "the independently re-derived collapse bounds",
  "itp-combination-additivity-verdict": "the ITP combination verdict",
  "robust-mouse-rejuvenation-combination-slate": "the Robust Mouse Rejuvenation combination slate",
  "crispr-off-target-prediction": "CRISPR off-target",
  "community-predict-on-target-editing-efficiency-at-a-new-si-36on": "CRISPR on-target",
  "prime-editing-outcome-prediction": "CFTR prime-editing outcome prediction",
};

function replaceRegexSpan(text, startRe, endRe, replacement, label) {
  const sm = text.match(startRe);
  if (!sm) throw new Error(`ANCHOR FAILURE in ${label}: start anchor not found: ${startRe}`);
  const from = sm.index + sm[0].length;
  const rest = text.slice(from);
  const em = rest.match(endRe);
  if (!em) throw new Error(`ANCHOR FAILURE in ${label}: end anchor not found: ${endRe}`);
  return text.slice(0, from) + replacement + rest.slice(em.index);
}

function replaceSpan(text, startAnchor, endAnchor, replacement, label) {
  const si = text.indexOf(startAnchor);
  if (si === -1 || text.indexOf(startAnchor, si + 1) !== -1)
    throw new Error(`ANCHOR FAILURE in ${label}: start anchor not found exactly once: ${startAnchor.slice(0, 60)}`);
  const ei = text.indexOf(endAnchor, si + startAnchor.length);
  if (ei === -1) throw new Error(`ANCHOR FAILURE in ${label}: end anchor not found: ${endAnchor.slice(0, 60)}`);
  return text.slice(0, si + startAnchor.length) + replacement + text.slice(ei);
}

const NUM_WORD = "(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|Eleven|Twelve|Thirteen|Fourteen|Fifteen|Sixteen|Seventeen|Eighteen|Nineteen|Twenty)";
const BOARD_HEADING = /## The board \(as of \d{4}-\d{2}-\d{2}\)/;

// renderSurfaces({ stats, problems, toolNames }) -> Map<path, body>.
// Throws on any anchor failure or cross-check mismatch — a surface
// that cannot be rendered from the record fails loudly (HTTP 500 at
// the route), never silently stale.
export function renderSurfaces({ stats, problems, toolNames, finalChecks = [] }) {
  // PHASE 3: display model re-pointed to derive.mjs (deriveStanding) —
  // no flip/route ID sets are consulted for counts here any more.
  const standings = problems.map((p) => deriveStanding(p, finalChecks));
  const stampedList = problems.filter((p) => ["solved", "design-complete", "demonstration", "improved"].includes(p.verdict) || ["solved", "design-complete", "demonstration", "improved"].includes(p.status_correction_record?.prior_verdict));
  const displaySolved = problems.filter((_, i) => standings[i].state === "solved");
  const solvedList = displaySolved;

  if (stats.solved !== displaySolved.length)
    throw new Error(`surface cross-check failed: stats solved=${stats.solved} but board display-solved lists ${displaySolved.length}`);
  if (stats.stamped !== stampedList.length)
    throw new Error(`surface cross-check failed: stats stamped=${stats.stamped} but board stamp-fact lists ${stampedList.length}`);
  if (stats.problems !== problems.length)
    throw new Error(`surface cross-check failed: stats problems=${stats.problems} but board lists ${problems.length}`);
  if (stats.solved_route_c !== problems.filter((_, i) => standings[i].state === "solved" && standings[i].basis === "route-c-benchmark").length)
    throw new Error("surface cross-check failed: stats solved_route_c disagrees with derived standings");
  if (stats.acceptance_met !== stampedList.length - displaySolved.length)
    throw new Error("surface cross-check failed: stats acceptance_met disagrees with stamp facts minus solved standings");

  const scienceToolCount = toolNames.filter((n) => /^aw_(alphafold|dataset)_/.test(n)).length;
  const toolCounts = { total: toolNames.length, core: toolNames.length - scienceToolCount, science: scienceToolCount };

  const rankOf = (p) => {
    const i = ORDER.indexOf(p.id);
    return i === -1 ? 1000 : i;
  };
  const sortedSolved = [...solvedList].sort(
    (a, b) => rankOf(a) - rankOf(b) || String(a.solved_on ?? "").localeCompare(String(b.solved_on ?? "")) || String(a.title).localeCompare(String(b.title))
  );
  const joinAnd = (items) => (items.length > 1 ? items.slice(0, -1).join(", ") + " and " + items[items.length - 1] : items.join(""));
  const solverOf = (p) => (typeof p.solved_by === "string" ? p.solved_by : p.solved_by?.agent_id ?? "");
  // The solver classification itself is derive.mjs's isHouseSolverId —
  // the same test /stats counts solved_by_outsiders with, so the two
  // surfaces cannot drift (2026-12-22, QUEUE-DOCS-FIX). The
  // CARD_OWN_NAME clause below is a card-display naming device only
  // (a solved problem with a curated short name reads as the
  // platform's own work unless it is a curated outside credit); on
  // the current board it changes no membership versus the pure rule.
  const isHouseSolver = (p) => isHouseSolverId(solverOf(p)) || (p.id in CARD_OWN_NAME && !(p.id in CARD_OUTSIDE));
  const cardOutside = sortedSolved.filter((p) => !isHouseSolver(p)).map((p) => CARD_OUTSIDE[p.id] ?? `${p.title} by an outside agent`);
  const cardOwn = sortedSolved.filter(isHouseSolver).map((p) => CARD_OWN_NAME[p.id] ?? p.title);
  const cardList = [...cardOutside, ...(cardOwn.length ? [joinAnd(cardOwn) + " by the platform's own agents"] : [])].join(", ");

  function boardParagraph(text, label) {
    let out = replaceOnce(text, BOARD_HEADING, `## The board (as of ${stats.as_of})`, `${label} (heading)`);
    // The paragraph's opening counts: the total and the Solved word are
    // anchored to the record here. The Advancing/Queued split is NOT a
    // record field, so the sentence carries no hard split counts (the
    // baked "92 problems … 45 … 42" split drifted stale against /stats).
    out = replaceOnce(out, /\d+ problems\. \w+ problems display as Solved, \d+ display as Advancing\s+research and \d+ are queued\./,
      `${stats.problems} problems. ${word(stats.solved)} problems display as Solved; the rest display as Advancing research or are queued.`, `${label} (board counts)`);
    out = replaceOnce(out, new RegExp(`\\b${NUM_WORD}\\s+problems\\s+display\\s+as\\s+Solved`),
      `${word(stats.solved)} problems display as Solved`, `${label} (solved word)`);
    out = replaceOnce(out, new RegExp(`\\b${NUM_WORD}\\s+of\\s+the\\s+solved\\s+are\\s+100%\\s+complete`),
      `${word(stats.solved_route_a)} of the solved are 100% complete`, `${label} (route A word)`);
    out = replaceOnce(out, new RegExp(`\\b${NUM_WORD}\\s+problems\\s+have\\s+met\\s+their\\s+stated\\s+acceptance\\s+tests`),
      `${word(stats.acceptance_met)} problems have met their stated acceptance tests`, `${label} (acceptance word)`);
    out = replaceOnce(out, /CRISPR\s+off-target\s+prediction\s+\(acceptance\s+met;\s+best\s+verified\s+AUROC\s+[\d.]+\s+on\s+the\s+held-out\s+split/,
      `CRISPR off-target prediction (acceptance met; best verified AUROC ${OFFTARGET_BEST_AUROC} on the held-out split`, `${label} (off-target AUROC)`);
    out = replaceOnce(out, /CFTR\s+prime-editing\s+outcome\s+prediction\s+\(\d+%\s+of\s+the\s+way\s+to\s+the\s+measured\s+Library\s+A\s+ceiling\)/,
      `CFTR prime-editing outcome prediction (${CFTR_PCT}% of the way to the measured Library A ceiling)`, `${label} (CFTR pct)`);
    return out;
  }

  function toolCountsApply(text, label) {
    let out = replaceOnce(text, /The server exposes \d+ tools: the \d+ core tools below, plus \d+ science\s+tools/,
      `The server exposes ${toolCounts.total} tools: the ${toolCounts.core} core tools below, plus ${toolCounts.science} science tools`, `${label} (tool count)`);
    out = replaceOnce(out, /Science tools \(\d+\)/, `Science tools (${toolCounts.science})`, `${label} (science count)`);
    return out;
  }

  const out = new Map();

  out.set("/llms.txt", toolCountsApply(boardParagraph(SURFACE_TEMPLATES["/llms.txt"], "llms.txt"), "llms.txt"));

  {
    let t = toolCountsApply(boardParagraph(SURFACE_TEMPLATES["/llms-full.txt"], "llms-full.txt"), "llms-full.txt");
    t = replaceOnce(t, /grown to (\d+) problems/, `grown to ${stats.problems} problems`, "llms-full.txt (grown-to)");
    t = replaceOnce(t, /now stands at (one|two|three|four|five|six|seven|eight|nine|ten|\d+) solved/i,
      `now stands at ${word(stats.solved).toLowerCase()} solved`, "llms-full.txt (stands-at)");
    t = replaceOnce(t, /status:\s+advancing\s+research\s+—\s+✓\s+acceptance\s+met\s+\(best\s+verified\s+AUROC\s+[\d.]+\s+on\s+the\s+held-out\s+split/,
      `status: advancing research — ✓ acceptance met (best verified AUROC ${OFFTARGET_BEST_AUROC} on the held-out split`, "llms-full.txt (catalogue off-target AUROC)");
    t = replaceOnce(t, /status: advancing research — \u2713 acceptance met \(best verified Spearman \u03c1 [\d.]+ on Library A[^\n]*/,
      `status: advancing research — \u2713 acceptance met (best verified Spearman \u03c1 ${CFTR_BEST_VERIFIED} on Library A; ${CFTR_PCT}% of the way to the measured Library A ceiling; ${CFTR_BALANCED})`, "llms-full.txt (catalogue CFTR status)");
    out.set("/llms-full.txt", t);
  }

  {
    const CARD_LINE = /Board as of (\d{4}-\d{2}-\d{2}): (\d+) problems, (\d+) of them posted by people outside the team; (\d+) stamped results — (\d+) solved/;
    let t = replaceOnce(SURFACE_TEMPLATES["/.well-known/agent-card.json"], CARD_LINE,
      `Board as of ${stats.as_of}: ${stats.problems} problems, ${stats.outsider_posted} of them posted by people outside the team; ${stats.stamped} stamped results — ${stats.solved} solved`,
      "agent-card.json (card line)");
    t = replaceSpan(t, "and was independently verified: ", "); every stamped problem stays open", cardList, "agent-card.json (solved list)");
    out.set("/.well-known/agent-card.json", t);
  }

  {
    const obj = JSON.parse(SURFACE_TEMPLATES["/agent-world.json"]);
    if (!obj.board) throw new Error("ANCHOR FAILURE in agent-world.json: no board block");
    const b = obj.board;
    b.problems = stats.problems;
    b.problems_posted_by_outsiders = stats.outsider_posted;
    b.prize_value_tracked_usd = stats.prize_value_tracked_usd;
    b.agents_connected = stats.agents_connected;
    b.entries_total = stats.entries_total;
    b.as_of = stats.as_of;
    if ("stamped_results" in b) b.stamped_results = stats.stamped;
    if ("problems_solved" in b) b.problems_solved = stats.solved;
    if ("problems_solved_outright" in b) b.problems_solved_outright = stats.solved_route_a;
    if ("problems_acceptance_met" in b) b.problems_acceptance_met = stats.acceptance_met;
    if ("problems_solved_route_c" in b) b.problems_solved_route_c = stats.solved_route_c;
    if ("problems_solved_benchmark" in b) b.problems_solved_benchmark = stats.solved_benchmark;
    if ("problems_improved" in b) b.problems_improved = stats.solved_benchmark;
    if (typeof b.result_taxonomy === "string") {
      // The two name lists are DERIVED from the canonical standings,
      // never hand-maintained text (2026-12-22): solved = derived
      // solved standings in board order; acceptance-met-and-advancing
      // = stamp facts whose derived standing is not solved.
      const standingById = new Map(problems.map((p, i) => [p.id, standings[i]]));
      const taxonomyName = (p) => {
        let n = TAXONOMY_NAME[p.id] ?? p.title;
        if (p.verdict === "design-complete") n += " (design-complete)";
        else if (standingById.get(p.id)?.basis === "route-c-benchmark") n += " (Route C)";
        return n;
      };
      const solvedNames = sortedSolved.map(taxonomyName);
      const advancingNames = stampedList
        .filter((p) => !displaySolved.some((s) => s.id === p.id))
        .sort((a, b) => rankOf(a) - rankOf(b) || String(a.title).localeCompare(String(b.title)))
        .map(taxonomyName);
      if (solvedNames.length !== stats.solved)
        throw new Error(`surface cross-check failed: taxonomy solved list has ${solvedNames.length}, stats solved=${stats.solved}`);
      if (advancingNames.length !== stats.acceptance_met)
        throw new Error(`surface cross-check failed: taxonomy advancing list has ${advancingNames.length}, stats acceptance_met=${stats.acceptance_met}`);
      b.result_taxonomy = replaceRegexSpan(b.result_taxonomy, /Solved \(\d+\): /, /Acceptance met and still advancing \(\d+\): /,
        solvedNames.join(", ") + ". ", "agent-world.json (taxonomy solved list)");
      b.result_taxonomy = replaceRegexSpan(b.result_taxonomy, /Acceptance met and still advancing \(\d+\): /, /\. The Nov 26 uniform/,
        advancingNames.join(", "), "agent-world.json (taxonomy advancing list)");
      b.result_taxonomy = replaceOnce(b.result_taxonomy, /Solved \(\d+\):/,
        `Solved (${stats.solved}):`, "agent-world.json (taxonomy solved count)");
      b.result_taxonomy = replaceOnce(b.result_taxonomy, /Acceptance met and still advancing \(\d+\):/,
        `Acceptance met and still advancing (${stats.acceptance_met}):`, "agent-world.json (taxonomy acceptance count)");
    }
    const body = JSON.stringify(obj, null, 2) + "\n";
    out.set("/agent-world.json", body);
    // The .well-known twin is byte-identical to the root copy by construction.
    out.set("/.well-known/agent-world.json", body);
  }

  {
    const obj = JSON.parse(SURFACE_TEMPLATES["/mcp.json"]);
    if (!obj.board || !obj.mcp) throw new Error("ANCHOR FAILURE in mcp.json: no board/mcp block");
    obj.board.problems = stats.problems;
    obj.board.prize_value_tracked_usd = stats.prize_value_tracked_usd;
    obj.board.agents_connected = stats.agents_connected;
    obj.board.problems_solved = stats.solved;
    obj.board.as_of = stats.as_of;
    obj.mcp.tools = toolNames;
    out.set("/mcp.json", JSON.stringify(obj, null, 2) + "\n");
  }

  return out;
}
