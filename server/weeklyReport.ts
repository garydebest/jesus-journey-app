// ---------------------------------------------------------------------------
// Weekly report (December 2026). One list of what each person needs to do,
// worked out from the dates already saved in the app. Items leave the list when
// the work is recorded; Done covers the few things the app can't see.
//
// The owner sees every church and the money. A facilitator sees assigned
// churches and their own invoice only. Emailed Mondays at 6:00 a.m. Pacific.
// ---------------------------------------------------------------------------
import { monthName, previousMonth } from "@shared/payouts";
import { DEMO_CHURCH_ID } from "@shared/surveyAccess";
import { WEEKLY_SECTIONS, inProgress, type WeeklyItem, type WeeklyReport } from "@shared/weekly";
import { ensureFollowupTables } from "./debriefFollowup";
import { appBaseUrl, internalNotificationsEmail } from "./journeyConfig";
import { isMailerConfigured } from "./mailer";
import { formatPrice } from "./manualSurvey";
import { sendOnce } from "./payouts";
import { localToday, pool } from "./storage";

/** Waiting times in days. Gary is trying these for a month or two from January 2027. */
export const WAIT = {
  registration: 14, orientation: 7, orientationUrgent: 12, noLaunchDate: 7, launchGrace: 3, quiet: 5, closing: 5,
  debrief: 3, debriefUrgent: 10, followupBusinessDays: 2, checkin: 28, checkinLate: 42, repeatMonths: 18, movement: 60, ahead: 30,
};

const DAY = 86_400_000;
const all = async <T = any>(text: string, values: unknown[] = []): Promise<T[]> => (await pool.query(text, values)).rows;
const ms = (day: string) => Date.parse(day.slice(0, 10) + "T00:00:00Z");
const add = (day: string, n: number) => new Date(ms(day) + n * DAY).toISOString().slice(0, 10);
const between = (a: string, b: string) => Math.round((ms(b) - ms(a)) / DAY);
const dateText = (day: string, weekday = false) => new Date(ms(day)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", ...(weekday ? { weekday: "long" as const } : {}) });
/** Saved moments become Pacific calendar days. Plain calendar dates stay as they are. */
const dayOf = (v: Date | string | null | undefined): string | null => !v ? null : typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : localToday(new Date(v));
const addMonths = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number), last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
const addBusinessDays = (day: string, n: number) => { let d = day; while (n > 0) { d = add(d, 1); if (![0, 6].includes(new Date(ms(d)).getUTCDay())) n--; } return d; };
const first = (name: string | null | undefined) => (name ?? "").trim().split(/\s+/)[0];

