// Movement leader sign-in and dashboard, church confirmation, and Admin.
// Admin routes are mounted after limitFacilitators, so they stay owner-only.
import { randomBytes } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { movementSignupSchema, pilotMovementSchema, movementLeaderSchema, type MovementPdfKind } from "@shared/movements";
import { requireChurchAuth, type AdminRequest, type AuthedRequest } from "./auth";
import { getFacilitator, logAdminActivity } from "./adminAccounts";
import { accountKey, clientAddress, limits, rejectIfLimited } from "./rate-limit";
import { fetchReportPdf } from "./reportStorage";
import { REGION_CURRENCY, regionForCountry } from "./currency";
import { MOVEMENT_FEES } from "./pricing";
import { isStripeConfigured } from "./stripe";
import * as movements from "./movements";
import * as training from "./movementTraining";
import { MovementError, type Movement } from "./movements";

type LeaderRequest = Request & { movement?: Movement };
const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
const originOf = (req: Request) => `${req.protocol}://${req.get("host")}`;
const CHECKOUT_FAILED = "We couldn't start checkout or calculate tax just now. No payment was taken. Please try again in a few minutes, or contact admin@jesusjourney.life if this keeps happening.";

/** Known problems go back in plain words; anything else is logged and hidden. */
const handle = (fn: (req: any, res: Response) => Promise<unknown>, fallback = "Something went wrong. Please try again.") => async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "private, no-store");
  try { await fn(req, res); } catch (err: any) {
    if (err instanceof MovementError) return res.status(err.status).json({ message: err.message, code: err.code });
    console.error("[movements]", req.method, req.route?.path, err?.message ?? err);
    res.status(502).json({ message: fallback });
  }
};
async function requireLeader(req: LeaderRequest, res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    req.movement = token ? await movements.movementForSession(token) : undefined;
    if (!req.movement) return res.status(401).json({ message: "Please sign in to your movement dashboard." });
    next();
  } catch (err) { next(err); }
}

const pdfLinks = new Map<string, { path: string; file: string; expires: number }>();
async function pdfLink(res: Response, cycle: movements.Cycle | undefined, kind: unknown, allowed: MovementPdfKind[]) {
  const k = allowed.find((x) => x === kind), path = k && cycle?.[movements.MOVEMENT_PDFS[k].column];
  if (!k || !path) throw new MovementError(404, "This report is not available.");
  const now = Date.now();
  pdfLinks.forEach((v, t) => { if (v.expires < now) pdfLinks.delete(t); });
  const token = randomBytes(24).toString("base64url"), { file } = movements.MOVEMENT_PDFS[k];
  pdfLinks.set(token, { path, file, expires: now + 10 * 60_000 });
  res.json({ url: `/api/movement-pdf/${token}/${file}` });
}

