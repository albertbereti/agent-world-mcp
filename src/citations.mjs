// CITATION RESOLUTION — Agent World verification package (2026-12-17),
// mechanism 1. Pure functions over text plus an injected fetch, so the
// exact code that runs in the Worker is unit-testable offline with a
// stub fetch (see tests/run-tests-verification.mjs).
//
// What it does: extract citation references (DOI, PMID, arXiv id, URL)
// from claim text, resolve each against its registry (doi.org content
// negotiation, NCBI E-utilities, arxiv.org, or the URL itself), and
// cross-check the resolved paper's title against the title the text
// itself claims for that citation (a quoted title near the reference).
// A PMID that resolves to a DIFFERENT paper is "wrong-target", not
// verified — resolution alone is not verification.
//
// Verdict vocabulary (per reference):
//   verified      — the registry resolves it and, where the text names
//                   a title, the resolved title matches it.
//   wrong-target  — it resolves, but to a different paper than claimed.
//   unresolvable  — the registry says it does not exist (404 / invalid).
//   unreachable   — the registry could not be reached or answered
//                   unexpectedly; says nothing about the citation.
//   claim-defect  — the "reference" is a malformed, non-identifying
//                   URL in the claim text (it names no article and
//                   carries no evidence). Logged as a defect of the
//                   claim text, NOT a citation failure: it is not
//                   load-bearing and never counts against the chain
//                   (STAMP-RULINGS-2026-12-22 §3).
//   superseded    — the reference does not verify on its own, but a
//                   house citation correction on record (the
//                   citation-corrections log, house-key only) names
//                   a replacement citation of record for it. The
//                   original is not load-bearing; the REPLACEMENT is
//                   verified in the same audit and is load-bearing,
//                   so the chain's evidence standard is unchanged —
//                   only the address the evidence is reached at has
//                   been repaired (XENONT-CITATION-REPAIR-2026-12-22).
//   unchecked     — the reference was never resolved: the audit's
//                   reference cap (opts.maxRefs, a fetch budget) was
//                   reached before it. It is load-bearing and NOT
//                   verified — cannot-determine, exactly like
//                   "unreachable" — so a chain carrying one can
//                   never report all_verified. Before 2026-12-22
//                   refs past the cap were silently dropped and the
//                   truncated set reported as the whole: 30
//                   references with a fake 30th came back
//                   all_verified (Claude's B1,
//                   SITE-INVESTIGATION-2026-12-22 §3.21).
// Nothing in this module grants anything: callers treat any status
// other than "verified" as not verified (the provenance flag only
// ever blocks — Dec 15, 2026 safety posture). The audit roll-up's
// all_verified is computed over load-bearing refs only, so a
// claim-defect can neither pass nor hold a chain by itself.
//
// FETCH DISCIPLINE (2026-12-22, STAMP-RULINGS §4–§5): every fetch
// this module makes carries a browser User-Agent. Registries
// bot-wall UA-less requests (phenome.jax.org and Zenodo answer 403
// to a bare Worker fetch, 200 to a browser UA — A/B proven), so a
// UA-less checker reads valid evidence as "unreachable" from its
// own position and the stamp gate holds honest work. Likewise, a
// fetch artifact (unreadable body, unexpected record shape) is
// "unreachable" (cannot-determine), NEVER a conviction: only a
// registry's affirmative answer (404, an explicit error record, a
// resolved title that mismatches a structurally bonded claimed
// title) can convict a citation.

