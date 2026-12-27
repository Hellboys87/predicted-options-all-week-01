// Sandbox entrypoint for predicted-options-all-week-01.
//
// The make.fun grader runs this file; its only job is to surface the
// PREDICTED.json receipt (created at bind time, committed to the repo)
// into the output directory so the platform can match this entry to the
// predicted.gg agent that traded the race. The live trading bot is
// bot.mjs, run separately by the operator during the race window.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const source = join(botDir, "PREDICTED.json");
const target = join(outDir, "PREDICTED.json");

if (!existsSync(source)) {
  console.error(
    `PREDICTED.json not found at ${source}. ` +
      "The bind step (bind.mjs, run once by the operator) must create it " +
      "and it must be committed to the repo before submission.",
  );
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
copyFileSync(source, target);
console.log(`Copied ${source} -> ${target}`);