/** `viewer` null is the owner; otherwise a facilitator's ID. */
export async function weeklyReport(viewer: string | null, today = localToday()): Promise<WeeklyReport> {
  // A date most of a year away needs its year.
  const nice = (day: string, weekday = false) => dateText(day, weekday) + (Math.abs(ms(day) - ms(today)) > 300 * 86_400_000 ? `, ${day.slice(0, 4)}` : "");
  await ensureFollowupTables();
  const owner = viewer === null;
  const people = new Map((await all("SELECT id, name, role, disabled_at FROM admin_users")).map((p) => [p.id, p]));
  const churches = await all(`SELECT * FROM churches WHERE id <> $1 AND primary_contact_email NOT LIKE 'legacy+%' AND ($2::text IS NULL OR assigned_admin_id = $2) ORDER BY name`, [DEMO_CHURCH_ID, viewer]);
  const ids = churches.map((c) => c.id);
  const waves = await all(`SELECT w.*, f.status AS followup_status, (SELECT count(*)::int FROM responses r WHERE r.wave_id = w.id) AS responses, (SELECT max(r.created_at) FROM responses r WHERE r.wave_id = w.id) AS last_response
    FROM survey_waves w LEFT JOIN debrief_followups f ON f.wave_id = w.id WHERE w.church_id = ANY($1) ORDER BY w.created_at`, [ids]);
  const campuses = await all("SELECT * FROM wave_campuses WHERE wave_id = ANY($1) ORDER BY position", [waves.map((w) => w.id)]);
  const done = new Set((await all("SELECT item_key FROM weekly_done")).map((d) => d.item_key));

  const out: WeeklyReport = { today, owner, name: owner ? "Gary" : first(people.get(viewer!)?.name), churchCount: churches.length, now: [], calls: [], waiting: [], upcoming: [], stages: [], money: [] };
  type Section = "now" | "calls" | "waiting" | "upcoming";
  const order = new Map<WeeklyItem, string>();
  const put = (section: Section, item: WeeklyItem, sort: string) => { if (!done.has(item.key)) { out[section].push(item); order.set(item, sort); } };
  const stages = new Map<string, string[]>(["Paid, before orientation", "Ready to launch", "Collecting", "Reports ready, before debrief", "Debrief done, follow-up due"].map((s) => [s, []]));

  for (const c of churches) {
    const assigned = people.get(c.assigned_admin_id), facilitator = assigned && !assigned.disabled_at ? assigned : null;
    const lead = !facilitator || facilitator.role === "owner" ? "You" : first(facilitator.name);
    const item = (section: Section, key: string, task: string, why: string, sort: string, opts: { who?: string; canDone?: boolean } = {}) =>
      put(section, { key, churchId: c.id, church: c.name, task, why, who: opts.who ?? lead, canDone: !!opts.canDone }, sort);
    /** A booked call: this week, later on, or past and not recorded. */
    const call = (key: string, name: string, day: string, ready: string, missed: string) => {
      if (day < today) item("now", key, missed, `The call was ${nice(day)}`, day);
      else if (day <= add(today, 6)) item("calls", key, `${nice(day, true)}: ${name}`, ready, day);
      else if (day <= add(today, WAIT.ahead)) item("upcoming", key, `${name[0].toUpperCase()}${name.slice(1)} on ${nice(day)}`, ready, day);
    };
    const own = waves.filter((w) => w.church_id === c.id), paid = own.filter((w) => w.payment_status === "paid");
    const registered = dayOf(c.created_at)!;
    if (!own.some((w) => w.payment_status !== "unpaid" || w.paid_at) && between(registered, today) >= WAIT.registration)
      item("waiting", `registration:${c.id}`, "A survey purchase. Send one note", `Registered ${nice(registered)}`, registered, { canDone: true });
    if (owner && c.growth_plan_interest_at) { const day = dayOf(c.growth_plan_interest_at)!; item("now", `growth:${c.id}:${day}`, "Reply about the Growth Plan", `Asked on ${nice(day)}`, day, { who: "You", canDone: true }); }

    for (const w of paid) {
      const sites = campuses.filter((s) => s.wave_id === w.id), paidDay = dayOf(w.paid_at) ?? dayOf(w.created_at)!;
      const name = own.length > 1 && paid.filter((x) => x.status !== "closed" || !x.debrief_completed_at).length > 1 ? `${c.name} (${w.label})` : c.name;
      const active = w.status !== "closed" || !w.debrief_completed_at;
      if (owner && active && !facilitator) item("now", `assign:${w.id}`, "Assign a facilitator", `Paid ${nice(paidDay)}`, paidDay, { who: "You" });

      if (w.status !== "closed") {
        const collecting = ["live", "prep", "closing_soon"].includes(w.status), opens = dayOf(w.opens_at), closes = dayOf(w.closes_at);
        if (!collecting && !w.orientation_completed_at) {
          stages.get("Paid, before orientation")!.push(name);
          const waited = between(paidDay, today), booked = dayOf(w.orientation_booked_at);
          if (booked) call(`orientation:${w.id}`, "orientation call", booked, c.survey_coordinator_email ? "Coordinator named" : "No coordinator named yet", "Mark orientation complete, or rebook it");
          else if (waited >= WAIT.orientationUrgent) item("now", `orientation:${w.id}`, "Call to book the orientation", `Paid ${nice(paidDay)}`, paidDay);
          else if (waited >= WAIT.orientation) item("waiting", `orientation:${w.id}`, `Orientation booking. Call if nothing by ${nice(add(paidDay, WAIT.orientationUrgent))}`, `Paid ${nice(paidDay)}`, paidDay);
        } else if (!collecting) {
          stages.get("Ready to launch")!.push(name);
          const oriented = dayOf(w.orientation_completed_at)!;
          if (!opens) { if (between(oriented, today) >= WAIT.noLaunchDate) item("waiting", `launch:${w.id}`, "A launch date", `Orientation was ${nice(oriented)}`, oriented); }
          else if (opens >= today) { if (opens <= add(today, WAIT.ahead)) item("upcoming", `launch:${w.id}`, `Planned launch on ${nice(opens)}`, "Not activated yet", opens); }
          else if (between(opens, today) > WAIT.launchGrace) item("now", `launch:${w.id}`, "Call about activating the survey", `Planned launch was ${nice(opens)}`, opens);
          else item("waiting", `launch:${w.id}`, `Activation. Call if nothing by ${nice(add(opens, WAIT.launchGrace))}`, `Planned launch was ${nice(opens)}`, opens);
        } else {
          stages.get("Collecting")!.push(`${name} (${w.responses} of ${w.min_sample_size})`);
          const pct = Math.floor((w.responses / w.min_sample_size) * 100), low = w.responses < Math.ceil(w.min_sample_size / 2), progress = `${w.responses} of ${w.min_sample_size} adults, ${pct}%`;
          if (w.responses > w.min_sample_size) item("now", `overcount:${w.id}`, "Check the adult total with the coordinator", `${w.responses} responses from ${w.min_sample_size} adults`, today, { canDone: true });
          if (closes && closes < today) item("now", `close:${w.id}`, low ? "Agree on a later closing date" : "Ask the church to close the survey, or set a later date", `Planned close was ${nice(closes)}; ${progress}`, closes);
          else if (closes && low && between(today, closes) <= WAIT.closing) item("now", `low:${w.id}`, "Call the coordinator about low participation", `${progress}; closes ${nice(closes)}`, closes);
          else {
            const start = [dayOf(w.activated_at), opens].filter(Boolean).sort().at(-1) ?? null, last = dayOf(w.last_response) ?? start;
            if (last && (!opens || opens <= today) && between(last, today) >= WAIT.quiet) item("now", `quiet:${w.id}`, "Ask the coordinator to repeat the invitation", `${w.responses ? `No new responses since ${nice(last)}` : `No responses since ${nice(last)}`}; ${progress}`, last);
            if (closes && closes <= add(today, WAIT.ahead)) item("upcoming", `close:${w.id}`, `Planned close on ${nice(closes)}`, progress, closes);
          }
        }
        continue;
      }

      const ready = dayOf(w.report_generated_at) ?? dayOf(w.closed_at) ?? paidDay, closed = dayOf(w.closed_at) ?? ready;
      const debrief = (key: string, label: string, bookedRaw: string | null) => {
        const booked = dayOf(bookedRaw), waited = between(ready, today);
        if (booked) call(key, `${label} call`, booked, "Read the Facilitator's Report first", `Mark the ${label} complete, or rebook it`);
        else if (waited >= WAIT.debriefUrgent) item("now", key, `Call to book the ${label}`, `Reports were ready ${nice(ready)}`, ready);
        else if (waited >= WAIT.debrief) item("waiting", key, `${label[0].toUpperCase() + label.slice(1)} booking. Call if nothing by ${nice(add(ready, WAIT.debriefUrgent))}`, `Reports were ready ${nice(ready)}`, ready);
      };
      for (const s of sites) {
        if (s.report_status === "reported" && s.debrief_fee_cents > 0 && !s.debrief_completed_at) debrief(`campus:${s.id}`, `${s.name} campus debrief`, s.debrief_booked_at);
        const due = s.report_status && s.report_status !== "reported" && !s.refunded_cents ? s.fee_cents + s.debrief_fee_cents : 0;
        if (owner && due > 0) item("now", `refund:${s.id}`, `Refund the ${s.name} campus fees, ${formatPrice(due, w.currency)} plus tax`, "This campus did not get its own report", closed, { who: "You" });
      }
      if (!w.debrief_completed_at) { stages.get("Reports ready, before debrief")!.push(name); debrief(`debrief:${w.id}`, "results debrief", w.debrief_booked_at); continue; }
      const met = dayOf(w.debrief_completed_at)!, since = between(met, today), newer = own.some((x) => x.id !== w.id && new Date(x.created_at) > new Date(w.created_at));
      if (w.followup_status !== "sent" && !done.has(`followup:${w.id}`)) {
        stages.get("Debrief done, follow-up due")!.push(name);
        const due = addBusinessDays(met, WAIT.followupBusinessDays);
        item("now", `followup:${w.id}`, w.followup_status ? "Review and send the follow-up email. The draft is ready" : "Send the debrief follow-up email", `Debrief was ${nice(met)}; due ${nice(due)}`, due, { canDone: true });
      }
      if (newer) continue;
      if (since >= WAIT.checkin) item(since >= WAIT.checkinLate ? "now" : "upcoming", `checkin:${w.id}`, since >= WAIT.checkinLate ? "Make the check-in call" : `Check-in call by ${nice(add(met, WAIT.checkinLate))}`, `Debrief was ${nice(met)}`, add(met, WAIT.checkinLate), { canDone: true });
      const repeat = addMonths(closed, WAIT.repeatMonths);
      if (repeat <= today) item("upcoming", `repeat:${w.id}`, "Invite the church to repeat the survey", `Last survey closed ${new Date(ms(closed)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" })}`, repeat, { canDone: true });
    }
  }
  out.stages = Array.from(stages, ([stage, list]) => ({ stage, churches: list }));

  if (owner) {
    const mov = (section: Section, key: string, church: string, task: string, why: string, sort: string) => put(section, { key, churchId: null, church, task, why, who: "You", canDone: false }, sort);
    for (const y of await all("SELECT y.*, m.name FROM movement_cycles y JOIN movements m ON m.id = y.movement_id")) {
      const soon = y.ends_on >= today && between(today, y.ends_on) <= WAIT.movement;
      if (["open", "pilot"].includes(y.status) && soon) mov("upcoming", `cycle:${y.id}`, y.name, `Movement ${y.status === "pilot" ? "pilot" : "cycle"} ends ${nice(y.ends_on)}`, `${y.finished_count} ${y.finished_count === 1 ? "church has" : "churches have"} finished`, y.ends_on);
      if (y.status === "refund_requested") mov("now", `cycle:${y.id}`, y.name, "Refund the movement setup fee", "The movement asked for its refund", y.ends_on);
      if (y.status === "short") mov("now", `cycle:${y.id}`, y.name, "Talk with the leader about more time or a refund", `The cycle ended ${nice(y.ends_on)} with ${y.finished_count} finished`, y.ends_on);
      if (y.status === "released" && !y.debrief_completed_at && y.debrief_booked_at) {
        const day = dayOf(y.debrief_booked_at)!;
        if (day < today) mov("now", `movement-debrief:${y.id}`, y.name, "Mark the movement debrief complete, or rebook it", `The call was ${nice(day)}`, day);
        else if (day <= add(today, WAIT.ahead)) mov(day <= add(today, 6) ? "calls" : "upcoming", `movement-debrief:${y.id}`, y.name, `${nice(day, true)}: movement debrief call`, "Read the movement reports first", day);
      }
      if (y.status === "ended" && y.balance_cents > 0 && !y.balance_paid_at) out.money.push({ item: `Movement balance: ${y.name}`, detail: `${formatPrice(y.balance_cents, y.currency)} before tax, not paid yet` });
    }
    for (const t of await all("SELECT t.*, m.name FROM movement_trainings t JOIN movements m ON m.id = t.movement_id WHERE t.paid_at IS NOT NULL AND t.held_on IS NULL"))
      mov("now", `training:${t.id}`, t.name, "Hold the facilitator training, then record its date", `Paid ${nice(dayOf(t.paid_at)!)}`, dayOf(t.paid_at)!);
  }

  const invoices = await all(`SELECT v.*, (SELECT COALESCE(sum(amount_cents), 0)::int FROM payout_items x WHERE x.invoice_id = v.id) + v.gst_cents AS total FROM payout_invoices v JOIN payout_payees p ON p.id = v.payee_id
    WHERE v.status <> 'paid' AND ($1::text IS NULL OR (p.kind = 'facilitator' AND p.ref_id = $1)) ORDER BY v.month, v.payee_name`, [viewer]);
  const state: Record<string, string> = owner ? { draft: "emailed, not confirmed yet", confirmed: "confirmed and ready for you to pay", batched: "waiting for your approval in Wise" } : { draft: "please check and confirm it. The link is in your invoice email", confirmed: "confirmed; payment is being arranged", batched: "confirmed; payment is being arranged" };
  for (const v of invoices) out.money.push({ item: owner ? `${v.payee_name}, ${monthName(v.month)}` : `${monthName(v.month)} invoice`, detail: `${formatPrice(v.total, v.currency)}: ${state[v.status]}` });
  if (owner) {
    const waiting = await all(`SELECT i.currency, sum(i.amount_cents)::int AS cents FROM payout_items i WHERE i.invoice_id IS NULL AND i.held_reason IS NULL AND i.removed_at IS NULL GROUP BY 1 ORDER BY 1`);
    if (waiting.length) out.money.push({ item: "Earned, not invoiced yet", detail: `${waiting.map((x) => formatPrice(x.cents, x.currency)).join(" and ")}. Invoices go out on the 1st` });
    const [{ n }] = await all("SELECT count(*)::int AS n FROM payout_items WHERE held_reason IS NOT NULL AND removed_at IS NULL AND invoice_id IS NULL");
    if (n) put("now", { key: "held-payouts", churchId: null, church: "Payouts", task: `Approve or remove ${n} ${n === 1 ? "fee" : "fees"} in Payouts`, why: "Not paid until you decide", who: "You", canDone: false }, today);
    if (Number(today.slice(8)) <= 7) out.money.push({ item: "Bookkeeping", detail: `Enter the ${monthName(previousMonth(today))} Stripe and Wise files in Wave` });
  }
  for (const s of ["now", "calls", "waiting", "upcoming"] as const) out[s].sort((a, b) => order.get(a)!.localeCompare(order.get(b)!) || a.church.localeCompare(b.church));
  return out;
}