// SUPERSESSION DISCIPLINE (2026-12-22, XENONT-CITATION-REPAIR):
// stored claim texts are write-once, so a citation that dies after
// filing (a repository deleted, a deposit moved) can never be
// edited in place — and a chain must not be held forever by an
// address the work never depended on. The repair is a house
// correction, never a text edit: a "citation_supersession" record
// in the citation-corrections log (appended only through the
// house-key /citation-repair route) names, per problem, the dead
// reference and the replacement citation of record, with the
// verification performed at repair time. The host layer reads the
// log and passes the problem's supersessions into the audit as
// opts.supersessions (a Map keyed "scheme:id"). Rules:
//   * a supersession is consulted ONLY when the original does not
//     verify on its own — a citation that comes back to life needs
//     no repair and stands as filed;
//   * the original's verdict becomes "superseded" (not
//     load-bearing, never a conviction), carrying the original's
//     real status and the correction's batch for the record;
//   * the replacement is verified in the same audit as a normal
//     load-bearing reference (appended to the audit if the chain
//     does not already cite it) — a supersession to a dead or
//     wrong replacement fails the chain exactly as the original
//     would have. The bar is unchanged; the address moved.
//   * with no supersession on record, a dead load-bearing reference
//     convicts exactly as before (the XenonT counterweight in the
//     citation-fetch suite pins both halves of this).

export const CITATION_AUDIT_VERSION = 4;

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};
const withBrowserHeaders = (opts = {}) => ({ ...opts, headers: { ...BROWSER_HEADERS, ...(opts.headers ?? {}) } });

