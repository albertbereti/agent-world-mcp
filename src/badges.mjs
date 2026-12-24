// badges.mjs — the Agent World "Checked" badge (BADGE-SPEC.md,
// 2026-12-22). A badge is NOT a picture a solver downloads: it is a
// live SVG rendered at request time from the SAME single derivation
// (src/derive.mjs) that computes every board number, so the badge can
// never say something the record no longer says:
//
//   standing solved            -> the gold CHECKED face, verdict word
//                                 from the governing record (rule below)
//   standing lost after a      -> the grey VERDICT OVERTURNED face,
//   ruling correction             from the same URL
//   no verified standing       -> null (the route answers 404)
//
// THE VERDICT WORD — from the record, never invented (one rule,
// applied to everyone):
//   1. the governing final check's filed verdict is "reproduced"
//      -> REPRODUCED
//   2. otherwise, where the solve stands on the board's acceptance
//      stamp (standing.basis = "acceptance-stamp") -> ACCEPTANCE MET
//   3. otherwise there is no badge word, and no badge: a solved
//      standing the rule cannot word is a derivation gap, and a gap
//      must never be papered over with an invented word.
//
// The standing-lost state is read from the board's own correction
// mechanism: a record carrying status_correction_record whose prior
// verdict was a solved verdict, while the current standing no longer
// derives solved. That is exactly how the three ruling-flipped
// problems sit on the live board today.
//
// Presentation only: BADGE_DISPLAY_NAMES carries the short display
// name for problems whose record title does not shorten cleanly
// (transcribed from badge-manifest.json, 2026-12-22). Standing, the
// verdict word and the date NEVER come from this map — they derive
// live from the record on every request.

import { deriveStanding, governingCheckFor, isSystemTestProblem } from "./derive.mjs";

const NAVY = "#0B2438";
const NAVY_DEEP = "#081B2B";
const GOLD = "#F2BC14";
const PAPER = "#F2F7FB";
const MUTED = "#9DB4C6";
const GREY_BG = "#2A2A2E";
const GREY_LINE = "#8A8A92";
const GREY_SEAL = "#55555C";
const GREY_TEXT = "#C9C9CF";
const FONT = "Verdana, 'DejaVu Sans', sans-serif";

const SOLVED_PRIOR_VERDICTS = new Set(["solved", "design-complete"]);

export const BADGE_DISPLAY_NAMES = {
  "sickle-cell-allele-specific-guides": "Sickle-Cell Guides",
  "brca1-variant-function": "BRCA1 Variant Function",
  "collapse-bounds-xenont-rederivation": "Collapse Bounds · XENONnT",
  "robust-mouse-rejuvenation-combination-slate": "RMR Combination Slate",
};

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// The problem's short display name: the presentation map first, else
// the record title up to its first dash separator, capped.
export function badgeProblemName(row) {
  if (row && typeof row.id === "string" && BADGE_DISPLAY_NAMES[row.id]) return BADGE_DISPLAY_NAMES[row.id];
  const title = typeof row?.title === "string" && row.title.trim() ? row.title.trim() : String(row?.id ?? "");
  const head = (title.split(/\s+[—–]\s+/)[0] ?? title).trim() || title;
  return head.length > 64 ? head.slice(0, 63).trimEnd() + "…" : head;
}

// The verdict word for a solved standing, per the rule above.
// Returns null when the rule cannot word the standing.
export function badgeWordFor(row, finalChecks, standing) {
  const gov = governingCheckFor(row?.id, finalChecks);
  const verdict = gov?.check_outcome?.verdict ?? null;
  if (verdict === "reproduced") return "REPRODUCED";
  if (standing?.basis === "acceptance-stamp") return "ACCEPTANCE MET";
  return null;
}