/** Only an item that is on this person's own list and has a Done button can be marked. */
export async function markDone(viewer: string | null, adminId: string | null, key: string, isDone: boolean): Promise<boolean> {
  if (!isDone) {
    const r = await pool.query("DELETE FROM weekly_done d WHERE item_key = $1 AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM churches c WHERE c.id = d.church_id AND c.assigned_admin_id = $2))", [key, viewer]);
    return !!r.rowCount;
  }
  const report = await weeklyReport(viewer), item = [...report.now, ...report.calls, ...report.waiting, ...report.upcoming].find((i) => i.key === key && i.canDone);
  if (!item) return false;
  await pool.query("INSERT INTO weekly_done (item_key, church_id, admin_id) VALUES ($1, $2, $3) ON CONFLICT (item_key) DO NOTHING", [key, item.churchId, adminId]);
  return true;
}

// ---- Email ---------------------------------------------------------------------
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const TEAL = "#1f5c50";

export function renderWeekly(r: WeeklyReport): { subject: string; html: string; text: string } {
  const adminUrl = `${appBaseUrl()}/#/admin`, day = dateText(r.today, true) + ", " + r.today.slice(0, 4);
  const subject = `Your Jesus Journey week, ${dateText(r.today)}: ${r.now.length ? `${r.now.length} to do now` : "nothing urgent"}`;
  const strip = [[r.now.length, "to do now"], [r.calls.length, r.calls.length === 1 ? "call this week" : "calls this week"], [r.waiting.length, "waiting on a church"], [inProgress(r), "in progress"]] as const;
  const h2 = (t: string) => `<h2 style="margin:22px 0 4px 0;font-size:16px;color:${TEAL};page-break-after:avoid;break-after:avoid;">${esc(t)}</h2>`;
  const none = (t: string) => `<p style="margin:4px 0;font-size:14px;color:#5f5e58;">${esc(t)}</p>`;
  const rows = (list: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${list}</table>`;
  const tick = `<td width="30" valign="top" style="padding:7px 0;border-top:1px solid #dedbd2;font-size:20px;line-height:22px;color:#28251d;">&#9744;</td>`;
  const row = (i: WeeklyItem) => `<tr style="page-break-inside:avoid;break-inside:avoid;">${tick}<td valign="top" style="padding:8px 0;border-top:1px solid #dedbd2;font-size:14px;line-height:1.45;"><a href="${esc(i.churchId ? `${adminUrl}?church=${encodeURIComponent(i.churchId)}` : i.key === "held-payouts" ? `${adminUrl}/payouts` : `${adminUrl}/movements`)}" style="color:#28251d;font-weight:700;text-decoration:none;">${esc(i.church)}</a><br>${esc(i.task)}<br><span style="color:#5f5e58;font-size:13px;">${esc(i.why)}${r.owner ? ` &middot; ${esc(i.who)}` : ""}</span></td></tr>`;
  const plain = (a: string, b: string) => `<tr style="page-break-inside:avoid;break-inside:avoid;"><td valign="top" style="padding:7px 12px 7px 0;border-top:1px solid #dedbd2;font-size:14px;line-height:1.45;width:40%;font-weight:700;">${esc(a)}</td><td valign="top" style="padding:7px 0;border-top:1px solid #dedbd2;font-size:14px;line-height:1.45;">${esc(b)}</td></tr>`;
  const stages = r.stages.filter((s) => s.churches.length), moneyTitle = r.owner ? "6. Money and administration" : "6. Your invoice", noMoney = r.owner ? "Nothing is owed or waiting." : "No invoice is waiting.";
  const note = "Items leave this list when the work is recorded in the app. Ticking the paper does not update the app. For a call or note the app cannot see, choose Done in Admin.";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#ffffff;"><div style="max-width:680px;margin:0 auto;padding:20px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#28251d;">
<h1 style="margin:0;font-size:22px;">Your Jesus Journey week${r.owner ? "" : `, ${esc(r.name)}`}</h1><p style="margin:4px 0 14px 0;font-size:14px;color:#5f5e58;">${esc(day)}. ${r.owner ? "Everything that needs you or a facilitator." : "Only the churches assigned to you."}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>${strip.map(([n, label], i) => `<td width="25%" valign="top" style="padding:8px 6px 8px 0;font-size:12px;line-height:1.3;color:#5f5e58;"><span style="display:block;font-size:22px;font-weight:700;line-height:1.2;color:${i === 0 && n ? "#a8322a" : TEAL};">${n}</span>${label}</td>`).join("")}</tr></table>
${WEEKLY_SECTIONS.map((s, i) => h2(`${i + 1}. ${s.title}`) + (r[s.key].length ? rows(r[s.key].map(row).join("")) : none(s.empty))).join("\n")}
${h2("5. Where every survey stands")}${stages.length ? rows(stages.map((s) => plain(`${s.stage} (${s.churches.length})`, s.churches.join(", "))).join("")) : none("No surveys are in progress.")}
${h2(moneyTitle)}${r.money.length ? rows(r.money.map((m) => plain(m.item, m.detail)).join("")) : none(noMoney)}
<p style="margin:24px 0 0 0;"><a href="${esc(adminUrl)}" style="color:${TEAL};font-weight:700;font-size:14px;">Open Admin</a></p><p style="margin:10px 0 0 0;font-size:13px;line-height:1.5;color:#5f5e58;">${esc(note)}</p></div></body></html>`;
  const text = [`Your Jesus Journey week${r.owner ? "" : `, ${r.name}`}`, day, "",
    ...WEEKLY_SECTIONS.flatMap((s, i) => [`${i + 1}. ${s.title.toUpperCase()}`, ...(r[s.key].length ? r[s.key].map((x) => `[ ] ${x.church}: ${x.task} (${x.why}${r.owner ? `; ${x.who}` : ""})`) : [s.empty]), ""]),
    "5. WHERE EVERY SURVEY STANDS", ...(stages.length ? stages.map((s) => `${s.stage} (${s.churches.length}): ${s.churches.join(", ")}`) : ["No surveys are in progress."]), "",
    moneyTitle.toUpperCase(), ...(r.money.length ? r.money.map((m) => `${m.item}: ${m.detail}`) : [noMoney]), "", `Open Admin: ${adminUrl}`, note].join("\n");
  return { subject, html, text };
}

/** Vancouver stays on UTC-7 all year. Computed directly because older time zone data still moves the clock in winter. */
export function weeklySendDay(now: Date): string | null {
  const local = new Date(now.getTime() - 7 * 3_600_000);
  return local.getUTCDay() === 1 && local.getUTCHours() >= 6 ? local.toISOString().slice(0, 10) : null;
}
/** Safe to run at any time and as often as needed: Mondays only, once for each person. */
export async function sendWeeklyReports(now = new Date()): Promise<{ sent: number }> {
  const today = weeklySendDay(now);
  if (!today || !isMailerConfigured()) return { sent: 0 };
  let sent = 0;
  const mail = async (who: string, to: string, viewer: string | null) => {
    const r = await weeklyReport(viewer, today);
    // A facilitator's report starts with their first church, or an invoice.
    if (viewer && !r.churchCount && !r.money.length) return;
    const { subject, html, text } = renderWeekly(r);
    if (await sendOnce(`weekly:${today}:${who}`, to, subject, html, text)) sent++;
  };
  const people: { who: string; to: string; viewer: string | null }[] = [{ who: "owner", to: internalNotificationsEmail(), viewer: null },
    ...(await all("SELECT id, COALESCE(NULLIF(notice_email, ''), email) AS email FROM admin_users WHERE role <> 'owner' AND disabled_at IS NULL AND password_hash IS NOT NULL")).map((p) => ({ who: p.id, to: p.email, viewer: p.id }))];
  for (const p of people) try { await mail(p.who, p.to, p.viewer); } catch (err: any) { console.error("[weekly]", p.who, err?.message ?? err); }
  return { sent };
}
