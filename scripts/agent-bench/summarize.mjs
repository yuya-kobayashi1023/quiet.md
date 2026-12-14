// usage: node scripts/agent-bench/summarize.mjs <results-dir> [json]
import fs from "node:fs"; import path from "node:path";
const dir = process.argv[2];
const rows = [];
for (const id of fs.readdirSync(dir).sort()) {
  const d = path.join(dir, id); let r;
  try { r = JSON.parse(fs.readFileSync(path.join(d, "result.json"), "utf8")); } catch { rows.push({ id, err: "no result" }); continue; }
  const u = r.usage ?? {};
  const rd = (f) => { try { return fs.readFileSync(path.join(d, f), "utf8").trim(); } catch { return ""; } };
  const diff = rd("diff.patch");
  rows.push({ id, turns: r.num_turns, in: u.input_tokens, cr: u.cache_read_input_tokens, cc: u.cache_creation_input_tokens, out: u.output_tokens,
    total: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
    cost: +(r.total_cost_usd ?? 0).toFixed(4), sec: +((r.duration_ms ?? 0) / 1000).toFixed(0), check: rd("check_rc.txt"),
    files: [...diff.matchAll(/^\+\+\+ b\/(.*)$/gm)].map((m) => m[1]).join(" "), isErr: r.is_error });
}
if (process.argv[3] === "json") console.log(JSON.stringify(rows, null, 1)); else console.table(rows);
