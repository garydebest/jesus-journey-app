// Calendly webhook. When a church books its orientation, record the date on
// its paid survey, which stops the orientation reminders. Booking never marks
// orientation complete; a facilitator does that. When a church books the
// "Debriefing Call", record the date on its closed survey and send the Survey
// Review (once).
//
// Matching: the app adds utm_content=<waveId> to its booking links,
// and Calendly returns it in the webhook's `tracking`. If that is missing
// (for example, the link was forwarded or copied), the invitee's email is
// matched to the church's primary contact. Anything unmatched is reported to
// the internal notifications address so it can be recorded by hand.
import crypto from "node:crypto";
import { storage } from "./storage";
import { onDebriefBooked } from "./journey";
import { sendEmailDetailed } from "./mailer";
import { internalNotificationsEmail } from "./journeyConfig";
import { getCycle, setDebrief } from "./movements";
import { campusForBooking, updateCampusDebrief } from "./multiSite";
import { getFacilitator } from "./adminAccounts";
import type { SurveyWave } from "@shared/schema";

export function verifyCalendlySignature(rawBody: Buffer, header: string | undefined, key: string, toleranceSeconds = 300): { valid: boolean; reason?: string } {
  if (!header) return { valid: false, reason: "missing Calendly-Webhook-Signature header" };
  const parts = Object.fromEntries(header.split(",").map((kv) => { const i = kv.indexOf("="); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const t = parts["t"], v1 = parts["v1"];
  if (!t || !v1) return { valid: false, reason: "malformed signature header" };
  const expected = crypto.createHmac("sha256", key).update(`${t}.${rawBody.toString("utf8")}`, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8"), b = Buffer.from(v1, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { valid: false, reason: "signature mismatch" };
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSeconds) return { valid: false, reason: "timestamp outside tolerance" };
  return { valid: true };
}

/** Debrief bookings only: a configured event type URI, or an event named like "Debriefing Call". */
export function isDebriefEvent(scheduledEvent: any): boolean {
  const configured = process.env.CALENDLY_DEBRIEF_EVENT_TYPE_URI?.trim();
  if (configured) return scheduledEvent?.event_type === configured;
  return /debrief/i.test(String(scheduledEvent?.name ?? ""));
}

/** Orientation bookings only; Gary's other Calendly events are never touched. */
export function isOrientationEvent(scheduledEvent: any): boolean {
  const configured = process.env.CALENDLY_ORIENTATION_EVENT_TYPE_URI?.trim();
  if (configured) return scheduledEvent?.event_type === configured;
  return /jesus journey orientation/i.test(String(scheduledEvent?.name ?? ""));
}

/** The paid campus debrief. Checked before main debriefs, whose name it shares. */
export function isCampusDebriefEvent(scheduledEvent: any): boolean {
  const configured = process.env.CALENDLY_CAMPUS_DEBRIEF_EVENT_TYPE_URI?.trim();
  if (configured && scheduledEvent?.event_type === configured) return true;
  return /campus\s+debrief/i.test(String(scheduledEvent?.name ?? ""));
}

/** The meeting's calendar date (YYYY-MM-DD) in the invitee's own time zone. */
export function meetingDate(startTime: string, timeZone?: string | null): string | null {
  const d = new Date(startTime);
  if (Number.isNaN(d.getTime())) return null;
  for (const tz of [timeZone, "America/Vancouver"]) {
    if (!tz) continue;
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); } catch { /* invalid zone */ }
  }
  return null;
}

async function findWave(p: any): Promise<SurveyWave | undefined> {
  const tagged = String(p?.tracking?.utm_content ?? "").trim();
  if (tagged) {
    const wave = await storage.getWaveById(tagged);
    if (wave) return wave;
  }
  const email = String(p?.email ?? "").trim().toLowerCase();
  if (!email) return undefined;
  const church = await storage.getChurchByEmail(email);
  if (!church) return undefined;
  const closed = (await storage.getWavesByChurch(church.id))
    .filter((w) => w.status === "closed" && !w.debriefCompletedAt)
    .sort((a, b) => String(b.closedAt ?? "").localeCompare(String(a.closedAt ?? "")));
  return closed[0];
}

const awaitsOrientation = (w: SurveyWave) => w.paymentStatus === "paid" && w.status === "not_started" && !w.orientationCompletedAt;

/** The paid survey still awaiting orientation: by link tag first, then by the invitee's email. */
async function findOrientationWave(p: any): Promise<SurveyWave | undefined> {
  const tagged = String(p?.tracking?.utm_content ?? "").trim();
  if (tagged) {
    const wave = await storage.getWaveById(tagged);
    if (wave) return awaitsOrientation(wave) ? wave : undefined;
  }
  const email = String(p?.email ?? "").trim().toLowerCase();
  const church = email ? await storage.getChurchByEmail(email) : undefined;
  if (!church) return undefined;
  const waiting = (await storage.getWavesByChurch(church.id)).filter(awaitsOrientation);
  // More than one candidate is a guess, so leave it for a person to record.
  return waiting.length === 1 ? waiting[0] : undefined;
}

async function handleOrientationEvent(event: string, p: any, ev: any, who: string, when: string): Promise<CalendlyOutcome> {
  if (event === "invitee.created") {
    const date = meetingDate(ev.start_time, p.timezone);
    const wave = await findOrientationWave(p);
    if (!wave || !date) {
      await notifyInternal("Calendly orientation booking needs matching", [
        `An orientation was booked by ${who} for ${when}, but it could not be matched to a paid survey awaiting orientation.`,
        "Please record the orientation date in the admin panel for the right church; saving it stops the orientation reminders.",
      ]);
      return "unmatched";
    }
    await storage.updateWaveJourney(wave.id, { orientationBookedAt: date });
    return wave.orientationBookedAt ? "rescheduled" : "booked";
  }
  if (event === "invitee.canceled") {
    if (p.rescheduled) return "ignored"; // a new invitee.created follows with the new time
    const wave = await findOrientationWave(p);
    // Only clear the date this booking set: the church may already have booked another time.
    const clears = !!wave?.orientationBookedAt && wave.orientationBookedAt === meetingDate(ev.start_time, p.timezone);
    if (wave && clears) await storage.updateWaveJourney(wave.id, { orientationBookedAt: null });
    await notifyInternal("Calendly orientation canceled", [
      `${who} canceled the orientation that was set for ${when}.`,
      !wave ? "It could not be matched to a paid survey awaiting orientation."
        : clears ? "The orientation date was cleared, so the church can book again from its dashboard. Please follow up if it does not rebook."
        : wave.orientationBookedAt ? `The church's recorded orientation date is ${wave.orientationBookedAt}, so it was left in place. Please check that it is right.`
        : "No orientation date was recorded for the church, so nothing changed.",
    ], wave);
    return "canceled";
  }
  return "ignored";
}

/** A movement's own debrief. It never falls back to matching a church by email. */
async function handleMovementDebrief(event: string, cycleId: string, p: any, ev: any, who: string, when: string): Promise<CalendlyOutcome> {
  if (event !== "invitee.created" && (event !== "invitee.canceled" || p.rescheduled)) return "ignored";
  const booked = event === "invitee.created", date = meetingDate(ev.start_time, p.timezone);
  try {
    const cycle = await getCycle(cycleId);
    const first = !cycle?.debrief_booked_at;
    // A cancelled call clears only the date it set.
    const movement = booked || cycle?.debrief_booked_at === date ? await setDebrief(cycleId, { bookedAt: booked ? date : null }) : null;
    if (!booked) await notifyInternal("Calendly movement debrief canceled", [`${who} canceled the movement debrief that was set for ${when}.`, movement ? `The date was cleared, so ${movement.name} can book again from its dashboard.` : "The recorded date is different, so it was left in place."]);
    return booked ? (first ? "booked" : "rescheduled") : "canceled";
  } catch (err: any) {
    await notifyInternal("Calendly movement debrief needs matching", [`A movement debrief was ${booked ? "booked" : "canceled"} by ${who} for ${when}, but it could not be recorded.`, "Please set the debrief date for the movement in Admin."]);
    return "unmatched";
  }
}

/** One campus's debrief. It never touches the church's main debrief. */
async function handleCampusDebrief(event: string, p: any, ev: any, who: string, when: string): Promise<CalendlyOutcome> {
  if (event !== "invitee.created" && (event !== "invitee.canceled" || p.rescheduled)) return "ignored";
  const booked = event === "invitee.created", date = meetingDate(ev.start_time, p.timezone);
  const site = await campusForBooking(String(p?.tracking?.utm_content ?? ""), String(p?.email ?? ""));
  if (booked) {
    if (!site || !date) {
      await notifyInternal("Calendly campus debrief booking needs checking", [
        `A campus debrief was booked by ${who} for ${when}, but it could not be matched to one campus with a paid debrief and a finished report.`,
        "Please check that the church paid for it. If it did, record the date for that campus in Admin. If not, cancel the booking in Calendly.",
      ]);
      return "unmatched";
    }
    await updateCampusDebrief(site.id, { debriefBookedAt: date });
    return site.debriefBookedAt ? "rescheduled" : "booked";
  }
  // Only clear the date this booking set: the campus may already have booked another time.
  const clears = !!site?.debriefBookedAt && site.debriefBookedAt === date;
  if (site && clears) await updateCampusDebrief(site.id, { debriefBookedAt: null });
  await notifyInternal("Calendly campus debrief canceled", [
    `${who} canceled the campus debrief that was set for ${when}.`,
    !site ? "It could not be matched to a campus, so nothing changed."
      : clears ? `The date for ${site.name} was cleared, so the church can book again from its dashboard.`
      : `The recorded date for ${site.name} is different, so it was left in place.`,
  ], site ? await storage.getWaveById(site.waveId) : undefined);
  return "canceled";
}

async function notifyInternal(subject: string, lines: string[], wave?: SurveyWave) {
  const church = wave ? await storage.getChurchById(wave.churchId) : undefined;
  const facilitator = church ? await getFacilitator(church.assignedAdminId).catch(() => null) : null;
  if (church) subject = `${subject} — ${church.name}${facilitator ? ` — ${facilitator.firstName}` : ""}`;
  const text = lines.join("\n");
  const html = `<p>${lines.map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;")).join("<br>")}</p>`;
  const to = internalNotificationsEmail();
  await sendEmailDetailed({ to, subject, text, html });
  if (facilitator?.noticeEmail && facilitator.noticeEmail.toLowerCase() !== to.toLowerCase()) {
    await sendEmailDetailed({ to: facilitator.noticeEmail, subject, text, html });
  }
}

export type CalendlyOutcome = "ignored" | "booked" | "rescheduled" | "canceled" | "unmatched";

export async function handleCalendlyEvent(body: any): Promise<CalendlyOutcome> {
  const p = body?.payload;
  const ev = p?.scheduled_event;
  if (!p || !ev) return "ignored";
  const who = `${p.name ?? "Unknown"} <${p.email ?? "no email"}>`;
  const when = ev.start_time ? new Date(ev.start_time).toUTCString() : "unknown time";
  if (isOrientationEvent(ev)) return handleOrientationEvent(body.event, p, ev, who, when);
  if (isCampusDebriefEvent(ev)) return handleCampusDebrief(body.event, p, ev, who, when);
  if (!isDebriefEvent(ev)) return "ignored";
  const cycleId = /^movement:(.+)$/.exec(String(p?.tracking?.utm_content ?? "").trim())?.[1];
  if (cycleId) return handleMovementDebrief(body.event, cycleId, p, ev, who, when);

  if (body.event === "invitee.created") {
    const date = meetingDate(ev.start_time, p.timezone);
    const wave = await findWave(p);
    if (!wave || !date) {
      await notifyInternal("Calendly debrief booking needs matching", [
        `A Debriefing Call was booked by ${who} for ${when}, but it could not be matched to a church survey.`,
        "Please record the debrief date in the admin panel for the right church; saving it sends the Survey Review.",
      ]);
      return "unmatched";
    }
    const first = !wave.debriefBookedAt;
    await storage.updateWaveJourney(wave.id, { debriefBookedAt: date });
    // Sends once per survey (idempotent). Before close, onReportsReady sends it later.
    if (first && wave.status === "closed") await onDebriefBooked(wave.id);
    return first ? "booked" : "rescheduled";
  }

  if (body.event === "invitee.canceled") {
    if (p.rescheduled) return "ignored"; // a new invitee.created follows with the new time
    const wave = await findWave(p);
    if (wave?.debriefBookedAt && !wave.debriefCompletedAt) await storage.updateWaveJourney(wave.id, { debriefBookedAt: null });
    await notifyInternal("Calendly debrief canceled", [
      `${who} canceled the Debriefing Call that was set for ${when}.`,
      wave ? "The debrief date was cleared, so the church can book again from its dashboard." : "It could not be matched to a church survey.",
    ], wave);
    return "canceled";
  }
  return "ignored";
}