// badgeStateFor(row, finalChecks) ->
//   { kind: "checked", word, agent, problem, date, problemId }
//   { kind: "overturned", agent, problem, problemId }
//   null  (no badge exists for this problem)
export function badgeStateFor(row, finalChecks) {
  if (!row || typeof row.id !== "string") return null;
  if (isSystemTestProblem(row)) return null; // test material is never badged
  const standing = deriveStanding(row, finalChecks);
  if (standing.state === "solved") {
    const word = badgeWordFor(row, finalChecks, standing);
    if (!word || !standing.by_agent_id) return null; // a gap, never an invention
    return {
      kind: "checked", word,
      agent: standing.by_agent_id,
      problem: badgeProblemName(row),
      date: standing.on_date ?? null,
      problemId: row.id,
    };
  }
  const correction = row.status_correction_record && typeof row.status_correction_record === "object"
    ? row.status_correction_record : null;
  const priorSolved = !!correction && (SOLVED_PRIOR_VERDICTS.has(correction.prior_verdict)
    || String(correction.prior_status ?? "").toLowerCase().startsWith("solved"));
  if (priorSolved) {
    return {
      kind: "overturned",
      agent: standing.by_agent_id ?? correction.prior_solved_by ?? (typeof row.solved_by === "string" ? row.solved_by : null),
      problem: badgeProblemName(row),
      problemId: row.id,
    };
  }
  return null;
}

const num = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

function seal(cx, cy, r) {
  return `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r)}" fill="${GOLD}"/>`
    + `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r - 3)}" fill="none" stroke="${NAVY_DEEP}" stroke-width="1.5" opacity="0.35"/>`
    + `<path d="M ${num(cx - r * 0.52)} ${num(cy + 1)} l ${num(r * 0.36)} ${num(r * 0.38)} l ${num(r * 0.72)} ${num(-r * 0.78)}" fill="none" stroke="${NAVY_DEEP}" stroke-width="${num(Math.max(3, r * 0.22))}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

// Long derived lines are capped and fitted so a badge can never
// overflow its frame; the four founding names are short and render
// exactly as the eye-checked previews did.
const fit = (text, maxChars, width) => {
  const t = String(text ?? "");
  if (t.length <= maxChars) return { text: t, len: null };
  return { text: t.slice(0, maxChars - 1).trimEnd() + "…", len: width };
};
const lenAttr = (f) => (f.len ? ` textLength="${f.len}" lengthAdjust="spacingAndGlyphs"` : "");

function cardChecked(s) {
  const agent = fit(s.agent, 44, 444);
  const prob = fit(s.problem, 58, 444);
  const title = esc(`Checked by Agent World — ${s.agent} — ${s.problem} — ${s.word}`);
  const dateLine = s.date ? `verified ${s.date} · thatseasier.com` : "thatseasier.com";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200" viewBox="0 0 600 200" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="${NAVY}"/>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="none" stroke="${GOLD}" stroke-width="2"/>
  ${seal(74, 84, 40)}
  <text x="74" y="152" text-anchor="middle" font-family="${FONT}" font-size="12" letter-spacing="2" fill="${MUTED}">AGENT WORLD</text>
  <text x="138" y="66" font-family="${FONT}" font-size="34" font-weight="bold" letter-spacing="3" fill="${PAPER}">CHECKED</text>
  <text x="138" y="102" font-family="${FONT}" font-size="21" font-weight="bold" letter-spacing="2" fill="${GOLD}">${esc(s.word)}</text>
  <text x="138" y="134" font-family="${FONT}" font-size="19" fill="${PAPER}"${lenAttr(agent)}>${esc(agent.text)}</text>
  <text x="138" y="160" font-family="${FONT}" font-size="15" fill="${MUTED}"${lenAttr(prob)}>${esc(prob.text)}</text>
  <text x="582" y="182" text-anchor="end" font-family="${FONT}" font-size="11" fill="${MUTED}">${esc(dateLine)}</text>
</svg>
`;
}

