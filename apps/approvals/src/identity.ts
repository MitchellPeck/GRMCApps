// Who is asking. This file is the same in every app (apps/*/src/identity.ts):
// change one, copy it to the others. hub/src/auth/identity-signature.ts is the
// signing side, and both carry the same test vector so they cannot drift.
import { createHmac, timingSafeEqual } from "node:crypto";
import { FastifyReply, FastifyRequest } from "fastify";

export interface Identity {
  email: string;
  name: string;
  /** A hub administrator (the Users screen's Administrator tick), from X-Auth-Roles. */
  isAdmin: boolean;
}

type Headers = Record<string, string | string[] | undefined>;
type Env = Record<string, string | undefined>;

/** Everything the hub's /auth/verify sets. App-to-app calls pass all of it on untouched. */
export const AUTH_HEADERS = [
  "x-auth-user-id", "x-auth-email", "x-auth-name", "x-auth-roles", "x-auth-timestamp", "x-auth-signature",
] as const;

/** How old (or how far ahead) a signature's timestamp may be. */
export const MAX_SKEW_SECONDS = 300;

// A header sent twice arrives as a list or a joined string; neither is what the hub signed.
const one = (headers: Headers, key: string): string => {
  const v = headers[key];
  return typeof v === "string" ? v : "";
};

export interface SignedParts {
  userId: string;
  email: string;
  name: string;
  roles: string;
  /** Unix seconds, as a string. */
  timestamp: string;
}

// Header values cannot contain a line break, so one field per line cannot be read two ways.
export function canonicalIdentity(p: SignedParts): string {
  return ["v1", p.userId, p.email, p.name, p.roles, p.timestamp].join("\n");
}

export function signIdentity(secret: string, parts: SignedParts): string {
  return createHmac("sha256", secret).update(canonicalIdentity(parts), "utf8").digest("hex");
}

export type Verified = { ok: true } | { ok: false; reason: string };

/** Checks the hub's signature over the identity headers. Pure: the secret and the clock come in. */
export function verifyIdentity(headers: Headers, secret: string, nowMs: number = Date.now()): Verified {
  if (!secret) return { ok: false, reason: "no secret configured" };
  const signature = one(headers, "x-auth-signature");
  const timestamp = one(headers, "x-auth-timestamp");
  if (!signature || !timestamp) return { ok: false, reason: "unsigned" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "bad timestamp" };
  if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > MAX_SKEW_SECONDS) return { ok: false, reason: "expired" };
  const expected = signIdentity(secret, {
    userId: one(headers, "x-auth-user-id"),
    email: one(headers, "x-auth-email"),
    name: one(headers, "x-auth-name"),
    roles: one(headers, "x-auth-roles"),
    timestamp,
  });
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature.trim().toLowerCase(), "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad signature" };
  return { ok: true };
}

/** AUTH_HEADER_SECRET is shared with the hub; nothing is rejected until AUTH_HEADER_ENFORCE=1. */
export function authConfig(env: Env = process.env): { secret: string; enforce: boolean } {
  return { secret: (env.AUTH_HEADER_SECRET ?? "").trim(), enforce: (env.AUTH_HEADER_ENFORCE ?? "").trim() === "1" };
}

// Anything that could make a path mean something else than it reads as never counts as open.
const TRICKY_PATH = /(^|\/)\.\.?(\/|$)|\/\/|\\|%2e|%2f|%5c/i;

/**
 * An onRequest hook for the whole app. With AUTH_HEADER_ENFORCE=1 every request
 * must carry the hub's signature, except paths `isOpen` names: the ones that sit
 * outside the hub's sign-in on purpose and check a token of their own. Without
 * enforcement it lets everything through, as before the hub signed anything.
 */
export function requireSignedIdentity(isOpen: (path: string) => boolean, env: Env = process.env) {
  const { secret, enforce } = authConfig(env);
  return async function (req: FastifyRequest, reply: FastifyReply) {
    if (!enforce) return;
    const path = (req.raw.url ?? "").split("?")[0];
    if (!TRICKY_PATH.test(path) && isOpen(path)) return;
    const checked = verifyIdentity(req.headers, secret);
    if (checked.ok) return;
    req.log.warn({ reason: checked.reason, path }, "request without a valid hub signature refused");
    return reply.code(401).send({ ok: false, error: "This request did not come through the hub sign-in." });
  };
}

// Identity headers are injected by Traefik forwardAuth (from the hub). The
// host is fully gated, so these are present on every real request; the routes
// that sit outside the gate carry a token instead and never read these.
export function getIdentity(req: FastifyRequest): Identity {
  return {
    email: one(req.headers, "x-auth-email"),
    name: one(req.headers, "x-auth-name"),
    isAdmin: one(req.headers, "x-auth-roles").split(",").some((r) => r.trim() === "admin"),
  };
}

/** The caller's own headers, signature included, for a call to another app on their behalf. */
export function forwardedAuthHeaders(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of AUTH_HEADERS) {
    const v = one(req.headers, key);
    if (v) out[key] = v;
  }
  return out;
}

export const ADMIN_ONLY_ERROR = "Only a hub administrator can change this. Ask whoever manages GRMC Apps.";

/** A preHandler: hub administrators only. */
export async function requireHubAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!getIdentity(req).isAdmin) return reply.code(403).send({ ok: false, error: ADMIN_ONLY_ERROR });
}
