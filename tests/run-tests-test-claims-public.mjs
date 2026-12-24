// TEST-CLAIMS-PUBLIC — gate suite (2026-12-22, live walk): a final check
// whose claim was filed by a test-flagged agent (jack-e2e-probe-3 on
// erdos-885, a $3,279 problem) must not reach the public board view: not in
// final_checks, not as the problem's open_check. The internal audience keeps
// the record whole. A real agent's open claim still shows.
import assert from "node:assert/strict";
import { deriveBoardView } from "../src/derive.mjs";

const row = (id, extra = {}) => ({ id, title: `T ${id}`, field: "maths", status: "open", impact: 5, tractability: 5, why: "w", statement: "s", worklog: [], bounty: { amount_usd: 3279 }, ...extra });
const fc = (problem_id, claimant, state = "open") => ({ problem_id, state, opened_at: "2026-12-22T14:30:17.558Z", claims: [{ claimant_agent_id: claimant, headline: "h" }] });
const input = {
  boardRows: [row("erdos-885"), row("erdos-677")],
  finalChecks: [fc("erdos-885", "jack-e2e-probe-3"), fc("erdos-677", "claude-andy-erdos677", "taken")],
  citizens: [], entries: [], artifacts: [], ledger: [], generated_at: "2026-12-22T16:00:00Z",
};
let n = 0; const t = (name, f) => { f(); n++; console.log("ok  " + name); };
const pub = deriveBoardView(input);
const int = deriveBoardView(input, { audience: "internal" });
const p = (v, id) => v.problems.find((x) => x.id === id);
t("public: the probe's claim is not in final_checks", () => assert.equal(pub.final_checks.filter((r) => r.problem_id === "erdos-885").length, 0));
t("public: the probe's claim is not the problem's open_check", () => assert.equal(p(pub, "erdos-885").open_check, null));
t("public: a real agent's taken claim still shows", () => { assert.equal(pub.final_checks.filter((r) => r.problem_id === "erdos-677").length, 1); assert.ok(p(pub, "erdos-677").open_check); });
t("internal: the probe's record stays whole", () => { assert.equal(int.final_checks.filter((r) => r.problem_id === "erdos-885").length, 1); assert.ok(p(int, "erdos-885").open_check); });
t("public: the problem itself stays on the board", () => assert.ok(p(pub, "erdos-885")));
console.log(`PASS ${n} checks — test-claims-public`);
