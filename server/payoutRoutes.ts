// The payee's invoice page (signed link, no account) and the owner-only Payouts screen.
import type { Express, Request, Response } from "express";
import type { AdminRequest } from "./auth";
import { logAdminActivity } from "./adminAccounts";
import * as payouts from "./payouts";
import { PayoutError } from "./payouts";
import { clientAddress, limits, rejectIfLimited } from "./rate-limit";
import { WiseError, listRecipients } from "./wise";

const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "private, no-store");
  try { await fn(req, res); } catch (err: any) {
    if (err instanceof PayoutError) return res.status(err.status).json({ message: err.message });
    if (err instanceof WiseError) return res.status(502).json({ message: err.message });
    console.error("[payouts]", req.method, req.route?.path, err?.message ?? err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

export function registerPayoutRoutes(app: Express) {
  const open = (fn: (token: string, req: Request) => Promise<unknown>) => handle(async (req, res) => {
    const ip = clientAddress(req);
    if (rejectIfLimited(res, [[limits.payoutLinkPerAddress, ip]])) return;
    try { res.json(await fn(String(req.body?.token ?? ""), req)); } catch (err) { if (err instanceof PayoutError && err.status === 404) limits.payoutLinkPerAddress.hit(ip); throw err; }
  });
  app.post("/api/payout-invoice", open((token) => payouts.invoiceForToken(token)));
  app.post("/api/payout-invoice/confirm", open((token, req) => payouts.confirmInvoice(token, String(req.body?.gstNumber ?? ""), Number(req.body?.subtotalCents))));
}

/** Mounted after limitFacilitators, so every route here is owner-only. */
export function registerAdminPayoutRoutes(app: Express) {
  const act = (label: string, fn: (req: Request) => Promise<string | void>) => handle(async (req, res) => {
    const detail = await fn(req);
    await logAdminActivity((req as AdminRequest).admin ?? null, label, detail ?? String(req.params.id ?? "")).catch(() => {});
    res.json({ ok: true, ...(detail ? { detail } : {}) });
  });
  app.get("/api/admin/payouts", handle(async (_req, res) => res.json(await payouts.adminPayouts())));
  app.get("/api/admin/payouts/wise-recipients", handle(async (_req, res) => res.json({ recipients: await listRecipients() })));
  app.get("/api/admin/referrals", handle(async (_req, res) => res.json(await payouts.adminReferrals())));
  app.put("/api/admin/referrals/:id", act("Recorded a referral", (req) => payouts.setReferral(String(req.params.id), req.body?.adminId ? String(req.body.adminId) : null)));
  app.post("/api/admin/payouts/run", act("Updated payouts", async () => {
    const { drafted, errors } = await payouts.runPayoutSweep(true);
    if (errors.length) throw new PayoutError(502, errors.join(" "));
    return drafted ? `${drafted} ${drafted === 1 ? "payment is" : "payments are"} ready for you to approve in Wise.` : "Payouts are up to date.";
  }));
  app.post("/api/admin/payouts/items/:id/approve", act("Approved a payout", (req) => payouts.decideItem(String(req.params.id), true)));
  app.post("/api/admin/payouts/items/:id/remove", act("Removed a payout", (req) => payouts.decideItem(String(req.params.id), false)));
  app.patch("/api/admin/payouts/payees/:id", act("Chose a payee's Wise account", (req) => payouts.setRecipient(String(req.params.id), req.body?.recipientId ? String(req.body.recipientId) : null)));
  app.post("/api/admin/payouts/invoices/:id/paid", act("Recorded a payout as paid", async (req) => {
    const cad = Number(req.body?.cadAmount);
    await payouts.recordPaid(String(req.params.id), Number.isFinite(cad) && cad > 0 ? Math.round(cad * 100) : null);
  }));
}
