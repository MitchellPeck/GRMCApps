// The paths that sit outside the hub sign-in on purpose, each gated on a token
// in the path that its route checks itself: the Claude connector (/mcp/<token>),
// the calendar feeds (/ical/<token>/…) and the Grace Notes contributor pages
// (/gn/<token>). /.well-known/ answers a plain 404 so Claude doesn't mistake a
// redirect for a sign-in. The same list as the social-ical, social-gn and
// social-mcp routers' rules in docker-compose.yml: keep the two in step.
const OPEN_PREFIXES = ["/mcp/", "/ical/", "/gn/", "/.well-known/"];

export function isOpenPath(path: string): boolean {
  return path === "/healthz" || OPEN_PREFIXES.some((prefix) => path.startsWith(prefix));
}