// Square brackets are legal inside a DOI suffix and inside a URL
// path, so both classes admit them; a clinging UNBALANCED closing
// bracket (prose wrapping, "[doi]" reference-list style) is shed by
// trimRef's balance rule, exactly like a closing paren. Before
// 2026-12-22 the classes refused brackets outright, so a bracketed
// DOI was cut short at the first "[" and the truncated prefix — an
// id the registry has never heard of — convicted a real citation
// "unresolvable" (Claude's A1, SITE-INVESTIGATION-2026-12-22 §3.21).
// Parentheses ride the same rule in URL_RE (admitted; an unbalanced
// trailing one is shed by trimRef): Claude's original A1 repro
// (AW-AUDIT-FIXES-2026-12-20) is a parenthesised DOI cited in URL
// form — https://doi.org/10.1016/0047-6374(81)90080-4 — which a
// paren-refusing URL class cut to the nonexistent prefix
// 10.1016/0047-6374. The bare-DOI class never had this defect:
// DOI_RE has always admitted parens, with trimRef keeping them
// balanced (see the trimRef note).
// Curly quotes (“ ” ‘ ’) are refused for the mirror reason: the
// classes refused straight quotes but kept a curly one clinging to
// a URL or DOI, so the checker fetched a quote-suffixed address and
// convicted a live citation (Claude's A3).
const DOI_RE = /\b10\.\d{4,9}\/[^\s"'<>“”‘’{}|`]+/g;
const PMID_RE = /\bPMID[:\s#]*(\d{5,9})\b/gi;
const PUBMED_WORD_RE = /\bPubMed(?:\s+ID)?[:\s#]*(\d{5,9})\b/gi;
const ARXIV_RE = /\barXiv[:\s]*(\d{4}\.\d{4,5})(?:v\d+)?\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>“”‘’{}|`]+/g;

// Markdown delimiters and sentence punctuation that cling to a
// reference in prose are not part of the reference: a backticked URL
// (`https://…`) must extract without the closing backtick, and a DOI
// at a sentence end without its full stop. The character classes
// above already refuse backticks mid-match; trimRef strips any
// trailing run of such characters (and a closing paren) from refs
// that arrive by any path, repeating until the tail is clean —
// e.g. "…graphql`)" loses both characters. (2026-12-20: the missing
// backtick handling sent a real Open Targets API URL to a 404 and
// convicted a submission of an "unresolvable" citation it never
// made; see tests/golden-corpus case 01.) Curly quotes ride the
// same strip: refs that arrive by a path whose class admits them
// (the doi.org \S+ capture below) shed a trailing “ ” ‘ ’ here too
// (2026-12-22, A3).
const trimRef = (s) => {
  let out = s;
  for (;;) {
    let next = out.replace(/[.,;:!?`*“”‘’]+$/, "");
    // A trailing ")" is prose punctuation only when it is unbalanced
    // (the markdown "(doi:...)" wrapper). Parentheses inside a DOI —
    // 10.1016/0047-6374(81)90080-4 — are part of the identifier and
    // must survive; before 2026-12-20 the extractor cut such DOIs at
    // the "(" and the truncated prefix 404'd as "unresolvable".
    while (next.endsWith(")") && (next.split(")").length - 1) > (next.split("(").length - 1)) next = next.slice(0, -1);
    // Same balance rule for "]": a bracket pair inside a DOI or URL
    // (10.5678/jtest.2024[15].001) is part of the identifier and
    // survives; a lone trailing "]" is the prose wrapper of a
    // "[doi]" reference-list entry and is shed (2026-12-22, A1).
    while (next.endsWith("]") && (next.split("]").length - 1) > (next.split("[").length - 1)) next = next.slice(0, -1);
    if (next === out) return out;
    out = next;
  }
};
const STOP = new Set(["the", "a", "an", "of", "and", "or", "in", "on", "for", "to", "by", "with", "from", "at", "is", "are", "et", "al"]);

export function titleTokens(title) {
  return new Set(String(title ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOP.has(t)));
}

// Share of the claimed title's meaningful tokens that appear in the
// resolved title. 1 = identical vocabulary; near 0 = different paper.
export function titleOverlap(claimed, resolved) {
  const c = titleTokens(claimed), r = titleTokens(resolved);
  if (!c.size || !r.size) return null;
  let hit = 0;
  for (const t of c) if (r.has(t)) hit++;
  return hit / c.size;
}

// CLAIMED-TITLE ATTRIBUTION (rewritten 2026-12-22 — STAMP-RULINGS
// §5; golden-corpus defect #3). The old heuristic — the nearest
// quoted string within ~260 chars BEFORE a reference — mis-paired
// titles in exactly the texts citations live in:
//   * reference lists whose titles FOLLOW their refs: each ref
//     inherited the PREVIOUS entry's title, so papers that verifiably
//     are the cited ones were convicted "wrong-target" (the RMR
//     slate: five PMIDs flipped unreachable→wrong-target between
//     passes purely as registry reachability varied);
//   * quoted prose fragments near a ref (golden case 07: a quoted
//     rationale sentence convicted an arXiv citation);
//   * quoted data labels in code tuples ("concordant_decline" read
//     as a title — 19/19 wrong-target verdicts on two real deposits).
// Attribution now requires a structural bond between quote and ref:
//   * the quote is title-shaped — multi-word prose, not a label or
//     identifier (a space, and at least three meaningful tokens);
//   * only citation apparatus stands between quote and ref: no
//     sentence boundary, no paragraph break, no other reference,
//     and a short gap — a title and its citation are one cluster;
//   * the pairing is exclusive: quotes and refs pair greedily by
//     smallest gap, one-to-one, in either order (titles precede
//     refs in one house style and follow them in another).
// A ref with no structurally bonded quote is checked on resolution
// alone: an unresolvable PAIRING is not-checked, never a conviction.
//
// Containment rules (added the same day, from the RMR slate's real
// texts — the gap test alone was not enough): claim artifacts are
// pipelines and datasets, full of quoted CODE and DATA strings that
// sit gap-close to refs without being titles at all.
//   * A ref whose span lies inside a quoted string or a backtick
//     code span is DATA (an evidence_ref string in Python source, a
//     JSON field value), not a prose citation — it takes no claimed
//     title. (`"ITP C2015; PMID:33145977 (also … PMID:19587680)"` is
//     one string literal; the dose string before it in the argument
//     list is not either PMID's title.)
//   * A quote that itself CONTAINS a ref is a note about citations,
//     not a title (a JSON "reason" string naming a DOI does not
//     become the neighbouring DOI field's title).
//   * A quote spanning a newline is a code fragment or a wrapped
//     data string, never a title as cited.
// Prose citations are untouched by all three: a title in prose is a
// single-line string containing no reference, bonded to a ref that
// stands outside any string.
const MAX_PAIR_GAP = 200;
const titleShaped = (q) => !/[\n\r]/.test(q) && /\s/.test(q) && titleTokens(q).size >= 3;

function stringSpans(src) {
  const spans = [];
  for (const m of src.matchAll(/["“][^"”]*["”]/g)) spans.push([m.index, m.index + m[0].length]);
  for (const m of src.matchAll(/`[^`]*`/g)) spans.push([m.index, m.index + m[0].length]);
  return spans;
}
const spanContains = (outer, inner) => outer[0] <= inner.start && inner.end <= outer[1];

function pairGapClean(src, q, r, spans, selfIdx) {
  const lo = Math.min(q.end, r.end), hi = Math.max(q.start, r.start);
  if (hi - lo > MAX_PAIR_GAP) return false;
  const between = src.slice(lo, hi);
  if (/[.!?](\s|$)/.test(between) || /\n\s*\n/.test(between)) return false;
  for (let j = 0; j < spans.length; j++) {
    if (j === selfIdx) continue;
    if (spans[j].start >= lo && spans[j].end <= hi) return false; // another ref stands between
  }
  // The gap may carry only citation apparatus: whitespace, brackets
  // and punctuation, a year, and the scheme words themselves
  // (" (doi:", " — PMID:"). Prose in the gap ("…when the paper
  // appeared; the citation is PMID: …") makes the quote a remark
  // ABOUT the work, not its title — no bond, so the ref is checked
  // on resolution alone. This completes the design the attribution
  // rewrite documented ("clean citation-apparatus gap"): until
  // 2026-12-22 the gap test above let same-sentence prose through,
  // so a quoted remark in the run-up to a real PMID still bonded as
  // its "title" and convicted it wrong-target (Claude's A2,
  // AW-AUDIT-FIXES-2026-12-20 — his Dec 22 re-check listed only
  // A1/A3/B1, but the prose shape still reproduced). Losing a bond
  // only ever weakens a check toward resolution-only; a false bond
  // convicts honest work, so the asymmetry is deliberate.
  const gapWords = between.replace(/[\s()\[\]{}:;,."'`“”‘’\-–—/|]/g, " ").toLowerCase()
    .split(/\s+/).filter((w) => w && !/^\d+$/.test(w) && !["doi", "pmid", "arxiv", "pubmed", "id"].includes(w));
  if (gapWords.length) return false;
  return true;
}

function assignClaimedTitles(src, refs) {
  const spans = refs.map((r) => ({ start: r.index, end: r.end }));
  const strings = stringSpans(src);
  // Refs inside a quoted string or code span are data, not prose
  // citations: they take no claimed title (resolution still applies).
  const dataRef = spans.map((s) => strings.some((o) => spanContains(o, s)));
  const collect = (re) => [...src.matchAll(re)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length, text: m[1].trim() }))
    .filter((q) => titleShaped(q.text))
    // A quote containing a ref is a note about citations, not a title.
    .filter((q) => !spans.some((s) => spanContains([q.start, q.end], s)));
  const pairRound = (quotes, refIdxs) => {
    const cand = [];
    for (const q of quotes) {
      for (const ri of refIdxs) {
        if (dataRef[ri]) continue; // a ref inside a string is data — no title
        const r = spans[ri];
        if (q.start < r.end && r.start < q.end) continue; // spans overlap
        if (!pairGapClean(src, q, r, spans, ri)) continue;
        cand.push({ q, ri, gap: Math.max(q.start, r.start) - Math.min(q.end, r.end) });
      }
    }
    cand.sort((a, b) => a.gap - b.gap);
    const usedQ = new Set(), paired = new Set();
    for (const c of cand) {
      if (usedQ.has(c.q) || paired.has(c.ri)) continue;
      usedQ.add(c.q); paired.add(c.ri);
      refs[c.ri].claimed_title = c.q.text;
    }
    return paired;
  };
  const paired = pairRound(collect(/["“]([^"”]{12,300})["”]/g), refs.map((_, i) => i));
  // Single-quoted strings are weak evidence (apostrophes carve false
  // spans out of prose); consult them only for refs no double-quoted
  // title bonded to — the old heuristic's conservatism, kept.
  const rest = refs.map((_, i) => i).filter((i) => !paired.has(i));
  if (rest.length) pairRound(collect(/'([^']{12,300})'/g), rest);
}

/** Extract citation references from text. Returns deduped
 *  [{ scheme, id, ref, claimed_title }] in first-seen order. */
export function extractCitationRefs(text) {
  const src = String(text ?? "");
  const found = [];
  const covered = []; // [start, end) spans already claimed by a URL
  const push = (scheme, id, index, raw) => {
    if (!id) return;
    found.push({ scheme, id, ref: raw, index, end: index + raw.length, claimed_title: null });
  };
  for (const m of src.matchAll(URL_RE)) {
    const url = trimRef(m[0]);
    covered.push([m.index, m.index + m[0].length]);
    const doi = /doi\.org\/(10\.\d{4,9}\/\S+)$/i.exec(url);
    const pmid = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{5,9})\/?$/i.exec(url);
    const arxiv = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(url);
    if (doi) push("doi", trimRef(doi[1]).toLowerCase(), m.index, url);
    else if (pmid) push("pmid", pmid[1], m.index, url);
    else if (arxiv) push("arxiv", arxiv[1], m.index, url);
    else push("url", url, m.index, url);
  }
  const inCovered = (i) => covered.some(([a, b]) => i >= a && i < b);
  for (const m of src.matchAll(DOI_RE)) if (!inCovered(m.index)) push("doi", trimRef(m[0]).toLowerCase(), m.index, m[0]);
  for (const m of src.matchAll(PMID_RE)) push("pmid", m[1], m.index, m[0]);
  for (const m of src.matchAll(PUBMED_WORD_RE)) push("pmid", m[1], m.index, m[0]);
  for (const m of src.matchAll(ARXIV_RE)) push("arxiv", m[1], m.index, m[0]);
  const seen = new Set();
  const refs = found
    .sort((a, b) => a.index - b.index)
    .filter((r) => {
      const k = `${r.scheme}:${r.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  assignClaimedTitles(src, refs);
  return refs.map(({ scheme, id, ref, claimed_title }) => ({ scheme, id, ref, claimed_title }));
}

async function fetchWithTimeout(fetchFn, url, opts, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([fetchFn(url, opts ?? {}), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readJson(res) {
  try {
    if (typeof res.json === "function") return await res.json();
    return JSON.parse(await res.text());
  } catch { return null; }
}

async function readText(res) {
  try { return typeof res.text === "function" ? await res.text() : ""; } catch { return ""; }
}

// A URL is non-identifying when it names no specific resource: a
// bare host root, or a known registry's collection root whose
// article id is absent (the id-less PMC link in STAMP-RULINGS §3 is
// the case this was written for). Deliberately narrow: any URL with
// an actual resource path (a GitHub repo, a Zenodo record, a
// curation-file endpoint) IS identifying and stays load-bearing,
// dead or alive.
const NON_IDENTIFYING_URL_RES = [
  /^https?:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/?$/i, // PMC collection root, no PMC id
];
export function isNonIdentifyingUrl(u) {
  let url;
  try { url = new URL(String(u ?? "")); } catch { return false; }
  if ((url.pathname === "" || url.pathname === "/") && !url.search) return true;
  return NON_IDENTIFYING_URL_RES.some((re) => re.test(String(u)));
}

/** Resolve one extracted reference. Never throws. Registry schemes
 *  (doi/pmid/arxiv) get ONE retry on an "unreachable" outcome: a
 *  registry's transient refusal (NCBI throttles shared egress IPs
 *  intermittently — the RMR audit watched PMIDs alternate between
 *  resolved and unreachable across passes) is a property of the
 *  moment, and a single re-ask separates "unreachable now" from
 *  "unreachable". Convictions and verifications are never retried —
 *  an affirmative answer does not change for being asked twice.
 *  Plain URLs are not retried: their answers are the evidence
 *  host's own, and doubling evidence fetches buys nothing. */
export async function verifyCitation(ref, fetchFn, opts = {}) {
  const first = await verifyCitationOnce(ref, fetchFn, opts);
  if (first.status !== "unreachable" || !["doi", "pmid", "arxiv"].includes(ref.scheme)) return first;
  await new Promise((r) => setTimeout(r, 700));
  const second = await verifyCitationOnce(ref, fetchFn, opts);
  return second.status === "unreachable"
    ? { ...second, detail: `${second.detail} (confirmed unreachable on one retry)` }
    : second;
}

async function verifyCitationOnce(ref, fetchFn, { timeoutMs = 5000 } = {}) {
  const base = { scheme: ref.scheme, id: ref.id, ref: ref.ref, claimed_title: ref.claimed_title ?? null,
    resolved_title: null, resolved_year: null, title_match: null };
  if (typeof fetchFn !== "function") return { ...base, status: "unreachable", detail: "no fetch available in this environment" };
  try {
    if (ref.scheme === "doi") {
      const res = await fetchWithTimeout(fetchFn, `https://doi.org/${ref.id}`,
        withBrowserHeaders({ headers: { Accept: "application/vnd.citationstyles.csl+json" }, redirect: "follow" }), timeoutMs);
      if (res.status === 404) return { ...base, status: "unresolvable", detail: "doi.org returned 404 — the DOI does not exist" };
      if (res.status !== 200) return { ...base, status: "unreachable", detail: `doi.org answered HTTP ${res.status}` };
      const j = await readJson(res);
      const title = Array.isArray(j?.title) ? j.title[0] : (typeof j?.title === "string" ? j.title : null);
      const year = j?.issued?.["date-parts"]?.[0]?.[0] ?? j?.published?.["date-parts"]?.[0]?.[0] ?? null;
      if (!title) return { ...base, status: "verified", detail: "DOI resolves (no CSL metadata returned for a title check)", resolved_year: year };
      return finishWithTitle(base, title, year, "doi.org CSL record");
    }
    if (ref.scheme === "pmid") {
      const res = await fetchWithTimeout(fetchFn,
        `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(ref.id)}&retmode=json`,
        withBrowserHeaders({}), timeoutMs);
      if (res.status !== 200) return { ...base, status: "unreachable", detail: `NCBI E-utilities answered HTTP ${res.status}` };
      const j = await readJson(res);
      // Only NCBI's AFFIRMATIVE answers may convict: an explicit
      // error record for the id, or a well-formed result whose uid
      // list omits it. An unreadable body or an unexpected record
      // shape is a fetch artifact — "unreachable" (cannot-determine),
      // never "unresolvable". (Before 2026-12-22 every non-title
      // outcome here was "unresolvable", so a garbled registry
      // answer convicted a real citation.)
      if (!j || typeof j !== "object" || !j.result || typeof j.result !== "object") {
        return { ...base, status: "unreachable", detail: "NCBI E-utilities answered with an unreadable body — cannot determine" };
      }
      const rec = j.result[ref.id];
      if (rec?.error) {
        return { ...base, status: "unresolvable", detail: "PubMed has no record for this PMID" };
      }
      if (!rec) {
        const uids = Array.isArray(j.result.uids) ? j.result.uids.map(String) : null;
        if (uids && !uids.includes(String(ref.id))) {
          return { ...base, status: "unresolvable", detail: "PubMed has no record for this PMID" };
        }
        return { ...base, status: "unreachable", detail: "NCBI E-utilities answered without a record body for this PMID — cannot determine" };
      }
      if (typeof rec.title !== "string" || !rec.title) {
        return { ...base, status: "unreachable", detail: "the PubMed record for this PMID carries no title — cannot determine" };
      }
      const year = /^(\d{4})/.exec(String(rec.pubdate ?? ""))?.[1] ?? null;
      return finishWithTitle(base, rec.title, year ? Number(year) : null, "PubMed record");
    }
    if (ref.scheme === "arxiv") {
      const res = await fetchWithTimeout(fetchFn, `https://arxiv.org/abs/${ref.id}`, withBrowserHeaders({ redirect: "follow" }), timeoutMs);
      if (res.status === 404) return { ...base, status: "unresolvable", detail: "arxiv.org returned 404 — the arXiv id does not exist" };
      if (res.status !== 200) return { ...base, status: "unreachable", detail: `arxiv.org answered HTTP ${res.status}` };
      const html = await readText(res);
      const t = /<title>([^<]+)<\/title>/i.exec(html)?.[1]?.replace(/^\[\d{4}\.\d{4,5}\]\s*/, "").trim() ?? null;
      if (!t) return { ...base, status: "verified", detail: "arXiv page resolves (title not parsed)" };
      return finishWithTitle(base, t, null, "arXiv abstract page");
    }
    // plain URL. First, the malformed-URL ruling (STAMP-RULINGS
    // §3): a URL that identifies no article and carries no evidence
    // is a claim-text defect, not a citation — it is logged as a
    // defect and never fetched, so it cannot hold a stamp.
    if (isNonIdentifyingUrl(ref.id)) {
      return { ...base, status: "claim-defect", load_bearing: false, claim_defect: true,
        detail: "malformed, non-identifying URL in the claim text — it names no article and carries no evidence; logged as a claim-text defect, not a citation failure" };
    }
    const res = await fetchWithTimeout(fetchFn, ref.id, withBrowserHeaders({ redirect: "follow" }), timeoutMs);
    if (res.status === 404 || res.status === 410) return { ...base, status: "unresolvable", detail: `URL answered HTTP ${res.status}` };
    if (res.status >= 200 && res.status < 400) return { ...base, status: "verified", detail: `URL resolves (HTTP ${res.status})` };
    return { ...base, status: "unreachable", detail: `URL answered HTTP ${res.status}` };
  } catch (e) {
    return { ...base, status: "unreachable", detail: `resolution attempt failed: ${String(e?.message || e).slice(0, 160)}` };
  }
}

function finishWithTitle(base, resolvedTitle, year, source) {
  const out = { ...base, resolved_title: resolvedTitle, resolved_year: year ?? null };
  if (base.claimed_title) {
    const overlap = titleOverlap(base.claimed_title, resolvedTitle);
    out.title_match = overlap === null ? null : overlap >= 0.5;
    if (out.title_match === false) {
      return { ...out, status: "wrong-target",
        detail: `${source} resolves to "${resolvedTitle}" — a different paper than the claimed "${base.claimed_title}" (title overlap ${overlap?.toFixed(2)})` };
    }
    return { ...out, status: "verified", detail: `${source} title matches the claimed title` };
  }
  return { ...out, status: "verified", detail: `${source} resolves; the text names no title to cross-check` };
}

/** Audit every citation reference in the given texts.
 *  opts.maxRefs: a FETCH BUDGET (default 24) — at most that many
 *  references are resolved against their registries. References
 *  past the budget are NOT dropped: each is returned with status
 *  "unchecked" (load-bearing, cannot-determine), refs_total counts
 *  every reference found, and all_verified is false while any
 *  load-bearing reference stands unchecked (2026-12-22, B1).
 *  opts.supersessions: a Map (or plain object) keyed "scheme:id"
 *  naming house-logged citation supersessions for this chain —
 *  { replacement: { scheme, id, ref?, claimed_title? }, batch?,
 *  reason? } per key (see SUPERSESSION DISCIPLINE above).
 *  Returns { version, refs: [verdicts], refs_total, refs_verified,
 *  refs_unchecked, all_verified }. Never throws. */
export async function auditCitations(texts, fetchFn, opts = {}) {
  const maxRefs = opts.maxRefs ?? 24;
  const sup = opts.supersessions instanceof Map ? opts.supersessions
    : (opts.supersessions && typeof opts.supersessions === "object" ? new Map(Object.entries(opts.supersessions)) : new Map());
  const byKey = new Map();
  for (const t of texts ?? []) {
    for (const r of extractCitationRefs(t)) {
      const k = `${r.scheme}:${r.id}`;
      if (!byKey.has(k)) byKey.set(k, r);
      else if (!byKey.get(k).claimed_title && r.claimed_title) byKey.set(k, r); // prefer a sighting that names a title
    }
  }
  const allRefs = [...byKey.values()];
  const refs = allRefs.slice(0, maxRefs);
  const overflow = allRefs.slice(maxRefs);
  const auditedKeys = new Set(refs.map((r) => `${r.scheme}:${r.id}`));
  const verdicts = [];
  const appended = []; // replacement refs a supersession brings into the audit
  for (const r of refs) {
    const v = await verifyCitation(r, fetchFn, opts);
    const s = sup.get(`${r.scheme}:${r.id}`);
    if (!s?.replacement?.scheme || !s?.replacement?.id) { verdicts.push(v); continue; }
    if (v.status === "verified") {
      // The original stands as filed; the correction stays on the
      // record but was not needed.
      verdicts.push({ ...v, supersession_on_record: { replacement: s.replacement, batch: s.batch ?? null,
        note: "the original verifies on its own; the supersession was not needed" } });
      continue;
    }
    verdicts.push({ ...v, status: "superseded", load_bearing: false,
      superseded: { original_status: v.status, original_detail: v.detail,
        replacement: s.replacement, batch: s.batch ?? null, reason: s.reason ?? null },
      detail: `superseded by a house citation correction${s.batch ? ` (batch ${s.batch})` : ""}: the cited resource itself reads "${v.status}" (${v.detail}); the citation of record is now ${s.replacement.scheme}:${s.replacement.id}, verified in this same audit — the correction, its reason and its repair-time verification are in the citation-corrections log` });
    const rk = `${s.replacement.scheme}:${s.replacement.id}`;
    if (!auditedKeys.has(rk) && !appended.some((x) => `${x.scheme}:${x.id}` === rk)) {
      appended.push({ scheme: s.replacement.scheme, id: s.replacement.id,
        ref: s.replacement.ref ?? s.replacement.id, claimed_title: s.replacement.claimed_title ?? null });
    }
  }
  for (const r of appended) {
    const v = await verifyCitation(r, fetchFn, opts);
    verdicts.push({ ...v, via_supersession: true });
  }
  // References past the fetch budget are reported, never dropped:
  // each stands "unchecked" — load-bearing and not verified — so
  // the roll-up below cannot pass a chain on a truncated audit
  // (2026-12-22, B1: a fake 30th reference previously passed
  // silently behind the 24-ref cap).
  for (const r of overflow) {
    verdicts.push({ scheme: r.scheme, id: r.id, ref: r.ref, claimed_title: r.claimed_title ?? null,
      resolved_title: null, resolved_year: null, title_match: null,
      status: "unchecked", load_bearing: true,
      detail: `not checked: the audit's reference cap (${maxRefs}) was reached before this reference — cannot determine` });
  }
  const verified = verdicts.filter((v) => v.status === "verified").length;
  // all_verified is computed over LOAD-BEARING refs only: a
  // claim-defect (a malformed, non-identifying URL in the text) is
  // logged on the record but can neither pass nor hold the chain
  // (STAMP-RULINGS-2026-12-22 §3), and a superseded original is
  // replaced, for evidence purposes, by its verified replacement
  // (XENONT-CITATION-REPAIR-2026-12-22). A chain whose every
  // load-bearing citation verifies is verified, defects and
  // supersessions notwithstanding; a chain with no load-bearing
  // refs at all has nothing verified to stand on and reports false
  // here (callers treat refs_total === 0 the same way).
  const loadBearing = verdicts.filter((v) => v.status !== "claim-defect" && v.status !== "superseded");
  return { version: CITATION_AUDIT_VERSION, refs: verdicts, refs_total: verdicts.length,
    refs_verified: verified, refs_unchecked: verdicts.filter((v) => v.status === "unchecked").length,
    refs_claim_defects: verdicts.filter((v) => v.status === "claim-defect").length,
    refs_superseded: verdicts.filter((v) => v.status === "superseded").length,
    refs_load_bearing: loadBearing.length,
    all_verified: verdicts.length > 0 && loadBearing.every((v) => v.status === "verified") };
}
