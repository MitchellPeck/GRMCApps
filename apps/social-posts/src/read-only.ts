// Social has moved to the GRMC Online admin. With SOCIALPOSTS_READ_ONLY=1 this
// app only shows what it holds: every request that could change something is
// refused here, in one place, before its handler (or its body) is read; the
// calendar feeds and the Claude connector are gone (410); and index.ts starts
// none of the clocks (see startup.ts), so nothing is sent, synced or emailed.
// Unset, nothing here does anything.
import { FastifyReply, FastifyRequest } from "fastify";
import { CALLBACK_PATH } from "./youtube";

type Env = Record<string, string | undefined>;

export const READ_ONLY_ERROR =
  "Social Posts is read-only now: Social has moved to the GRMC Online admin, in its Social section.";

export const GONE_MESSAGE =
  "This link no longer works: Social has moved to the GRMC Online admin, in its Social section.";

export function readOnlyOn(env: Env = process.env): boolean {
  return (env.SOCIALPOSTS_READ_ONLY ?? "").trim() === "1";
}

/** Methods that only read. Everything else is a change. */
export const SAFE_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS"];

/** The token-gated paths outside the hub sign-in: the calendar feeds and the Claude connector. */
export const GONE_PREFIXES: readonly string[] = ["/ical/", "/mcp/"];

/**
 * Reads that hand out one of those links (and make its token if there is none
 * yet). The links are gone, so these are too.
 */
export const GONE_ROUTES: readonly string[] = ["GET /api/mcp", "GET /api/pipeline/ical"];

/**
 * Reads that change something all the same: the YouTube sign-in is a plain
 * link to Google, and its callback stores the channel's refresh token.
 */
export const REFUSED_READS: readonly string[] = ["GET /api/youtube/connect", `GET ${CALLBACK_PATH}`];

export type ReadOnlyAnswer = { code: 403 } | { code: 410 } | null;

/** What read-only mode says to a request, or null to let it through. */
export function readOnlyAnswer(method: string, path: string, routePath: string | undefined): ReadOnlyAnswer {
  const m = method.toUpperCase();
  if (GONE_PREFIXES.some((p) => path.startsWith(p))) return { code: 410 };
  // HEAD is answered by the GET route, so it is judged as that GET.
  const asRead = m === "HEAD" ? "GET" : m;
  const key = `${asRead} ${routePath ?? ""}`;
  if (routePath !== undefined && GONE_ROUTES.includes(key)) return { code: 410 };
  if (routePath !== undefined && REFUSED_READS.includes(key)) return { code: 403 };
  return SAFE_METHODS.includes(m) ? null : { code: 403 };
}

/** An onRequest hook for the whole app. */
export function refuseChanges(on: boolean) {
  return async function (req: FastifyRequest, reply: FastifyReply) {
    if (!on) return;
    const path = (req.raw.url ?? "").split("?")[0];
    const answer = readOnlyAnswer(req.method, path, req.routeOptions?.url);
    if (!answer) return;
    if (answer.code === 410) return reply.code(410).type("text/plain; charset=utf-8").send(GONE_MESSAGE);
    return reply.code(403).send({ ok: false, readOnly: true, error: READ_ONLY_ERROR });
  };
}
