import { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_TZ, addDays } from "../dates";
import { getSetting, setSetting } from "../settings";
import { buildCaptureIcs, buildPostsIcs } from "../pipeline/ical";
import { draftAll, draftCaptions, parseDraftRequest, resolveForDraft } from "../pipeline/caption";
import { checkPublished } from "../pipeline/publish-check";
import { syncMetricool } from "../pipeline/metricool-sync";
import { listDraftHistory } from "../pipeline/history";
import { planFromEpisode, proposeSeriesPlan, saveSeriesPlan } from "../pipeline/planning";
import { listCampaigns } from "../mailchimp";
import { listSiteIssues } from "../site-issues";
import { getEpisode, listEpisodes } from "../buzzsprout";
import { startEpisodeTranscript } from "../pipeline/episode-audio";
import { getApprovedImageBytes } from "../approvals-client";
import { MAX_UPLOAD_BYTES, storeUpload } from "../pipeline/uploads";
import { Readable } from "node:stream";
import { UploadError } from "../pipeline/sermon-files";
import { SermonRow, completeSermon, createSermon, durationLabel, getSermon, receiveChunk, retrySermon, sermonOpts } from "../pipeline/sermons";

/** A sermon for the editor: its state, length and a taste of the transcript (not all of it). */
function sermonSummary(s: SermonRow) {
  return { id: s.id, title: s.title, fileName: s.fileName, status: s.status, progress: s.progress, error: s.error,
           duration: s.durationSeconds ? durationLabel(s.durationSeconds) : "", excerpt: s.transcript.slice(0, 400) };
}
import { describeRule, occurrences, parseRecurrenceInput, parseRule } from "../pipeline/recurrence";
import {
  HORIZON_DAYS, createRecurrence, deleteRecurrence, getRecurrence, listRecurrences, materialize, updateRecurrence,
} from "../pipeline/recurring";
import { pool } from "../db";
import { Pool } from "pg";
import { FetchFn, sendMail } from "../gracenotes/mail";
import { listCalendars, loadBreezeConfig, tickedCalendars } from "../breeze";
import { applyRulesToEvent, listSeries, setSeriesMode, syncBreeze } from "../pipeline/breeze-sync";
import { createRule, deleteRule, listRules, updateRule } from "../pipeline/checklist-repo";
import { buildDigests, digestText } from "../pipeline/digest";
import { createEventMedia } from "../pipeline/repo";
import { addGroupName, addToGroup, createGroupMedia, getGroup, listGroups, removeGroupName, setDateTweak, takeOutOfGroup, updateGroup } from "../pipeline/groups";
import { forwardedAuthHeaders, getIdentity } from "../identity";
import { referenceDate } from "../schedule";
import { GAP_THRESHOLDS, PLATFORMS, UPCOMING_DAYS } from "../pipeline/config";
import { GRAPHIC_TYPES } from "../pipeline/graphic-types";
import {
  CONTENT_STATUSES, EVENT_KINDS, GATED_STATUSES, MEDIA_STATUSES, MEDIA_TYPES, READY_STATUSES,
  isIsoDate, parseContentInput, parseEventInput, parseMediaInput,
} from "../pipeline/rules";
import {
  clearEventReview, createContent, createEvent, createMedia, dashboardGaps, dashboardSummary, deleteContent, deleteEvent,
  deleteMedia, duplicateEvent, getContent, getEvent, listContent, listEvents, listMedia, updateContent, updateEvent,
  updateEventAndImage, updateMedia,
} from "../pipeline/repo";

const ICAL_SETTING = "pipeline_ical_token";

async function icalToken(): Promise<string> {
  let token = await getSetting(pool, ICAL_SETTING);
  if (!token) {
    token = randomBytes(24).toString("base64url");
    await setSetting(pool, ICAL_SETTING, token);
  }
  return token;
}

