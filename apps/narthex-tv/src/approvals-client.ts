// Approved graphics come from one of two places.
//
// With PLATFORM_APPROVALS_URL and PLATFORM_APPROVALS_TOKEN both set, from the
// GRMC Online platform, where Sign-off now lives: a service credential reads
// its approved gallery (GET <url>, GET <url>/<id>/image). Social Posts does the
// same.
//
// With either unset, from the old Approvals app, exactly as before: over the
// internal Docker network with the signed-in person's identity forwarded, never
// by reaching into its database.
const APPROVALS = process.env.APPROVALS_URL || "http://approvals:3000";

export interface ApprovedImage {
  id: number;
  title: string;
  currentVersion: number;
}

/**
 * The signed-in user's own identity headers, exactly as the hub sent them
 * (`forwardedAuthHeaders(req)`), signature included. The old Approvals app
 * applies its own authorisation to them, so this app never sees more than that
 * person may, and it cannot speak for anyone the hub has not just vouched for.
 * They are never sent to the platform, which has its own credential.
 */
export type CallerAuth = Record<string, string>;

type Env = Record<string, string | undefined>;
export interface ClientDeps {
  env?: Env;
  fetchFn?: typeof fetch;
}

export type PlatformApprovals =
  | { use: "old" }
  | { use: "platform"; url: string; token: string }
  | { use: "misconfigured"; reason: string };

/**
 * Where the approved graphics are read from. Pure. Both variables set = the
 * platform; anything less = the old app. An address the token must not be sent
 * to (not https, or carrying a query or sign-in of its own) is refused rather
 * than quietly falling back, so a typo is seen and not mistaken for the move.
 */
export function platformApprovals(env: Env = process.env): PlatformApprovals {
  const raw = (env.PLATFORM_APPROVALS_URL ?? "").trim();
  const token = (env.PLATFORM_APPROVALS_TOKEN ?? "").trim();
  if (!raw || !token) return { use: "old" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { use: "misconfigured", reason: "PLATFORM_APPROVALS_URL is not an address." };
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    return { use: "misconfigured", reason: "PLATFORM_APPROVALS_URL must start with https://." };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { use: "misconfigured", reason: "PLATFORM_APPROVALS_URL must be a plain address." };
  }
  return { use: "platform", url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`, token };
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

// The token goes in the Authorization header and nowhere else: not the address,
// not an error, not a log. A redirect is an error, so it is never carried on.
const bearer = (token: string, accept: string) => ({
  headers: { authorization: `Bearer ${token}`, accept },
  redirect: "error" as const,
});

/** Only a whole, sensible list counts. Anything else is a failed read, never an empty gallery. */
function parseApprovedList(body: unknown): ApprovedImage[] {
  const data = body as { ok?: unknown; images?: unknown } | null;
  if (!data || data.ok !== true || !Array.isArray(data.images)) {
    throw new Error("Sign-off's answer wasn't a list of approved graphics.");
  }
  return data.images.map((item) => {
    const { id, title, currentVersion } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof title !== "string") {
      throw new Error("Sign-off's answer wasn't a list of approved graphics.");
    }
    return { id, title, currentVersion: typeof currentVersion === "number" ? currentVersion : 1 };
  });
}

export async function listApprovedImages(auth: CallerAuth, deps: ClientDeps = {}): Promise<ApprovedImage[]> {
  const fetchFn = deps.fetchFn ?? fetch;
  const where = platformApprovals(deps.env);
  if (where.use === "misconfigured") throw new Error(where.reason);
  if (where.use === "platform") {
    return withTimeout(async (signal) => {
      const res = await fetchFn(where.url, { ...bearer(where.token, "application/json"), signal });
      if (res.status !== 200) throw new Error(`Sign-off answered ${res.status}.`);
      return parseApprovedList(await res.json());
    }, 10_000);
  }
  return withTimeout(async (signal) => {
    const res = await fetchFn(`${APPROVALS}/api/approved`, { headers: auth, signal });
    if (!res.ok) throw new Error(`Approvals answered ${res.status}.`);
    const data = (await res.json()) as { ok?: boolean; error?: string; images?: ApprovedImage[] };
    if (!data.ok) throw new Error(data.error || "Could not list approved graphics.");
    return data.images ?? [];
  }, 10_000);
}

export async function getApprovedImageBytes(
  auth: CallerAuth,
  imageId: number,
  deps: ClientDeps = {}
): Promise<{ bytes: Buffer; contentType: string }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const where = platformApprovals(deps.env);
  if (where.use === "misconfigured") throw new Error(where.reason);
  if (where.use === "platform") {
    if (!Number.isSafeInteger(imageId) || imageId <= 0) throw new Error("Could not fetch that graphic (404).");
    return withTimeout(async (signal) => {
      const res = await fetchFn(`${where.url}/${imageId}/image`, { ...bearer(where.token, "*/*"), signal });
      if (res.status !== 200) throw new Error(`Could not fetch that graphic (${res.status}).`);
      return {
        bytes: Buffer.from(await res.arrayBuffer()),
        contentType: res.headers.get("content-type") || "application/octet-stream",
      };
    }, 60_000);
  }
  return withTimeout(async (signal) => {
    const res = await fetchFn(`${APPROVALS}/api/approved/${imageId}/image`, {
      headers: auth,
      signal,
    });
    if (!res.ok) throw new Error(`Could not fetch that graphic (${res.status}).`);
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") || "application/octet-stream",
    };
  }, 60_000);
}

/** A filename for the imported bytes, from the content type Approvals sent. */
export function fileNameForApproval(title: string, contentType: string): string {
  const ext =
    contentType.includes("png") ? "png" :
    contentType.includes("webp") ? "webp" :
    contentType.includes("gif") ? "gif" :
    contentType.includes("avif") ? "avif" : "jpg";
  const stem = String(title || "approved")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60) || "approved";
  return `${stem}.${ext}`;
}
