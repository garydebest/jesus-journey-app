// Thin Stripe REST client built on fetch (not the `stripe` npm SDK), so calls
// route through the sandbox's injected-credential HTTPS proxy correctly.
//
// Required env vars (see server/index.ts / README for how they're supplied):
//   CUSTOM_CRED_API_STRIPE_COM_URL   — base URL for the Stripe API proxy
//   CUSTOM_CRED_API_STRIPE_COM_TOKEN — bearer token injected by the credential proxy
//   STRIPE_WEBHOOK_SECRET            — webhook signing secret (whsec_...), set directly
//   STRIPE_SECRET_KEY                — fallback: raw secret key when not using the proxy (e.g. in production)

import crypto from "node:crypto";

function stripeBaseUrl(): string {
  return process.env.CUSTOM_CRED_API_STRIPE_COM_URL || "https://api.stripe.com";
}

// Pin the Stripe API version so a dashboard-side account upgrade can't change
// request/response shapes under us. Matches the account default verified on
// 2026-11-01. Review Stripe's changelog before bumping (major releases such as
// Endive contain breaking changes).
export const STRIPE_API_VERSION = "2026-05-27.dahlia";

function stripeAuthToken(): string | undefined {
  return process.env.CUSTOM_CRED_API_STRIPE_COM_TOKEN || process.env.STRIPE_SECRET_KEY;
}

export function isStripeConfigured(): boolean {
  return Boolean(stripeAuthToken());
}

function toFormBody(params: Record<string, any>, prefix = ""): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const fullKey = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        if (typeof v === "object" && v !== null) {
          parts.push(...toFormBody(v, `${fullKey}[${i}]`));
        } else {
          parts.push(`${encodeURIComponent(`${fullKey}[${i}]`)}=${encodeURIComponent(String(v))}`);
        }
      });
    } else if (typeof value === "object") {
      parts.push(...toFormBody(value, fullKey));
    } else {
      parts.push(`${encodeURIComponent(fullKey)}=${encodeURIComponent(String(value))}`);
    }
  }
  return parts;
}