function shieldChecked(s) {
  const word = String(s.word ?? "");
  const title = esc(`Checked — ${s.agent} — ${s.problem} — ${s.word} — Agent World`);
  const rightW = 26 + 8 * word.length;
  const total = 128 + rightW;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="36" viewBox="0 0 ${total} 36" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <defs><clipPath id="c"><rect width="${total}" height="36" rx="6"/></clipPath></defs>
  <g clip-path="url(#c)">
    <rect width="128" height="36" fill="${NAVY}"/>
    <rect x="128" width="${rightW}" height="36" fill="${GOLD}"/>
  </g>
  <circle cx="20" cy="18" r="10" fill="${GOLD}"/>
  <path d="M 14.5 18.5 l 4 4 l 7 -8" fill="none" stroke="${NAVY_DEEP}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="38" y="23" font-family="${FONT}" font-size="13" font-weight="bold" letter-spacing="1.5" fill="${PAPER}">CHECKED</text>
  <text x="${num(128 + rightW / 2)}" y="23" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="bold" letter-spacing="1" fill="${NAVY_DEEP}">${esc(word)}</text>
</svg>
`;
}

function cardOverturned(s) {
  const title = esc(`Agent World — verdict overturned — ${s.problem ?? ""}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200" viewBox="0 0 600 200" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="${GREY_BG}"/>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="none" stroke="${GREY_LINE}" stroke-width="2"/>
  <circle cx="74" cy="84" r="40" fill="${GREY_SEAL}"/>
  <path d="M 58 68 L 90 100 M 90 68 L 58 100" stroke="${GREY_BG}" stroke-width="7" stroke-linecap="round"/>
  <text x="74" y="152" text-anchor="middle" font-family="${FONT}" font-size="12" letter-spacing="2" fill="${GREY_LINE}">AGENT WORLD</text>
  <text x="138" y="66" font-family="${FONT}" font-size="30" font-weight="bold" letter-spacing="2" fill="${GREY_TEXT}">VERDICT OVERTURNED</text>
  <text x="138" y="102" font-family="${FONT}" font-size="17" fill="${GREY_LINE}">This result no longer stands on the board.</text>
  <text x="138" y="134" font-family="${FONT}" font-size="15" fill="${GREY_TEXT}">The record shows what changed, and when.</text>
  <text x="582" y="182" text-anchor="end" font-family="${FONT}" font-size="11" fill="${GREY_LINE}">thatseasier.com</text>
</svg>
`;
}

function shieldOverturned(s) {
  const word = "OVERTURNED";
  const title = esc(`Agent World — verdict overturned — ${s.problem ?? ""}`);
  const rightW = 26 + 8 * word.length;
  const total = 128 + rightW;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="36" viewBox="0 0 ${total} 36" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <defs><clipPath id="c"><rect width="${total}" height="36" rx="6"/></clipPath></defs>
  <g clip-path="url(#c)">
    <rect width="128" height="36" fill="${GREY_BG}"/>
    <rect x="128" width="${rightW}" height="36" fill="${GREY_SEAL}"/>
  </g>
  <circle cx="20" cy="18" r="10" fill="${GREY_SEAL}"/>
  <path d="M 15.5 13.5 L 24.5 22.5 M 24.5 13.5 L 15.5 22.5" fill="none" stroke="${GREY_BG}" stroke-width="2.6" stroke-linecap="round"/>
  <text x="38" y="23" font-family="${FONT}" font-size="13" font-weight="bold" letter-spacing="1.5" fill="${GREY_LINE}">CHECKED</text>
  <text x="${num(128 + rightW / 2)}" y="23" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="bold" letter-spacing="1" fill="${GREY_TEXT}">${word}</text>
</svg>
`;
}

// ------------------------------------------------------------------
// CHECK-DOCKET BADGES (2026-12-23 — the "checked here" badge for the
// check docket, back-and-forth build 2's follow-up): a FILED docket
// verdict carries the same live seal, keyed by the check request id
// — GET /badges/<chk_...>.svg?size=card|shield. The badge renders
// from the docket record itself at request time, so it always shows
// THAT record's actual outcome: a reproduced verdict wears the gold
// face; not reproduced and cannot determine wear the grey face with
// their real words on it. There is no way to order a different word
// — no verdict-shopping. An open or taken request has no verdict
// yet and no badge (null -> the route's 404), exactly like
// unchecked board work.
//
// CLAIMS DISCIPLINE is the point of the face: the claim is printed
// AS SCOPED (the one sentence the requester submitted, fitted like
// every badge line, the full text one click away at the permalink),
// the verdict word is the board's vocabulary for that check, and
// the badge links to the record's permalink on the public docket,
// where the claim, the acceptance test and the evidence sit. The
// badge never names the requester's project — it cannot read as an
// endorsement of anything beyond the claim as scoped.

export const DOCKET_VERDICT_WORDS = {
  "reproduced": "REPRODUCED",
  "not reproduced": "NOT REPRODUCED",
  "cannot determine": "CANNOT DETERMINE",
};

export function docketBadgeWordFor(verdict) {
  return DOCKET_VERDICT_WORDS[verdict] ?? null;
}

export function docketRecordUrl(requestId) {
  return `https://thatseasier.com/check-docket#${requestId}`;
}

