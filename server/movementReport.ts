// Runs report-engine/movement_total.py: adds one church to a cycle's running total, or makes the cycle's PDFs.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ResponseRow } from "@shared/schema";
import { resolveModuleDir } from "./paths";
import { toReportRow } from "./pdfReport";
import { persistReportPdf } from "./reportStorage";

const moduleDir = resolveModuleDir(
  typeof import.meta !== "undefined" ? import.meta.url : undefined,
  typeof __dirname !== "undefined" ? __dirname : undefined,
);
const ENGINE = path.resolve(moduleDir, "report-engine");

function run(payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", ["movement_total.py"], { cwd: ENGINE, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timeout = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("The movement report timed out")); }, 180_000);
    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-20_000); });
    proc.once("error", (error) => { clearTimeout(timeout); reject(error); });
    proc.once("close", (code) => {
      clearTimeout(timeout);
      try {
        const result = JSON.parse(stdout.trim().split("\n").pop() ?? "");
        if (code !== 0 || !result.ok) throw new Error(result.error || `Movement report exited ${code}`);
        resolve(result);
      } catch (error) { reject(error instanceof SyntaxError ? new Error(stderr.slice(-500) || "Movement report failed") : error); }
    });
    proc.stdin.on("error", (error) => { clearTimeout(timeout); proc.kill("SIGKILL"); reject(error); });
    proc.stdin.end(JSON.stringify(payload));
  });
}

export async function addToRunningTotal(total: unknown, churchName: string, rows: ResponseRow[]): Promise<unknown> {
  return (await run({ action: "add", total: total ?? null, church_name: churchName, rows: rows.map(toReportRow) })).total;
}

const usDate = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return `${m}/${d}/${y}`; };
export async function saveMovementReports(cycle: { id: string; starts_on: string; ends_on: string; running_total: unknown }, movementName: string, today: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "jj-movement-"));
  try {
    const out = Object.fromEntries((["report", "review", "facilitator", "themes"] as const).map((k) => [`${k}_out`, path.join(dir, `${k}.pdf`)]));
    await run({ action: "report", total: cycle.running_total, movement_name: movementName, report_date: usDate(today), survey_period: `${usDate(cycle.starts_on)} - ${usDate(cycle.ends_on)}`, ...out });
    const saved: Record<string, string> = {};
    for (const kind of ["report", "review", "facilitator", "themes"]) {
      const r = await persistReportPdf(cycle.id, out[`${kind}_out`], `movement-${cycle.id}-${kind}.pdf`);
      if (!r.ok) throw new Error(r.error);
      saved[kind] = r.storageKey;
    }
    return saved;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
