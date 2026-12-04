const APPROVALS = "http://approvals:3000";

/**
 * The signed-in user's own identity headers, exactly as the hub sent them
 * (`forwardedAuthHeaders(req)`), signature included. Approvals applies its
 * normal auth to them, and this app cannot speak for anyone the hub has not
 * just vouched for.
 */
export type CallerAuth = Record<string, string>;

export async function listApprovedImages(auth: CallerAuth): Promise<Array<{ id: number; title: string; currentVersion: number }>> {
  const res = await fetch(`${APPROVALS}/api/approved`, { headers: auth });
  const data: any = await res.json();
  if (!data.ok) throw new Error(data.error || "Could not list approved images.");
  return data.images;
}

export async function getApprovedImageBytes(auth: CallerAuth, imageId: number): Promise<{ bytes: Buffer; contentType: string }> {
  const res = await fetch(`${APPROVALS}/api/approved/${imageId}/image`, { headers: auth });
  if (!res.ok) throw new Error(`Could not fetch approved image (${res.status}).`);
  const contentType = res.headers.get("content-type") || "application/octet-stream";
  const bytes = Buffer.from(await res.arrayBuffer());
  return { bytes, contentType };
}