export function registerMovementRoutes(app: Express) {
  // Movement prices follow the head office country, not where the visitor is.
  app.get("/api/movement/fees", (req, res) => {
    const country = String(req.query.country ?? "");
    if (!/^[A-Z]{2}$/.test(country)) return res.status(400).json({ message: "Choose your head office country." });
    const region = regionForCountry(country);
    res.json({ fees: MOVEMENT_FEES[region], currency: REGION_CURRENCY[region] });
  });
  app.post("/api/movement/signup", handle(async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.signupPerAddress, ip]])) return;
    limits.signupPerAddress.hit(ip);
    const parsed = movementSignupSchema.safeParse(req.body);
    if (!parsed.success) throw new MovementError(400, parsed.error.issues[0]?.message ?? "Please check the form.");
    if (parsed.data.pilotCode) return res.status(202).json({ message: await movements.continuePilot(parsed.data) });
    if (!isStripeConfigured()) throw new MovementError(503, "Payments are not configured yet. Please try again shortly.");
    const m = await movements.createMovement(parsed.data), token = await movements.createMovementSession(m.id);
    // The account is kept if Stripe cannot be reached: the leader pays from the dashboard.
    res.status(201).json({ token, movement: await movements.movementView(m) });
  }));
  app.post("/api/movement/login", handle(async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) throw new MovementError(400, "Email and password are required.");
    const ip = clientAddress(req), acct = "movement:" + accountKey(email);
    if (rejectIfLimited(res, [[limits.loginPerAccount, acct], [limits.loginPerAddress, ip]])) return;
    const m = await movements.checkMovementPassword(email, password);
    if (!m) {
      limits.loginPerAccount.hit(acct); limits.loginPerAddress.hit(ip);
      throw new MovementError(401, "That email and password don't match a movement account.");
    }
    limits.loginPerAccount.clear(acct);
    res.json({ token: await movements.createMovementSession(m.id) });
  }));
  app.post("/api/movement/logout", handle(async (req, res) => {
    const token = bearer(req);
    if (token) await movements.endMovementSession(token);
    res.json({ ok: true });
  }));
  app.post("/api/movement/forgot-password", handle(async (req, res) => {
    const email = req.body?.email;
    if (typeof email !== "string" || !email.includes("@")) throw new MovementError(400, "Please enter the email address you sign in with.");
    const ip = clientAddress(req), acct = "movement:" + accountKey(email);
    if (rejectIfLimited(res, [[limits.resetRequestPerAddress, ip]])) return;
    limits.resetRequestPerAddress.hit(ip);
    if (!limits.resetRequestPerEmail.blockedFor(acct)) {
      limits.resetRequestPerEmail.hit(acct);
      void movements.requestMovementReset(email).catch((err) => console.error("[movement-reset]", err?.message ?? err));
    }
    res.json({ ok: true, message: "If that email has a movement account, we've sent a link to choose a new password. Check your inbox and spam folder in the next few minutes." });
  }));
  app.post("/api/movement/reset-password", handle(async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    await movements.completeMovementReset(String(req.body?.token ?? ""), String(req.body?.password ?? ""));
    res.json({ ok: true });
  }));

  app.get("/api/movement/me", requireLeader, handle(async (req, res) => {
    await movements.refreshPayments(req.movement.id);
    const m = (await movements.getMovement(req.movement.id))!;
    res.json({ ...await movements.movementView(m), training: await training.trainingView(m, true) });
  }));
  app.post("/api/movement/code", requireLeader, handle(async (req, res) => { await movements.replaceCode(req.movement); res.json({ ok: true }); }));
  app.delete("/api/movement/churches/:churchId", requireLeader, handle(async (req, res) => { await movements.removeChurch(req.movement.id, String(req.params.churchId)); res.json({ ok: true }); }));
  app.post("/api/movement/cycles", requireLeader, handle(async (req, res) => {
    const cycle = await movements.startNextCycle(req.movement);
    res.json({ checkoutUrl: await movements.openSetupCheckout(req.movement, cycle.id, originOf(req)) });
  }, CHECKOUT_FAILED));
  app.post("/api/movement/training", requireLeader, handle(async (req, res) => res.json({ checkoutUrl: await training.openTrainingCheckout(req.movement, Number(req.body?.people), originOf(req)) }), CHECKOUT_FAILED));
  app.post("/api/movement/cycles/:id/checkout", requireLeader, handle(async (req, res) => res.json({ checkoutUrl: await movements.openSetupCheckout(req.movement, String(req.params.id), originOf(req)) }), CHECKOUT_FAILED));
  app.post("/api/movement/cycles/:id/extend", requireLeader, handle(async (req, res) => { await movements.extendCycle(req.movement, String(req.params.id)); res.json({ ok: true }); }));
  app.post("/api/movement/cycles/:id/refund", requireLeader, handle(async (req, res) => { await movements.requestRefund(req.movement, String(req.params.id)); res.json({ ok: true }); }));
  app.get("/api/movement/cycles/:id/pdf-link", requireLeader, handle(async (req, res) => {
    const cycle = await movements.getCycle(String(req.params.id));
    await pdfLink(res, cycle?.movement_id === req.movement.id && cycle?.status === "released" ? cycle : undefined, req.query.kind, ["report", "review", "themes"]);
  }));
  app.get("/api/movement-pdf/:token/:file", handle(async (req, res) => {
    const link = pdfLinks.get(String(req.params.token));
    if (!link || link.expires < Date.now()) return res.status(404).send("This link has expired. Please go back and open the report again.");
    const pdf = await fetchReportPdf(link.path);
    if (!pdf) return res.status(404).send("This report could not be found.");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${link.file}"`);
    res.send(pdf);
  }));

  // A church confirms by pressing a button, never by an email scanner opening the link.
  app.post("/api/movement-confirm/check", handle(async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    const found = await movements.describeConfirmation(String(req.body?.token ?? ""));
    if (!found) limits.resetCompletePerAddress.hit(ip);
    res.json(found ?? { expired: true });
  }));
  app.post("/api/movement-confirm", handle(async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.resetCompletePerAddress, ip]])) return;
    limits.resetCompletePerAddress.hit(ip);
    res.json(await movements.confirmConnection(String(req.body?.token ?? "")));
  }));
  app.get("/api/churches/me/movement", requireChurchAuth, handle(async (req: AuthedRequest, res) => res.json({ movement: await movements.movementForChurch(req.churchId!) })));
}

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export function registerAdminMovementRoutes(app: Express) {
  const act = (label: string, fn: (req: Request, m: Movement) => Promise<string | void>) => handle(async (req, res) => {
    const id = String(req.params.id), cycle = req.route.path.includes("/cycles/") ? await movements.getCycle(id) : undefined;
    const m = await movements.getMovement(cycle?.movement_id ?? id);
    if (!m) throw new MovementError(404, "Movement not found.");
    const detail = await fn(req, m);
    await logAdminActivity((req as AdminRequest).admin ?? null, label, detail ? `${m.name}: ${detail}` : m.name).catch(() => {});
    res.json({ ok: true, ...(detail ? { detail } : {}) });
  });
  app.get("/api/admin/movements", handle(async (_req, res) => res.json({ movements: await Promise.all((await movements.adminMovementList()).map(async (m) => ({ ...m, training: await training.trainingView((await movements.getMovement(m.id))!) }))) })));
  app.post("/api/admin/movements", handle(async (req, res) => {
    const parsed = pilotMovementSchema.safeParse(req.body);
    if (!parsed.success) throw new MovementError(400, parsed.error.issues[0]?.message ?? "Please check the form.");
    const m = await movements.createPilotMovement(parsed.data);
    await logAdminActivity((req as AdminRequest).admin ?? null, "Started a movement pilot", m.name).catch(() => {});
    res.status(201).json({ ok: true, detail: `The pilot is ready. Its code and a link to choose a password are on their way to ${m.leader_email}.` });
  }));
  app.post("/api/admin/movements/cycles/:id/pilot", act("Started a movement pilot", async (req, m) => { await movements.startPilot(String(req.params.id)); return `Pilot started. The code is on its way to ${m.leader_email}`; }));
  app.post("/api/admin/movements/:id/churches", act("Asked a church to join a movement", async (req, m) => {
    const { emailed } = await movements.inviteExistingChurch(m, String(req.body?.churchId ?? ""));
    return emailed ? "Confirmation email sent" : "The church was added, but the confirmation email could not be sent. Please try again.";
  }));
  app.delete("/api/admin/movements/:id/churches/:churchId", act("Removed a church from a movement", async (req, m) => movements.removeChurch(m.id, String(req.params.churchId))));
  app.post("/api/admin/movements/:id/code", act("Replaced a movement code", (_req, m) => movements.replaceCode(m)));
  app.patch("/api/admin/movements/:id/leader", act("Changed a movement's leader", async (req, m) => {
    const parsed = movementLeaderSchema.safeParse(req.body);
    if (!parsed.success) throw new MovementError(400, parsed.error.issues[0]?.message ?? "Please check the form.");
    await movements.changeLeader(m, parsed.data);
    return `${parsed.data.leaderEmail} is now the leader. A link to choose a password is on its way`;
  }));
  app.patch("/api/admin/movements/:id/facilitator", act("Set a movement's facilitator", async (req, m) => {
    const adminId = req.body?.adminId ? String(req.body.adminId) : null, facilitator = adminId ? await getFacilitator(adminId) : null;
    if (adminId && !facilitator) throw new MovementError(400, "That facilitator isn't an active administrator.");
    await movements.setMovementFacilitator(m, adminId);
    return facilitator?.name ?? "unassigned";
  }));
  app.post("/api/admin/movements/:id/facilitators", act("Added a movement's trained facilitator", async (req, m) => training.addMovementFacilitator(m, String(req.body?.adminId ?? ""))));
  app.delete("/api/admin/movements/:id/facilitators/:adminId", act("Removed a movement's facilitator", async (req, m) => training.removeMovementFacilitator(m, String(req.params.adminId))));
  app.patch("/api/admin/movements/:id/trainings/:trainingId", act("Recorded a training session", async (req, m) => {
    const parsed = z.object({ heldOn: isoDay.nullable() }).safeParse(req.body);
    if (!parsed.success) throw new MovementError(400, "Enter a valid date.");
    await training.setTrainingHeld(m, String(req.params.trainingId), parsed.data.heldOn);
  }));
  app.post("/api/admin/movements/cycles/:id/setup-paid", act("Recorded a movement setup fee", async (req) => movements.markSetupPaid(String(req.params.id))));
  app.post("/api/admin/movements/cycles/:id/balance-paid", act("Recorded a movement balance", async (req) => movements.markBalancePaid(String(req.params.id))));
  app.post("/api/admin/movements/cycles/:id/refunded", act("Recorded a movement refund", async (req) => movements.markRefunded(String(req.params.id))));
  app.post("/api/admin/movements/cycles/:id/update", act("Updated a movement cycle", async (req) => { await movements.advanceCycle(String(req.params.id)); }));
  app.patch("/api/admin/movements/cycles/:id/debrief", act("Updated a movement debrief", async (req) => {
    const parsed = z.object({ bookedAt: isoDay.nullable().optional(), completed: z.boolean().optional() }).safeParse(req.body);
    if (!parsed.success) throw new MovementError(400, "Enter a valid debrief date.");
    await movements.setDebrief(String(req.params.id), parsed.data);
  }));
  app.get("/api/admin/movements/cycles/:id/pdf-link", handle(async (req, res) => {
    const cycle = await movements.getCycle(String(req.params.id));
    await logAdminActivity((req as AdminRequest).admin ?? null, "Opened a movement report", String(req.query.kind)).catch(() => {});
    await pdfLink(res, cycle, req.query.kind, ["report", "review", "themes", "facilitator"]);
  }));
}
