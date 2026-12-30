// ---------------------------------------------------------------------------
// Wise: drafts a batch of transfers and reads their status.
//
// This file must never call Wise's funding endpoints (.../payments). A drafted
// batch moves no money until Gary approves it in his own Wise account.
// ---------------------------------------------------------------------------
const base = () => (process.env.WISE_API_URL || "https://api.wise.com/2026Q4").replace(/\/+$/, "");
export const isWiseConfigured = () => !!process.env.WISE_API_TOKEN?.trim();

/** `refused` means Wise answered and said no. Otherwise the outcome is unknown and the same request must be repeated. */
export class WiseError extends Error { constructor(message: string, public refused: boolean) { super(message); } }

async function call(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<any> {
  if (!isWiseConfigured()) throw new WiseError("Wise is not connected yet.", true);
  let res: Response;
  try {
    res = await fetch(base() + path, { method, signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${process.env.WISE_API_TOKEN!.trim()}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  } catch { throw new WiseError("Wise could not be reached.", false); }
  const json: any = await res.json().catch(() => null);
  if (res.ok && json) return json;
  const detail = json?.errors?.[0]?.message ?? json?.message ?? json?.error_description ?? "";
  throw new WiseError(`Wise answered ${res.status}${detail ? `: ${String(detail).slice(0, 200)}` : ""}`, [400, 404, 409, 422].includes(res.status));
}

let profile: { token: string; id: string } | null = null;
async function profileId(): Promise<string> {
  const token = process.env.WISE_API_TOKEN!;
  if (profile?.token === token) return profile.id;
  const business = ((await call("GET", "/profiles")) as any[]).filter((p) => String(p.type).toUpperCase() === "BUSINESS");
  if (business.length !== 1) throw new WiseError("The Wise token must belong to one business account.", true);
  profile = { token, id: String(business[0].id) };
  return profile.id;
}

export interface WiseRecipient { id: string; label: string; currency: string }
export async function listRecipients(): Promise<WiseRecipient[]> {
  if (!isWiseConfigured()) throw new WiseError("Wise is not connected yet.", true);
  const id = await profileId(), found: WiseRecipient[] = [];
  let next: unknown = null;
  for (let page = 0; page < 25; page++) {
    const r = await call("GET", `/accounts?profileId=${id}&active=true&size=20${next ? `&seekPosition=${encodeURIComponent(String(next))}` : ""}`);
    for (const a of r.content ?? []) if (!a.ownedByCustomer) found.push({ id: String(a.id), currency: a.currency, label: [a.name?.fullName, a.currency, a.accountSummary].filter(Boolean).join(" · ").slice(0, 160) });
    if (!r.seekPositionForNext || r.seekPositionForNext === next || !r.content?.length) break;
    next = r.seekPositionForNext;
  }
  return found.sort((a, b) => a.label.localeCompare(b.label));
}

export const createBatch = async (name: string): Promise<string> => String((await call("POST", `/profiles/${await profileId()}/batch-groups`, { sourceCurrency: "CAD", name })).id);
export const getBatch = async (batchId: string): Promise<{ status: string; version: number; transferIds: string[] }> => {
  const b = await call("GET", `/profiles/${await profileId()}/batch-groups/${encodeURIComponent(batchId)}`);
  return { status: b.status, version: b.version, transferIds: (b.transferIds ?? []).map(String) };
};
export async function closeBatch(batchId: string) {
  const b = await getBatch(batchId);
  if (b.status === "NEW") await call("PATCH", `/profiles/${await profileId()}/batch-groups/${encodeURIComponent(batchId)}`, { status: "COMPLETED", version: b.version });
  else if (b.status !== "COMPLETED") throw new WiseError(`The Wise batch is ${b.status}.`, false);
}
/** Repeating this with the same transactionId returns the same transfer, so a retry cannot pay twice. */
export async function addTransfer(batchId: string, t: { recipientId: string; recipientCurrency: string; currency: string; cents: number; reference: string; transactionId: string }): Promise<string> {
  const id = await profileId();
  // The payee receives the exact amount, unless a CAD invoice goes to an account in another currency: then that amount is converted.
  const amount = t.recipientCurrency.toUpperCase() === t.currency.toUpperCase() ? { targetAmount: t.cents / 100 } : { sourceAmount: t.cents / 100 };
  const quote = await call("POST", `/profiles/${id}/quotes`, { sourceCurrency: "CAD", targetCurrency: t.recipientCurrency.toUpperCase(), ...amount, targetAccount: Number(t.recipientId) });
  const transfer = await call("POST", `/profiles/${id}/batch-groups/${encodeURIComponent(batchId)}/transfers`, { targetAccount: Number(t.recipientId), quoteUuid: quote.id, customerTransactionId: t.transactionId, details: { reference: t.reference } });
  return String(transfer.id);
}
export async function getTransfer(id: string): Promise<{ status: string; cadCents: number | null }> {
  const t = await call("GET", `/transfers/${encodeURIComponent(id)}`);
  return { status: String(t.status), cadCents: t.sourceCurrency === "CAD" && Number.isFinite(Number(t.sourceValue)) ? Math.round(Number(t.sourceValue) * 100) : null };
}
