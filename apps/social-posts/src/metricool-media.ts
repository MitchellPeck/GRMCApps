// The images (or videos) a Metricool send carries, made ready for Metricool:
// an Approvals file is copied to R2 first (Metricool needs a public URL), and
// every URL goes through Metricool's normalize step. Dependencies are passed
// in so the order and the mapping can be tested without the network.
import { decodeImageDataUrl } from "./r2";

export interface SendMediaInput {
  /** What the send box had ticked, in the order it should go out. */
  media?: Array<{ approvedImageId?: string; imageUrl?: string }>;
  // The single-image fields the send box used before carousels.
  imageUrl?: string; approvedImageId?: string; imageData?: string;
}
export interface SendMediaDeps {
  approvedBytes: (id: number) => Promise<{ bytes: Buffer; contentType: string }>;
  toR2: (bytes: Buffer, contentType: string, seed: string) => Promise<string>;
  normalize: (publicUrl: string) => Promise<string>;
}

export async function gatherSendMedia(b: SendMediaInput, deps: SendMediaDeps): Promise<string[]> {
  const picks = (b.media && b.media.length ? b.media : [{ approvedImageId: b.approvedImageId, imageUrl: b.imageUrl }])
    .filter((m) => m && ((m.approvedImageId && String(m.approvedImageId).trim()) || (m.imageUrl && m.imageUrl.trim())));
  const out: string[] = [];
  if (b.imageData) {
    const { bytes, contentType } = decodeImageDataUrl(b.imageData);
    out.push(await deps.normalize(await deps.toR2(bytes, contentType, `upload-${Date.now()}`)));
  }
  for (const m of picks) {
    if (m.approvedImageId) {
      const { bytes, contentType } = await deps.approvedBytes(Number(m.approvedImageId));
      out.push(await deps.normalize(await deps.toR2(bytes, contentType, `${m.approvedImageId}-${Date.now()}`)));
    } else {
      out.push(await deps.normalize(m.imageUrl!.trim()));
    }
  }
  return out;
}

/**
 * The files of the graphics shared by the group of this post's event, for a post that has no file of its
 * own. Done graphics and ones still waiting on a file both count only once they have a file.
 */
export async function gatherGroupSendMedia(
  db: { query: (sql: string, vals?: unknown[]) => Promise<{ rows: any[] }> }, contentItemId: string,
): Promise<Array<{ approvedImageId?: string; imageUrl?: string }>> {
  const r = await db.query(
    `SELECT ma.approval_id, ma.file_link, ma.file_type
       FROM content_items ci
       JOIN events e ON e.id = ci.event_id
       JOIN media_assets ma ON ma.group_id = e.group_id
      WHERE ci.id = $1 AND (ma.approval_id IS NOT NULL OR (ma.file_link <> '' AND ma.file_type <> ''))
      ORDER BY ma.created_at, ma.id`, [contentItemId]);
  return r.rows.map((x) => (x.approval_id != null ? { approvedImageId: String(x.approval_id) } : { imageUrl: String(x.file_link) }));
}
