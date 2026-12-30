// ---------------------------------------------------------------------------
// Campus leaders on a multi-site church's team.
//
// They see only their own campus's progress and reports, and the overall church
// report. Everything else is refused, so a new church route stays closed to them
// until it is listed here. The overall comments are not included: at campus level
// they could point to people in another campus.
// ---------------------------------------------------------------------------
import { and, eq } from "drizzle-orm";
import { waveCampuses } from "@shared/schema";
import { db } from "./storage";

const OPEN = new Set(["GET /api/churches/me", "POST /api/churches/me/password", "GET /api/waves"]);
const WAVE_READS = new Set(["", "report", "report.pdf"]);
const CAMPUS_READS = new Set(["report.pdf", "comments-report.pdf", "comments-wordcloud.pdf", "pdf-link"]);

export async function campusLeaderMay(campusId: string, method: string, originalUrl: string): Promise<boolean> {
  const url = new URL(originalUrl, "http://localhost");
  const verb = method === "HEAD" ? "GET" : method;
  const path = url.pathname.replace(/\/+$/, "");
  if (OPEN.has(`${verb} ${path}`)) return true;
  if (verb !== "GET") return false;
  const m = /^\/api\/waves\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!m) return false;
  const [own] = await db.select({ id: waveCampuses.id }).from(waveCampuses)
    .where(and(eq(waveCampuses.waveId, decodeURIComponent(m[1])), eq(waveCampuses.campusId, campusId)));
  if (!own) return false;
  const rest = m[2] ?? "";
  if (WAVE_READS.has(rest)) return true;
  if (rest === "pdf-link") return url.searchParams.getAll("kind").join() === "report";
  const c = /^campuses\/([^/]+)\/(.+)$/.exec(rest);
  return !!c && c[1] === own.id && CAMPUS_READS.has(c[2]);
}