// Both feeds share the one secret, each as everyone's or just yours.
async function feedUrls(req: FastifyRequest) {
  const base = `https://${req.hostname}/ical/${await icalToken()}`;
  const who = "?who=" + encodeURIComponent(getIdentity(req).email);
  return { url: `${base}/capture.ics`, mineUrl: `${base}/capture.ics${who}`,
           postsUrl: `${base}/posts.ics`, postsMineUrl: `${base}/posts.ics${who}` };
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type Query = Record<string, string | undefined>;

// Query-string filters, validated the same way bodies are: a malformed date or
// an unknown status is an error, never silently ignored.
function dateParam(q: Query, key: string): string | undefined {
  const v = q[key];
  if (!v) return undefined;
  if (!isIsoDate(v)) throw new Error(`"${key}" must be a date like 2026-11-01.`);
  return v;
}

function listParam(q: Query, key: string, allowed?: readonly string[]): string[] | undefined {
  const v = q[key];
  if (!v) return undefined;
  const list = v.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = allowed ? list.filter((s) => !allowed.includes(s)) : [];
  if (bad.length) throw new Error(`Unknown ${key}: ${bad.join(", ")}.`);
  return list;
}

const flag = (q: Query, key: string) => q[key] === "1" || q[key] === "true";

// Every route answers { ok: true, ... } or { ok: false, error }, like the rest
// of the app, so the client has one error path.
async function guard<T>(fn: () => Promise<T>): Promise<T | { ok: false; error: string }> {
  try { return await fn(); }
  catch (e) { return { ok: false, error: (e as Error).message }; }
}

export interface PipelineRouteOpts { db?: Pool; fetchFn?: FetchFn }

export async function pipelineRoutes(app: FastifyInstance, opts: PipelineRouteOpts = {}): Promise<void> {
  await app.register(breezeRoutes, opts);
  // The page's dropdowns and thresholds come from here, so they can never
  // drift from what the server accepts.
  app.get("/api/pipeline/meta", async () => guard(async () => ({
    ok: true,
    today: await referenceDate(pool),
    timezone: (await getSetting(pool, "default_timezone")) || DEFAULT_TZ,
    contentStatuses: CONTENT_STATUSES, mediaStatuses: MEDIA_STATUSES, mediaTypes: MEDIA_TYPES,
    eventKinds: EVENT_KINDS, platforms: PLATFORMS, gatedStatuses: GATED_STATUSES,
    readyStatuses: READY_STATUSES, thresholds: GAP_THRESHOLDS, upcomingDays: UPCOMING_DAYS,
    recurrenceHorizonDays: HORIZON_DAYS,
    graphicTypes: GRAPHIC_TYPES,
  })));

  // ── Events ──
  app.get("/api/pipeline/events", async (req) => guard(async () => {
    const q = req.query as Query;
    const archived = q.archived === undefined || q.archived === "all" ? undefined : flag(q, "archived");
    return { ok: true, events: await listEvents(pool, { archived }) };
  }));

  app.post("/api/pipeline/events", async (req) => guard(async () => {
    const input = parseEventInput(req.body, "create");
    if (!input.ok) return input;
    return { ok: true, event: await createEvent(pool, input.value) };
  }));

  app.get("/api/pipeline/events/:id", async (req) => guard(async () => {
    const r = await getEvent(pool, (req.params as { id: string }).id);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.patch("/api/pipeline/events/:id", async (req) => guard(async () => {
    const input = parseEventInput(req.body, "patch");
    if (!input.ok) return input;
    const id = (req.params as { id: string }).id;
    // The picture Grace Notes shows for this event (set by hand, from an upload).
    const image = (req.body as Record<string, unknown> | null)?.imageUrl;
    if (image !== undefined && typeof image !== "string") return { ok: false as const, error: "imageUrl must be text." };
    // A grouped event's edit (a new date, archiving) can move its group's next date.
    const r = await updateEventAndImage(pool, id, input.value, image === undefined ? undefined : (image as string).trim(), await referenceDate(pool));
    return r.ok ? { ok: true, event: r.value } : r;
  }));

  // The admin has looked at a Grace Notes marker ("New from…"); clear it.
  app.post("/api/pipeline/events/:id/reviewed", async (req) => guard(async () => {
    const r = await clearEventReview(pool, (req.params as { id: string }).id);
    return r.ok ? { ok: true } : r;
  }));

  app.delete("/api/pipeline/events/:id", async (req) => guard(async () => {
    const r = await deleteEvent(pool, (req.params as { id: string }).id, await referenceDate(pool));
    return r.ok ? { ok: true } : r;
  }));

  // ── Content items ──
  app.get("/api/pipeline/content", async (req) => guard(async () => {
    const q = req.query as Query;
    // Recurring posts exist HORIZON_DAYS ahead; looking further out (paging
    // the calendar forward) generates the occurrences that range needs.
    const to = dateParam(q, "to");
    const today = await referenceDate(pool);
    if (to && to > addDays(today, HORIZON_DAYS)) await materialize(pool, today, to);
    const items = await listContent(pool, {
      from: dateParam(q, "from"), to: dateParam(q, "to"), eventId: q.eventId || undefined,
      platform: q.platform || undefined, statuses: listParam(q, "status", CONTENT_STATUSES),
      ownerEmail: q.ownerEmail || undefined, ids: listParam(q, "ids"),
      undated: flag(q, "undated"), includeCancelled: flag(q, "includeCancelled"),
    });
    return { ok: true, items };
  }));

  app.post("/api/pipeline/content", async (req) => guard(async () => {
    const input = parseContentInput(req.body, "create");
    if (!input.ok) return input;
    const r = await createContent(pool, input.value, getIdentity(req).email);
    return r.ok ? { ok: true, item: r.value } : r;
  }));

  app.get("/api/pipeline/content/:id", async (req) => guard(async () => {
    const r = await getContent(pool, (req.params as { id: string }).id);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.patch("/api/pipeline/content/:id", async (req) => guard(async () => {
    const input = parseContentInput(req.body, "patch");
    if (!input.ok) return input;
    const scope = (req.body as { scope?: string } | null)?.scope === "future" ? "future" : "this";
    const r = await updateContent(pool, (req.params as { id: string }).id, input.value, scope);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.delete("/api/pipeline/content/:id", async (req) => guard(async () => {
    const r = await deleteContent(pool, (req.params as { id: string }).id);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  // Drafts from the editor's current (possibly unsaved) state; logs it when the post exists.
  app.post("/api/pipeline/draft-caption", async (req) => guard(async () => {
    const input = parseDraftRequest(req.body);
    if (!input.ok) return input;
    const r = await draftCaptions(pool, input.value, getIdentity(req).email);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  // What Draft with Claude would use, for the editor's source panel. A source
  // service failing is reported here, not raised: pasting by hand still works.
  app.post("/api/pipeline/source/preview", async (req) => guard(async () => {
    const input = parseDraftRequest(req.body, { preview: true });
    if (!input.ok) return input;
    try {
      const { effective, source } = await resolveForDraft(pool, input.value);
      const { content, transcript, ...rest } = source || ({} as Record<string, string>);
      return { ok: true, effective: { source: effective.source, sourceFrom: effective.sourceFrom, instructions: effective.instructions, from: effective.from },
               source: source ? { ...rest, excerpt: (content || "").slice(0, 400) } : null };
    } catch (e) {
      return { ok: true, effective: null, source: null, error: (e as Error).message };
    }
  }));

  app.get("/api/pipeline/sources/campaigns", async (req) => guard(async () => {
    const subject = String((req.query as Query).subject || "").trim();
    if (!subject) return { ok: false, error: "Say which campaigns: text their subject contains." };
    return { ok: true, campaigns: await listCampaigns(pool, subject) };
  }));

  // Grace Notes issues on the church website, newest first, to pick another from.
  app.get("/api/pipeline/sources/issues", async () => guard(async () => ({ ok: true, issues: await listSiteIssues(pool) })));

  app.get("/api/pipeline/sources/episodes", async () => guard(async () => ({ ok: true, episodes: await listEpisodes(pool) })));

  app.get("/api/pipeline/content/:id/drafts", async (req) => guard(async () =>
    ({ ok: true, drafts: await listDraftHistory(pool, (req.params as { id: string }).id) })));

  app.post("/api/pipeline/draft-all", async (req) => guard(async () => {
    const ids = (req.body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || !ids.every((i) => typeof i === "string")) return { ok: false, error: "Say which posts to draft." };
    return { ok: true, results: await draftAll(pool, ids as string[], getIdentity(req).email) };
  }));

  // Thumbnails of approved files for media items (the list itself is
  // /api/metricool/approved-images). Fetched as the signed-in person, so
  // Approvals applies its own access rules.
  app.get("/api/pipeline/approved/:id/image", async (req, reply) => {
    try {
      const { bytes, contentType } = await getApprovedImageBytes(forwardedAuthHeaders(req), Number((req.params as { id: string }).id));
      reply.header("content-type", contentType).header("cache-control", "private, max-age=300");
      return reply.send(bytes);
    } catch (e) {
      return reply.code(404).send({ ok: false, error: (e as Error).message });
    }
  });

  app.post("/api/pipeline/events/:id/duplicate", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { name?: string; startDate?: string; shiftDays?: number };
    if (b.startDate && !isIsoDate(b.startDate)) return { ok: false, error: "The new start date must be a date like 2027-07-10." };
    const r = await duplicateEvent(pool, (req.params as { id: string }).id, {
      name: String(b.name || "").trim(), startDate: b.startDate || null,
      shiftDays: b.shiftDays == null ? null : Number(b.shiftDays),
    }, getIdentity(req).email);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.post("/api/pipeline/events/:id/plan-episode", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { episodeId?: string | number; angles?: unknown };
    if (!b.episodeId) return { ok: false, error: "Pick an episode." };
    const angles = Array.isArray(b.angles) ? b.angles.map(String) : [];
    const r = await planFromEpisode(pool, (req.params as { id: string }).id, String(b.episodeId), angles,
      getIdentity(req).email, await referenceDate(pool));
    return r.ok ? { ok: true, items: r.value } : r;
  }));

  app.post("/api/pipeline/events/:id/plan-series/propose", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { count?: number; cadence?: string; startDate?: string };
    const r = await proposeSeriesPlan(pool, (req.params as { id: string }).id,
      { count: Number(b.count), cadence: String(b.cadence || "weekly"), startDate: String(b.startDate || "") });
    return r.ok ? { ok: true, posts: r.value } : r;
  }));

  app.post("/api/pipeline/events/:id/plan-series", async (req) => guard(async () => {
    const posts = (req.body as { posts?: unknown } | null)?.posts;
    if (!Array.isArray(posts)) return { ok: false, error: "There's no plan to save." };
    const r = await saveSeriesPlan(pool, (req.params as { id: string }).id, posts as any[], getIdentity(req).email);
    return r.ok ? { ok: true, items: r.value } : r;
  }));

  // ── Recurring posts ──
  app.get("/api/pipeline/recurrences", async () => guard(async () =>
    ({ ok: true, recurrences: await listRecurrences(pool, await referenceDate(pool)) })));

  app.get("/api/pipeline/recurrences/:id", async (req) => guard(async () => {
    const r = await getRecurrence(pool, (req.params as { id: string }).id, await referenceDate(pool));
    return r ? { ok: true, recurrence: r } : { ok: false, error: "Recurring post not found." };
  }));

  // What a rule would produce, so the form can show the next few dates as you type.
  app.post("/api/pipeline/recurrences/preview", async (req) => guard(async () => {
    const rule = parseRule((req.body as { rule?: unknown } | null)?.rule);
    if (!rule.ok) return rule;
    const today = await referenceDate(pool);
    return { ok: true, summary: describeRule(rule.value),
             dates: occurrences(rule.value, addDays(today, 400)).filter((d) => d >= today).slice(0, 5) };
  }));

  app.post("/api/pipeline/recurrences", async (req) => guard(async () => {
    const input = parseRecurrenceInput(req.body, "create");
    if (!input.ok) return input;
    const from = (req.body as { fromContentId?: string } | null)?.fromContentId || undefined;
    const r = await createRecurrence(pool, input.value, getIdentity(req).email, await referenceDate(pool), "", from);
    return r.ok ? { ok: true, recurrence: r.value } : r;
  }));

  app.patch("/api/pipeline/recurrences/:id", async (req) => guard(async () => {
    const input = parseRecurrenceInput(req.body, "patch");
    if (!input.ok) return input;
    const r = await updateRecurrence(pool, (req.params as { id: string }).id, input.value, await referenceDate(pool));
    return r.ok ? { ok: true, recurrence: r.value } : r;
  }));

  app.delete("/api/pipeline/recurrences/:id", async (req) => guard(async () => {
    const r = await deleteRecurrence(pool, (req.params as { id: string }).id, await referenceDate(pool));
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  // ── Calendar feeds (captures and posts) ──
  // The feed URL is the secret (calendar apps can't sign in), so it can be
  // reset, which breaks every existing subscription at once.
  app.get("/api/pipeline/ical", async (req) => guard(async () => ({ ok: true, ...(await feedUrls(req)) })));

  app.post("/api/pipeline/ical/reset", async (req) => guard(async () => {
    await setSetting(pool, ICAL_SETTING, randomBytes(24).toString("base64url"));
    return { ok: true, ...(await feedUrls(req)) };
  }));

  // Reached WITHOUT the hub login (its own Traefik router), so it checks the token itself.
  app.get("/ical/:token/capture.ics", async (req, reply) => {
    const { token } = req.params as { token: string };
    const stored = await getSetting(pool, ICAL_SETTING);
    if (!stored || !sameSecret(token, stored)) return reply.code(404).send("Not found");
    const who = String((req.query as Query).who || "").trim();
    const today = await referenceDate(pool);
    const media = await listMedia(pool, { from: addDays(today, -30), to: addDays(today, 365), assigneeEmail: who || undefined });
    reply.header("content-type", "text/calendar; charset=utf-8");
    reply.header("cache-control", "private, max-age=900");
    return buildCaptureIcs(media, {
      name: who ? "GRMC captures: " + who : "GRMC capture calendar",
      pageUrl: `https://${req.hostname}/pipeline#calendar`, stamp: new Date(),
    });
  });

  // Every dated post (not cancelled ones), same token and same ?who= as above.
  app.get("/ical/:token/posts.ics", async (req, reply) => {
    const { token } = req.params as { token: string };
    const stored = await getSetting(pool, ICAL_SETTING);
    if (!stored || !sameSecret(token, stored)) return reply.code(404).send("Not found");
    const who = String((req.query as Query).who || "").trim();
    const today = await referenceDate(pool);
    const items = await listContent(pool, { from: addDays(today, -30), to: addDays(today, 365), ownerEmail: who || undefined });
    reply.header("content-type", "text/calendar; charset=utf-8");
    reply.header("cache-control", "private, max-age=900");
    return buildPostsIcs(items, {
      name: who ? "GRMC posts: " + who : "GRMC posts",
      pageUrl: `https://${req.hostname}/#calendar`, stamp: new Date(),
      timezone: (await getSetting(pool, "default_timezone")) || DEFAULT_TZ,
    });
  });

  // A file uploaded for a media item arrives as its raw bytes (not base64),
  // with its name in a header; it's stored in R2 and the link returned.
  app.addContentTypeParser(/^(image|video)\//, { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES },
    (_req, body, done) => done(null, body));
  app.post("/api/pipeline/uploads", { bodyLimit: MAX_UPLOAD_BYTES }, async (req) => guard(async () => {
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    let name = "upload";
    try { name = decodeURIComponent(String(req.headers["x-file-name"] || "upload")); } catch { /* keep the default */ }
    return { ok: true, ...(await storeUpload(pool, bytes, type, name)) };
  }));

  // Run the Published check and the Metricool sync now (they also run every 30 minutes).
  app.post("/api/pipeline/publish-check", async () => guard(async () => {
    const hand = await checkPublished(pool);
    // As before, a Metricool failure isn't the button's failure: the note is on each card it left alone.
    const { error, ...counts } = await syncMetricool(pool);
    return { ok: true as const, ...counts, published: counts.published + hand.published, ...(error ? { metricoolError: error } : {}) };
  }));

  // "Check Metricool now" for one post: only its links, no imports.
  app.post("/api/pipeline/content/:id/metricool-sync", async (req) => guard(async () => {
    const { error, ...counts } = await syncMetricool(pool, { itemId: (req.params as { id: string }).id });
    return error ? { ok: false as const, error: "Couldn't check Metricool: " + error } : { ok: true as const, ...counts };
  }));

  // ── Sermon recordings ──
  // A recording arrives in 8 MB pieces (Cloudflare caps a request at 100 MB),
  // each streamed straight to the data volume.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  app.post("/api/pipeline/sermons", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { fileName?: string; size?: number; type?: string };
    const r = await createSermon(pool, { fileName: String(b.fileName || ""), size: Number(b.size), type: String(b.type || "") },
      getIdentity(req).email, sermonOpts());
    return r.ok ? { ok: true, sermon: sermonSummary(r.value), chunkBytes: r.value.chunkBytes } : r;
  }));

  app.put("/api/pipeline/sermons/:id/chunk", async (req, reply) => {
    try {
      const received = await receiveChunk(pool, (req.params as { id: string }).id, Number((req.query as Query).offset),
        req.body as Readable, sermonOpts());
      return { ok: true, received };
    } catch (e) {
      if (e instanceof UploadError) return reply.code(e.status).send({ ok: false, error: e.message, received: e.received });
      return reply.code(500).send({ ok: false, error: (e as Error).message });
    }
  });

  app.post("/api/pipeline/sermons/:id/complete", async (req) => guard(async () => {
    const r = await completeSermon(pool, (req.params as { id: string }).id, sermonOpts());
    return r.ok ? { ok: true, sermon: sermonSummary(r.value) } : r;
  }));

  app.get("/api/pipeline/sermons/:id", async (req) => guard(async () => {
    const s = await getSermon(pool, (req.params as { id: string }).id);
    return s ? { ok: true, sermon: sermonSummary(s) } : { ok: false, error: "That recording doesn't exist." };
  }));

  app.get("/api/pipeline/sermons/:id/transcript", async (req, reply) => {
    const s = await getSermon(pool, (req.params as { id: string }).id);
    if (!s) return reply.code(404).send("Not found");
    reply.header("content-type", "text/plain; charset=utf-8");
    return s.transcript || "(No transcript yet.)";
  });

  // Transcribe a podcast episode's audio again (it failed, or was re-uploaded to Buzzsprout).
  app.post("/api/pipeline/episodes/:id/transcribe", async (req) => guard(async () => {
    const ep = await getEpisode(pool, (req.params as { id: string }).id);
    if (!ep.audioUrl) return { ok: false, error: "Buzzsprout has no audio for that episode yet." };
    const s = await startEpisodeTranscript(pool, ep, sermonOpts(), { retry: true });
    return { ok: true, sermon: sermonSummary(s) };
  }));

  app.post("/api/pipeline/sermons/:id/retry", async (req) => guard(async () => {
    const r = await retrySermon(pool, (req.params as { id: string }).id, sermonOpts());
    return r.ok ? { ok: true, sermon: sermonSummary(r.value) } : r;
  }));

  // ── Media assets ──
  app.get("/api/pipeline/media", async (req) => guard(async () => {
    const q = req.query as Query;
    const media = await listMedia(opts.db ?? pool, {
      from: dateParam(q, "from"), to: dateParam(q, "to"), eventId: q.eventId || undefined,
      assigneeEmail: q.assigneeEmail || undefined, statuses: listParam(q, "status", MEDIA_STATUSES),
      unscheduled: flag(q, "unscheduled"), ids: listParam(q, "ids"), groupId: q.groupId || undefined,
    });
    return { ok: true, media };
  }));

  app.post("/api/pipeline/content/:id/media", async (req) => guard(async () => {
    const input = parseMediaInput(req.body, "create");
    if (!input.ok) return input;
    const r = await createMedia(pool, (req.params as { id: string }).id, input.value);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.patch("/api/pipeline/media/:id", async (req) => guard(async () => {
    const input = parseMediaInput(req.body, "patch");
    if (!input.ok) return input;
    const r = await updateMedia(pool, (req.params as { id: string }).id, input.value);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.delete("/api/pipeline/media/:id", async (req) => guard(async () => {
    const r = await deleteMedia(pool, (req.params as { id: string }).id);
    return r.ok ? { ok: true } : r;
  }));

  // ── Dashboard ── computed fresh from the same tables on every request.
  app.get("/api/pipeline/dashboard/summary", async () => guard(async () =>
    ({ ok: true, ...(await dashboardSummary(pool, await referenceDate(pool))) })));

  app.get("/api/pipeline/dashboard/gaps", async () => guard(async () =>
    ({ ok: true, ...(await dashboardGaps(pool, await referenceDate(pool))) })));

}

// ── Breeze sync, checklist rules, event media, digest test ──
async function breezeRoutes(app: FastifyInstance, opts: PipelineRouteOpts): Promise<void> {
  const db = opts.db ?? pool;
  const fetchFn = opts.fetchFn ?? fetch;
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;

  app.get("/api/pipeline/breeze/calendars", async () => guard(async () => {
    const cfg = await loadBreezeConfig(db);
    if (!cfg) return { ok: false, error: "Connect Breeze in Settings first." };
    return { ok: true, calendars: await listCalendars(cfg, fetchFn), ticked: await tickedCalendars(db) };
  }));

  app.post("/api/pipeline/breeze/sync", async () => guard(async () =>
    ({ ok: true, report: await syncBreeze(db, await referenceDate(db), fetchFn) })));

  app.get("/api/pipeline/breeze/series", async () => guard(async () => ({ ok: true, series: await listSeries(db) })));

  app.patch("/api/pipeline/breeze/series/:id", async (req) => guard(async () => {
    const mode = (req.body as { mode?: unknown } | null)?.mode;
    if (mode !== "series" && mode !== "each" && mode !== "ignore") return { ok: false, error: "Mode must be series, each or ignore." };
    const r = await setSeriesMode(db, id(req), mode);
    return r.ok ? { ok: true } : r;
  }));

  app.get("/api/pipeline/checklist-rules", async () => guard(async () => ({ ok: true, rules: await listRules(db) })));
  app.post("/api/pipeline/checklist-rules", async (req) => guard(async () => {
    const r = await createRule(db, req.body);
    return r.ok ? { ok: true, rule: r.value } : r;
  }));
  app.patch("/api/pipeline/checklist-rules/:id", async (req) => guard(async () => {
    const r = await updateRule(db, id(req), req.body);
    return r.ok ? { ok: true, rule: r.value } : r;
  }));
  app.delete("/api/pipeline/checklist-rules/:id", async (req) => guard(async () => {
    const r = await deleteRule(db, id(req));
    return r.ok ? { ok: true } : r;
  }));

  app.post("/api/pipeline/events/:id/apply-rules", async (req) => guard(async () => {
    const r = await applyRulesToEvent(db, id(req), await referenceDate(db));
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.post("/api/pipeline/events/:id/media", async (req) => guard(async () => {
    const input = parseMediaInput(req.body, "create");
    if (!input.ok) return input;
    const r = await createEventMedia(db, id(req), input.value);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  // ── Event groups ──
  app.get("/api/pipeline/groups", async () => guard(async () =>
    ({ ok: true, groups: await listGroups(db, await referenceDate(db)) })));

  app.get("/api/pipeline/groups/:id", async (req) => guard(async () => {
    const r = await getGroup(db, id(req));
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.patch("/api/pipeline/groups/:id", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { name?: unknown; details?: unknown; dateTweak?: unknown };
    if (b.name !== undefined && typeof b.name !== "string") return { ok: false, error: "Name must be text." };
    if (b.details !== undefined && typeof b.details !== "string") return { ok: false, error: "Details must be text." };
    if (b.dateTweak !== undefined && typeof b.dateTweak !== "boolean") return { ok: false, error: "The date switch must be on or off." };
    if (b.name !== undefined || b.details !== undefined) {
      const u = await updateGroup(db, id(req), { name: b.name as string | undefined, details: b.details as string | undefined });
      if (!u.ok) return u;
    }
    if (b.dateTweak !== undefined) {
      const t = await setDateTweak(db, id(req), b.dateTweak, await referenceDate(db));
      if (!t.ok) return t;
    }
    const r = await getGroup(db, id(req));
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.post("/api/pipeline/groups/:id/names", async (req) => guard(async () => {
    const name = (req.body as { name?: unknown } | null)?.name;
    if (typeof name !== "string" || !name.trim()) return { ok: false, error: "Type a name to add." };
    const r = await addGroupName(db, id(req), name.trim());
    if (!r.ok) return r;
    const g = await getGroup(db, id(req));
    return g.ok ? { ok: true, ...g.value } : g;
  }));

  // The group stops answering to a name (the key as the page lists it); events already in it stay.
  app.delete("/api/pipeline/groups/:id/names/:key", async (req) => guard(async () => {
    const r = await removeGroupName(db, id(req), (req.params as { key: string }).key);
    if (!r.ok) return r;
    const g = await getGroup(db, id(req));
    return g.ok ? { ok: true, ...g.value } : g;
  }));

  app.post("/api/pipeline/groups/:id/media", async (req) => guard(async () => {
    const input = parseMediaInput(req.body, "create");
    if (!input.ok) return input;
    const r = await createGroupMedia(db, id(req), input.value);
    return r.ok ? { ok: true, ...r.value } : r;
  }));

  app.post("/api/pipeline/events/:id/group", async (req) => guard(async () => {
    const b = (req.body ?? {}) as { groupId?: unknown; newName?: unknown };
    const today = await referenceDate(db);
    let r;
    if (typeof b.groupId === "string" && b.groupId) r = await addToGroup(db, id(req), { groupId: b.groupId }, today);
    else if (typeof b.newName === "string" && b.newName.trim()) r = await addToGroup(db, id(req), { newName: b.newName.trim() }, today);
    else return { ok: false, error: "Pick a group or type a name for a new one." };
    return r.ok ? { ok: true, group: r.value } : r;
  }));

  app.delete("/api/pipeline/events/:id/group", async (req) => guard(async () => {
    const r = await takeOutOfGroup(db, id(req), await referenceDate(db));
    return r.ok ? { ok: true } : r;
  }));

  // The signed-in user's own digest, sent now. It never touches digest_last_slot / digest_last_sent_at,
  // so the real Monday/Thursday send is unaffected.
  app.post("/api/pipeline/digest/test", async (req) => guard(async () => {
    const email = getIdentity(req).email.trim();
    if (!email) return { ok: false, error: "Sign in through the hub to send yourself a test." };
    const [key, from, base, owner, lastSent] = await Promise.all(
      ["resend_api_key", "mail_from", "public_base_url", "breeze_default_owner", "digest_last_sent_at"].map((k) => getSetting(db, k)));
    if (!key.trim() || !from.trim() || !base.trim()) return { ok: false, error: "Email isn't set up: add the Resend key, From address and public address in Settings." };
    const digests = await buildDigests(db, await referenceDate(db), lastSent.trim() || null, base, owner);
    const mine = digests.find((d) => d.to.toLowerCase() === email.toLowerCase());
    const mail = mine && digestText(mine);
    if (!mine || !mail) return { ok: true, message: "You have nothing to report right now, so no email was sent." };
    const r = await sendMail(fetchFn, { key: key.trim(), from: from.trim() }, { to: mine.to, ...mail });
    return r.ok ? { ok: true, message: `Sent to ${mine.to}.` } : { ok: false, error: r.error };
  }));
}