async function stripeRequest(path: string, params: Record<string, any>, idempotencyKey?: string): Promise<any> {
  const token = stripeAuthToken();
  if (!token) {
    throw new Error("Stripe is not configured (missing secret key credential).");
  }
  const body = toFormBody(params).join("&");
  const res = await fetch(`${stripeBaseUrl()}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Stripe-Version": STRIPE_API_VERSION,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body,
  });
  const json = await res.json();
  if (!res.ok) {
    const message = json?.error?.message || `Stripe API error (${res.status})`;
    throw new Error(message);
  }
  return json;
}

// Jesus Journey is sold as a consulting service (survey tools support the
// core work: orientation, interpretation of results and a facilitated
// debrief). Verified against Stripe's live tax-code list, Oct 2026:
//   txcd_20060048 "Consulting Services" — "The provision of expertise or
//   strategic advice that is presented for consideration and decision-making."
// Set per line item so it never changes Gary's account-wide default.
export const JJ_TAX_CODE = "txcd_20060048";

// Seller GST/HST number shown on the post-payment invoice. This is the Stripe
// tax-ID object (txi_...) for Gary Best Consulting's own registration
// (ca_gst_hst 704203017RT0001, created Oct 6 2026), never a customer tax ID.
// Not a secret. Env var allows an override without a code change.
export const SELLER_TAX_ID_OBJECT = "txi_1UNkJuRrufl7GGLbJMe4c9zL";
function sellerTaxIdObject(): string | undefined {
  return process.env.STRIPE_ACCOUNT_TAX_ID_OBJECT || SELLER_TAX_ID_OBJECT;
}

export interface CreateCheckoutSessionArgs {
  amountCents: number;
  currency: string;
  productName: string;
  productDescription: string;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
  metadata: Record<string, string>;
  /** Further lines on the same checkout, e.g. campus fees. Taxed like the main line. */
  extraItems?: { name: string; amountCents: number; quantity: number }[];
  /** Keep the payer and billing address at Stripe, so a later invoice can be sent and taxed. */
  saveCustomer?: boolean;
}

export async function createCheckoutSession(args: CreateCheckoutSessionArgs) {
  return stripeRequest("/v1/checkout/sessions", {
    mode: "payment",
    success_url: args.successUrl,
    cancel_url: args.cancelUrl,
    customer_email: args.customerEmail,
    ...(args.saveCustomer ? { customer_creation: "always" } : {}),
    // Tax is added ON TOP of the advertised price, calculated by Stripe Tax
    // from the church's billing address (never IP, currency or card origin).
    // No shipping address: this is a non-shipped service.
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: args.currency,
          unit_amount: args.amountCents,
          tax_behavior: "exclusive",
          product_data: {
            name: args.productName,
            description: args.productDescription,
            tax_code: JJ_TAX_CODE,
          },
        },
      },
      ...(args.extraItems ?? []).filter((i) => i.quantity > 0).map((i) => ({
        quantity: i.quantity,
        price_data: {
          currency: args.currency,
          unit_amount: i.amountCents,
          tax_behavior: "exclusive",
          product_data: { name: i.name, tax_code: JJ_TAX_CODE },
        },
      })),
    ],
    // Post-payment invoice: the church's GST/HST-compliant record showing
    // seller name and GST/HST number, subtotal, tax and total.
    invoice_creation: {
      enabled: true,
      invoice_data: {
        description: args.productDescription,
        account_tax_ids: [sellerTaxIdObject()],
        footer: "Gary Best Consulting. GST/HST registration 70420 3017 RT0001.",
        metadata: args.metadata,
      },
    },
    metadata: args.metadata,
    payment_intent_data: { metadata: args.metadata },
  });
}

/**
 * Refunds part of a paid checkout. `beforeTaxCents` is raised by the tax the
 * church actually paid, so a refunded fee comes back with its GST/HST.
 */
export async function refundPartOfCheckout(args: { sessionId: string; beforeTaxCents: number; idempotencyKey: string; metadata: Record<string, string> }) {
  const session = await retrieveCheckoutSession(args.sessionId);
  const subtotal = Number(session.amount_subtotal), total = Number(session.amount_total);
  if (!session.payment_intent || !(subtotal > 0) || !(total >= subtotal)) throw new Error("The original payment could not be read.");
  const amount = Math.round(args.beforeTaxCents * total / subtotal);
  const refund = await stripeRequest("/v1/refunds", { payment_intent: session.payment_intent, amount, metadata: args.metadata }, args.idempotencyKey);
  return { id: String(refund.id), amountCents: amount };
}

/** Sessions created before Stripe Tax launched must not be resumed. */
export function sessionHasAutomaticTax(session: any): boolean {
  return Boolean(session?.automatic_tax?.enabled);
}

/**
 * The church pays base price + tax, so amount_total is NOT the advertised
 * price. Compare the pre-tax subtotal and currency with what the server
 * priced for this wave.
 */
export function sessionMatchesWavePrice(
  session: any,
  wave: { priceCents: number | null; currency: string | null },
): boolean {
  if (wave.priceCents == null) return true;
  const subtotal = Number(session?.amount_subtotal);
  const sameCurrency = !wave.currency || String(session?.currency).toLowerCase() === String(wave.currency).toLowerCase();
  return subtotal === wave.priceCents && sameCurrency;
}

/** An empty draft invoice. Save its id before adding the line, so a retry never makes a second one. */
export async function createDraftInvoice(args: { customerId: string; currency: string; description: string; dueDays: number; metadata: Record<string, string>; idempotencyKey: string }) {
  const invoice = await stripeRequest("/v1/invoices", {
    customer: args.customerId, currency: args.currency, collection_method: "send_invoice", days_until_due: args.dueDays, auto_advance: false,
    automatic_tax: { enabled: true }, pending_invoice_items_behavior: "exclude", description: args.description,
    account_tax_ids: [sellerTaxIdObject()], footer: "Gary Best Consulting. GST/HST registration 70420 3017 RT0001.", metadata: args.metadata,
  }, args.idempotencyKey);
  return String(invoice.id);
}

/** Adds the single line, then finalizes and emails the invoice. Safe to repeat after a failure part-way. */
export async function sendInvoice(args: { invoiceId: string; customerId: string; amountCents: number; currency: string; description: string }) {
  let invoice = await retrieveInvoice(args.invoiceId);
  if (invoice.status === "draft") {
    if (!invoice.lines?.data?.length) {
      await stripeRequest("/v1/invoiceitems", { customer: args.customerId, invoice: args.invoiceId, amount: args.amountCents, currency: args.currency, description: args.description, tax_behavior: "exclusive", tax_code: JJ_TAX_CODE }, `item-${args.invoiceId}`);
    }
    invoice = await stripeRequest(`/v1/invoices/${encodeURIComponent(args.invoiceId)}/finalize`, { auto_advance: true });
    if (Number(invoice.subtotal) !== args.amountCents) throw new Error(`Invoice ${args.invoiceId} subtotal ${invoice.subtotal} does not match ${args.amountCents}`);
    await stripeRequest(`/v1/invoices/${encodeURIComponent(args.invoiceId)}/send`, {});
  }
  return { url: invoice.hosted_invoice_url ? String(invoice.hosted_invoice_url) : null, paid: invoice.status === "paid" };
}

export const voidInvoice = (id: string) => stripeRequest(`/v1/invoices/${encodeURIComponent(id)}/void`, {});
export const retrieveInvoice = (id: string) => stripeGet(`/v1/invoices/${encodeURIComponent(id)}`);
export const retrieveCheckoutSession = (sessionId: string) => stripeGet(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);

async function stripeGet(path: string): Promise<any> {
  const token = stripeAuthToken();
  if (!token) throw new Error("Stripe is not configured (missing secret key credential).");
  const res = await fetch(`${stripeBaseUrl()}${path}`, {
    headers: { Authorization: `Bearer ${token}`, "Stripe-Version": STRIPE_API_VERSION },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message || `Stripe API error (${res.status})`);
  return json;
}

// ---------------------------------------------------------------------------
// Webhook signature verification (Stripe-Signature header, HMAC-SHA256)
// ---------------------------------------------------------------------------
export function verifyStripeWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds = 300,
): { valid: boolean; reason?: string } {
  if (!signatureHeader) return { valid: false, reason: "missing Stripe-Signature header" };
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => {
      const [k, v] = kv.split("=");
      return [k, v];
    }),
  );
  const timestamp = parts["t"];
  const signature = parts["v1"];
  if (!timestamp || !signature) return { valid: false, reason: "malformed Stripe-Signature header" };

  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const expected = crypto.createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");

  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(signature, "utf8");
  const sigMatches = expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
  if (!sigMatches) return { valid: false, reason: "signature mismatch" };

  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (age > toleranceSeconds) return { valid: false, reason: "timestamp outside tolerance" };

  return { valid: true };
}
