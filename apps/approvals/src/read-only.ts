// Sign-off has moved to the GRMC Online admin. With APPROVALS_READ_ONLY=1 this
// app only shows what it holds: every request that could change something is
// refused here, in one place, before its handler (or its upload) is read.
// Unset, nothing here does anything.
import { FastifyReply, FastifyRequest } from "fastify";

type Env = Record<string, string | undefined>;

export const READ_ONLY_ERROR =
  "This Approvals app is now read-only. Sign-off has moved to the GRMC Online admin: " +
  "ask for sign-off and decide requests in its Sign-off section.";

export function readOnlyOn(env: Env = process.env): boolean {
  return (env.APPROVALS_READ_ONLY ?? "").trim() === "1";
}

/** Methods that only read. Everything else is a change. */
export const SAFE_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS"];

/**
 * Changes that are still allowed while read-only, as "METHOD /route/path".
 * Empty on purpose: this app has no sign-in or sign-out of its own (the hub
 * does that), so nothing needs to get through. read-only.test.ts fails if a
 * route that isn't a read is neither refused nor listed here.
 */
export const READ_ONLY_ALLOWED: readonly string[] = [];

export function changeAllowed(method: string, routePath: string | undefined): boolean {
  const m = method.toUpperCase();
  if (SAFE_METHODS.includes(m)) return true;
  return routePath !== undefined && READ_ONLY_ALLOWED.includes(`${m} ${routePath}`);
}

/** An onRequest hook for the whole app. */
export function refuseChanges(on: boolean) {
  return async function (req: FastifyRequest, reply: FastifyReply) {
    if (!on) return;
    if (changeAllowed(req.method, req.routeOptions?.url)) return;
    return reply.code(403).send({ ok: false, readOnly: true, error: READ_ONLY_ERROR });
  };
}
