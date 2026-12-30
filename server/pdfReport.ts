import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { resolveModuleDir } from "./paths";
import { ITEM_CODES, type ResponseRow } from "@shared/schema";
import { persistReportPdf } from "./reportStorage";
import { classifyStoredResponse } from "@shared/shortForm";
import { ethnicityLabels } from "@shared/demographicPolicy";
import { parseChildren } from "@shared/reportMetrics";

// See server/paths.ts for why this can't just be `fileURLToPath(import.meta.url)`
// (breaks once script/build.ts bundles this file to CommonJS for production).
const moduleDir = resolveModuleDir(
  typeof import.meta !== "undefined" ? import.meta.url : undefined,
  typeof __dirname !== "undefined" ? __dirname : undefined,
);

const REPORT_ENGINE_DIR = path.resolve(moduleDir, "report-engine");
const REPORTS_DIR = path.resolve(moduleDir, "..", "generated-reports");

export function toReportRow(row: ResponseRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const code of ITEM_CODES) {
    const v = (row as any)[code];
    if (typeof v === "number") out[code] = v;
  }
  out.journey_pre = row.journeyPre;
  out.journey_post = row.journeyPost;
  out.spiritual_change = row.spiritualChange;
  out.gender = row.gender;
  out.age_group = row.ageGroup;
  out.relationship_status = row.relationshipStatus;
  out.attendance_frequency = row.attendanceFrequency;
  out.tenure = row.tenure;
  out.small_group_frequency = row.smallGroupFrequency;
  out.volunteer_frequency = row.volunteerFrequency;
  out.children_in_household = parseChildren(row.childrenInHousehold);
  out.race_ethnicity = ethnicityLabels(row.raceEthnicity);
  out.comment_text = row.commentText;
  // Read only by the Survey Review engine (Core Leaders Review and the final
  // leaders-and-congregation comparison); never shown per respondent.
  out.core_leader = row.isCoreLeader === true;
  // Read only for the campus profiles in a multi-site Facilitator's Report.
  if (row.campusId) out.campus_id = row.campusId;
  return out;
}

function formatDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

export interface GenerateReportParams {
  waveId: string;
  churchName: string;
  waveLabel: string;
  waveCreatedAt: Date | string | number;
  rows: ResponseRow[];
}

export interface GenerateReportResult {
  ok: boolean;
  /** Durable Supabase Storage object key (e.g. "<waveId>.pdf"), set only when persistence succeeded. */
  storageKey?: string;
  /** Durable Supabase Storage object key for the separate Comments Report (e.g. "<waveId>-comments.pdf"), set only when the wave had written comments and persistence succeeded. */
  commentsStorageKey?: string;
  error?: string;
}

/**
 * Invokes the Python "Our Journey with Jesus" report engine as a subprocess,
 * then uploads the resulting PDF to Supabase Storage so it survives future
 * deploys (the local disk it's written to is ephemeral on Render). Must be
 * called with the raw response rows BEFORE they are purged from the
 * database, since this is the only remaining opportunity to render the
 * 38-page full church PDF report.
 */
export function generateChurchReportPdf(params: GenerateReportParams): Promise<GenerateReportResult> {
  return new Promise((resolve) => {
    mkdirSync(REPORTS_DIR, { recursive: true });
    const outPath = path.join(REPORTS_DIR, `${params.waveId}.pdf`);
    const commentsOutPath = path.join(REPORTS_DIR, `${params.waveId}-comments.pdf`);

    const opened = new Date(params.waveCreatedAt);
    const now = new Date();
    // Every church receives the full report. Short-form answers sit in each
    // person's final-stage column; unasked statements are left blank.
    const payload = {
      church_name: params.churchName,
      report_date: formatDate(now),
      survey_period: `${formatDate(opened)} - ${formatDate(now)}`,
      out_path: outPath,
      comments_out_path: commentsOutPath,
      rows: params.rows.filter(row => classifyStoredResponse(row) !== "incomplete").map(toReportRow),
      had_comments: params.rows.some(row => row.commentText?.trim()),
    };

    const proc = spawn("python3", ["generate_report.py"], {
      cwd: REPORT_ENGINE_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("close", async (code) => {
      if (code !== 0) {
        resolve({ ok: false, error: stderr || stdout || `Python process exited with code ${code}` });
        return;
      }
      const lastLine = stdout.trim().split("\n").pop() ?? "";
      try {
        const parsed = JSON.parse(lastLine);
        if (!parsed.ok) {
          resolve({ ok: false, error: parsed.error || "Unknown report generation error" });
          return;
        }
        const uploaded = await persistReportPdf(params.waveId, parsed.out_path);
        if (!uploaded.ok) {
          console.error("Report PDF generated but failed to persist to storage for wave", params.waveId, uploaded.error);
          resolve({ ok: false, error: uploaded.error });
          return;
        }

        let commentsStorageKey: string | undefined;
        if (parsed.comments_out_path) {
          const uploadedComments = await persistReportPdf(
            params.waveId,
            parsed.comments_out_path,
            `${params.waveId}-comments.pdf`,
          );
          if (uploadedComments.ok) {
            commentsStorageKey = uploadedComments.storageKey;
          } else {
            console.error("Comments report PDF generated but failed to persist to storage for wave", params.waveId, uploadedComments.error);
            resolve({ ok: false, error: uploadedComments.error });
            return;
          }
        }
        if (params.rows.some(row => row.commentText?.trim()) && !commentsStorageKey) {
          resolve({ ok: false, error: "Written comments exist but the comments report was not generated and saved" });
          return;
        }

        resolve({ ok: true, storageKey: uploaded.storageKey, commentsStorageKey });
      } catch (error) {
        resolve({ ok: false, error: `Report generation or storage failed: ${String(error)}` });
      }
    });

    proc.on("error", (err) => {
      resolve({ ok: false, error: String(err) });
    });

    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
  });
}
