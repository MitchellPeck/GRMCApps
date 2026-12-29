// Email via Resend, for the digest and its test send. The send contract is copied from apps/expenses/src/mailer.ts.
export type FetchFn = typeof fetch;
export type SendResult = { ok: true } | { ok: false; error: string };

export async function sendMail(
  fetchFn: FetchFn,
  cfg: { key: string; from: string },
  msg: { to: string; subject: string; text: string; idempotencyKey?: string },
): Promise<SendResult> {
  try {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.key}`,
        "content-type": "application/json",
        ...(msg.idempotencyKey ? { "idempotency-key": msg.idempotencyKey } : {}),
      },
      body: JSON.stringify({ from: cfg.from, to: [msg.to], subject: msg.subject, text: msg.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true };
    const detail = await res.text().catch(() => "");
    return { ok: false, error: `Resend ${res.status}: ${detail.slice(0, 300)}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message || "Could not reach Resend." };
  }
}
