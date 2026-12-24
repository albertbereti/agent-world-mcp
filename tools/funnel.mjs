// funnel.mjs — PULL LIST BUILD 2026-12-21 (Claude Conjectures
// pull list, items 1 + 6): the funnel bookkeeping tool.
//
// Anthropic published their discovery funnel's attrition (leads →
// agent-screened → published, ~100:1 before human eyes) and the
// ratio was the quality signal. Our campaigns adopt the same three
// stage names and publish the same ratios:
//
//   Lead      — raw agent output, internal only; never board-facing
//   Candidate — survived agent screening, the novelty pass, and a
//               reproduction attempt
//   Filed     — on the board, with an acceptance test
//
// Every lead batch is stamped with the model that produced it
// (generated_by_model) and appended to the campaign archive
// (tools/campaign-archive.jsonl — repo-tracked, searchable, never
// deleted), so a frontier model jump can re-screen the archive
// before any new campaign is commissioned (the re-mining rule,
// written into ~/workspace/agent-world/CAMPAIGN-REPORT-FORMAT.md).
//
// Usage:
//   node tools/funnel.mjs add <batch.json>     validate + append
//   node tools/funnel.mjs report               ratio lines per batch
// Batch JSON: { campaign, generated_by_model, leads, candidates,
//               filed, date?, note? } — counts are non-negative
// integers and the funnel only narrows (filed <= candidates <=
// leads); a batch that widens is a bookkeeping error and is
// refused, not archived.

import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const FUNNEL_STAGES = Object.freeze(["Lead", "Candidate", "Filed"]);

const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const isCount = (x) => Number.isInteger(x) && x >= 0;

export function validateBatch(input, nowMs = Date.now()) {
  const bad = (error, message) => ({ ok: false, error, message });
  if (!isObj(input)) return bad("invalid_batch", "batch must be an object");
  const { campaign, generated_by_model, leads, candidates, filed, date, note } = input;
  if (typeof campaign !== "string" || !campaign.trim() || campaign.length > 200) {
    return bad("invalid_batch", "campaign must be a non-empty string of at most 200 chars");
  }
  if (typeof generated_by_model !== "string" || !generated_by_model.trim() || generated_by_model.length > 200) {
    return bad("invalid_batch", "generated_by_model must name the model that produced the lead batch — without the stamp, a re-mining pass cannot tell old leads from new");
  }
  for (const [k, v] of [["leads", leads], ["candidates", candidates], ["filed", filed]]) {
    if (!isCount(v)) return bad("invalid_batch", `${k} must be a non-negative integer`);
  }
  if (!(filed <= candidates && candidates <= leads)) {
    return bad("invalid_batch", `the funnel only narrows: filed (${filed}) <= candidates (${candidates}) <= leads (${leads}) required`);
  }
  let dateIso = new Date(nowMs).toISOString();
  if (date !== undefined) {
    const parsed = typeof date === "string" ? Date.parse(date) : NaN;
    if (!Number.isFinite(parsed)) return bad("invalid_batch", "date must be an ISO date string");
    dateIso = new Date(parsed).toISOString();
  }
  if (note !== undefined && !(typeof note === "string" && note.length <= 1000)) {
    return bad("invalid_batch", "note must be a string of at most 1000 chars");
  }
  return { ok: true, batch: { date: dateIso, campaign, generated_by_model, leads, candidates, filed, ...(note !== undefined ? { note } : {}) } };
}

const pct = (num, den) => (den > 0 ? `${((100 * num) / den).toFixed(1)}%` : "—");

// The ratio line every campaign report carries (format doc §2).
export function ratioLine(batch) {
  return `Leads ${batch.leads} → Candidates ${batch.candidates} → Filed ${batch.filed} ` +
    `(lead→candidate ${pct(batch.candidates, batch.leads)}, candidate→filed ${pct(batch.filed, batch.candidates)}, lead→filed ${pct(batch.filed, batch.leads)})`;
}

export function renderRatioTable(batches) {
  const lines = ["| Date | Campaign | Model | Funnel ratio |", "|---|---|---|---|"];
  for (const b of batches) {
    lines.push(`| ${String(b.date).slice(0, 10)} | ${b.campaign} | ${b.generated_by_model} | ${ratioLine(b)} |`);
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const archivePath = join(dirname(fileURLToPath(import.meta.url)), "campaign-archive.jsonl");
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "add") {
    if (!arg) { console.error("usage: node tools/funnel.mjs add <batch.json>"); process.exit(2); }
    const v = validateBatch(JSON.parse(readFileSync(arg, "utf8")));
    if (!v.ok) { console.error(`funnel: REFUSED: ${v.message}`); process.exit(1); }
    appendFileSync(archivePath, JSON.stringify(v.batch) + "\n");
    console.log(`funnel: archived — ${ratioLine(v.batch)}`);
  } else if (cmd === "report") {
    const batches = existsSync(archivePath)
      ? readFileSync(archivePath, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))
      : [];
    if (!batches.length) { console.log("funnel: archive is empty — no campaign batch recorded yet"); process.exit(0); }
    console.log(renderRatioTable(batches));
  } else {
    console.error("usage: node tools/funnel.mjs add <batch.json> | report");
    process.exit(2);
  }
}
