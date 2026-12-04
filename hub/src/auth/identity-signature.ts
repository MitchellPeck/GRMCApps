// The hub vouches for the identity headers it hands to apps. Traefik strips
// X-Auth-* from the browser's request, but anything already on the Docker
// network can call an app directly and write its own; a signature it cannot
// forge is what tells the two apart. apps/*/src/identity.ts is the verifying
// side, and both carry the same test vector so they cannot drift.
import { createHmac } from "node:crypto";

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

/**
 * The headers /auth/verify answers with. Without a secret they are exactly the
 * four the hub has always sent; with one, a timestamp and a signature are added.
 */
export function identityHeaders(
  who: { userId: string; email: string; name: string; roles: string },
  secret: string,
  nowMs: number = Date.now()
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Auth-User-Id": who.userId,
    "X-Auth-Email": who.email,
    "X-Auth-Name": who.name,
    "X-Auth-Roles": who.roles,
  };
  if (!secret) return headers;
  const timestamp = String(Math.floor(nowMs / 1000));
  headers["X-Auth-Timestamp"] = timestamp;
  headers["X-Auth-Signature"] = signIdentity(secret, { ...who, timestamp });
  return headers;
}
