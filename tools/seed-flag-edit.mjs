// seed-flag-edit.mjs — one-shot anchored edit of src/data.mjs:
// add "system_test": true to the three live test-problem seed
// records (canary display fix, 2026-12-22, Step A seed half).
// Aborts WITHOUT writing unless every anchor matches exactly once.
import { readFileSync, writeFileSync } from "node:fs";

const path = new URL("../src/data.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const IDS = [
  "community-system-canary-automated-end-to-end-stacking-test-i26t",
  "community-system-canary-automated-end-to-end-stacking-test-21nk",
  "community-system-test-intake-adoption-check-not-a-research-mgcd",
];
let s = readFileSync(path, "utf8");
for (const id of IDS) {
  const anchor = `"id": "${id}",\n        "title":`;
  const first = s.indexOf(anchor);
  if (first === -1 || s.indexOf(anchor, first + 1) !== -1) {
    console.error(`ABORT: anchor for ${id} found ${first === -1 ? 0 : "more than once"}`); process.exit(1);
  }
  const insertAt = first + `"id": "${id}",`.length;
  if (s.slice(insertAt, insertAt + 40).includes("system_test")) { console.error(`ABORT: ${id} already flagged`); process.exit(1); }
  s = s.slice(0, insertAt) + `\n        "system_test": true,` + s.slice(insertAt);
  console.log(`flagged seed record: ${id}`);
}
writeFileSync(path, s);
console.log("data.mjs written");