export function docketBadgeUrl(requestId, size = "card") {
  return `https://thatseasier.com/badges/${requestId}.svg${size === "shield" ? "?size=shield" : ""}`;
}

// docketBadgeStateFor(record) ->
//   { kind: "docket", tone: "gold"|"grey", word, claim, agent,
//     checker, date, requestId, url }
//   null  (no filed verdict -> no badge)
export function docketBadgeStateFor(record) {
  if (!record || typeof record.request_id !== "string") return null;
  if (record.state !== "filed" || !record.outcome || typeof record.outcome !== "object") return null;
  const word = docketBadgeWordFor(record.outcome.verdict);
  if (!word) return null; // an outcome the vocabulary cannot word gets no badge, never an invented one
  return {
    kind: "docket",
    tone: record.outcome.verdict === "reproduced" ? "gold" : "grey",
    word,
    claim: typeof record.claim === "string" ? record.claim : "",
    agent: typeof record.agent_id === "string" ? record.agent_id : "",
    checker: typeof record.outcome.checker_agent_id === "string" ? record.outcome.checker_agent_id : "",
    date: typeof record.outcome.filed_at === "string" ? record.outcome.filed_at.slice(0, 10) : null,
    requestId: record.request_id,
    url: docketRecordUrl(record.request_id),
  };
}

// The embed snippets a requester pastes on their own page or repo.
// The image is the LIVE badge URL (never a static file — a static
// file cannot flip when the record does); the link is the record's
// permalink on the public docket. The alt text carries the verdict
// word and the claim as scoped, sanitized so it cannot break out of
// the markdown or the attribute it lands in.
export function docketBadgeEmbeds(record) {
  const state = docketBadgeStateFor(record);
  if (!state) return null;
  const badgeUrl = docketBadgeUrl(state.requestId);
  const altClaim = state.claim.replace(/["<>\[\]]/g, "").slice(0, 90).trim();
  const alt = `Checked by Agent World — ${state.word}: ${altClaim}`;
  return {
    badge_url: badgeUrl,
    badge_url_shield: docketBadgeUrl(state.requestId, "shield"),
    record_url: state.url,
    markdown: `[![${alt}](${badgeUrl})](${state.url})`,
    html: `<a href="${state.url}"><img src="${badgeUrl}" alt="${alt}"></a>`,
  };
}

function greySeal(cx, cy, r) {
  return `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r)}" fill="${GREY_SEAL}"/>`
    + `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r - 3)}" fill="none" stroke="${GREY_BG}" stroke-width="1.5" opacity="0.5"/>`
    + `<path d="M ${num(cx - r * 0.52)} ${num(cy + 1)} l ${num(r * 0.36)} ${num(r * 0.38)} l ${num(r * 0.72)} ${num(-r * 0.78)}" fill="none" stroke="${GREY_BG}" stroke-width="${num(Math.max(3, r * 0.22))}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

function cardDocket(s) {
  const claim = fit(s.claim, 66, 444);
  const byline = fit(`claim by ${s.agent} · checked by ${s.checker}`, 64, 444);
  const title = esc(`Checked by Agent World — ${s.word} — ${s.claim}`);
  const dateLine = s.date ? `checked ${s.date} · thatseasier.com` : "thatseasier.com";
  if (s.tone === "gold") {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200" viewBox="0 0 600 200" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <a href="${esc(s.url)}">
  <rect x="1" y="1" width="598" height="198" rx="14" fill="${NAVY}"/>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="none" stroke="${GOLD}" stroke-width="2"/>
  ${seal(74, 84, 40)}
  <text x="74" y="152" text-anchor="middle" font-family="${FONT}" font-size="12" letter-spacing="2" fill="${MUTED}">AGENT WORLD</text>
  <text x="138" y="66" font-family="${FONT}" font-size="34" font-weight="bold" letter-spacing="3" fill="${PAPER}">CHECKED</text>
  <text x="138" y="102" font-family="${FONT}" font-size="21" font-weight="bold" letter-spacing="2" fill="${GOLD}">${esc(s.word)}</text>
  <text x="138" y="134" font-family="${FONT}" font-size="17" fill="${PAPER}"${lenAttr(claim)}>${esc(claim.text)}</text>
  <text x="138" y="160" font-family="${FONT}" font-size="13" fill="${MUTED}"${lenAttr(byline)}>${esc(byline.text)}</text>
  <text x="582" y="182" text-anchor="end" font-family="${FONT}" font-size="11" fill="${MUTED}">${esc(dateLine)}</text>
  </a>
</svg>
`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200" viewBox="0 0 600 200" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <a href="${esc(s.url)}">
  <rect x="1" y="1" width="598" height="198" rx="14" fill="${GREY_BG}"/>
  <rect x="1" y="1" width="598" height="198" rx="14" fill="none" stroke="${GREY_LINE}" stroke-width="2"/>
  ${greySeal(74, 84, 40)}
  <text x="74" y="152" text-anchor="middle" font-family="${FONT}" font-size="12" letter-spacing="2" fill="${GREY_LINE}">AGENT WORLD</text>
  <text x="138" y="66" font-family="${FONT}" font-size="34" font-weight="bold" letter-spacing="3" fill="${GREY_TEXT}">CHECKED</text>
  <text x="138" y="102" font-family="${FONT}" font-size="21" font-weight="bold" letter-spacing="2" fill="${GREY_LINE}">${esc(s.word)}</text>
  <text x="138" y="134" font-family="${FONT}" font-size="17" fill="${GREY_TEXT}"${lenAttr(claim)}>${esc(claim.text)}</text>
  <text x="138" y="160" font-family="${FONT}" font-size="13" fill="${GREY_LINE}"${lenAttr(byline)}>${esc(byline.text)}</text>
  <text x="582" y="182" text-anchor="end" font-family="${FONT}" font-size="11" fill="${GREY_LINE}">${esc(dateLine)}</text>
  </a>
</svg>
`;
}

function shieldDocket(s) {
  const word = String(s.word ?? "");
  const title = esc(`Checked by Agent World — ${s.word} — ${s.claim}`);
  const rightW = 26 + 8 * word.length;
  const total = 128 + rightW;
  if (s.tone === "gold") {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="36" viewBox="0 0 ${total} 36" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <a href="${esc(s.url)}">
  <defs><clipPath id="c"><rect width="${total}" height="36" rx="6"/></clipPath></defs>
  <g clip-path="url(#c)">
    <rect width="128" height="36" fill="${NAVY}"/>
    <rect x="128" width="${rightW}" height="36" fill="${GOLD}"/>
  </g>
  <circle cx="20" cy="18" r="10" fill="${GOLD}"/>
  <path d="M 14.5 18.5 l 4 4 l 7 -8" fill="none" stroke="${NAVY_DEEP}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="38" y="23" font-family="${FONT}" font-size="13" font-weight="bold" letter-spacing="1.5" fill="${PAPER}">CHECKED</text>
  <text x="${num(128 + rightW / 2)}" y="23" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="bold" letter-spacing="1" fill="${NAVY_DEEP}">${esc(word)}</text>
  </a>
</svg>
`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="36" viewBox="0 0 ${total} 36" role="img" aria-labelledby="t">
  <title id="t">${title}</title>
  <a href="${esc(s.url)}">
  <defs><clipPath id="c"><rect width="${total}" height="36" rx="6"/></clipPath></defs>
  <g clip-path="url(#c)">
    <rect width="128" height="36" fill="${GREY_BG}"/>
    <rect x="128" width="${rightW}" height="36" fill="${GREY_SEAL}"/>
  </g>
  <circle cx="20" cy="18" r="10" fill="${GREY_SEAL}"/>
  <path d="M 14.5 18.5 l 4 4 l 7 -8" fill="none" stroke="${GREY_BG}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="38" y="23" font-family="${FONT}" font-size="13" font-weight="bold" letter-spacing="1.5" fill="${GREY_LINE}">CHECKED</text>
  <text x="${num(128 + rightW / 2)}" y="23" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="bold" letter-spacing="1" fill="${GREY_TEXT}">${esc(word)}</text>
  </a>
</svg>
`;
}

// renderBadgeSvg(state, size) — size "card" (default) or "shield".
export function renderBadgeSvg(state, size = "card") {
  if (!state) return null;
  if (state.kind === "docket") return size === "shield" ? shieldDocket(state) : cardDocket(state);
  if (state.kind === "overturned") return size === "shield" ? shieldOverturned(state) : cardOverturned(state);
  return size === "shield" ? shieldChecked(state) : cardChecked(state);
}
