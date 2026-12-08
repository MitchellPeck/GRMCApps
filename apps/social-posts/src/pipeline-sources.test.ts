import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Pool } from "pg";
import { cutoffDate, pickCampaign, resolveSource } from "./pipeline/sources";
import { CampaignSummary } from "./mailchimp";

const c = (id: string, createdAt: string): CampaignSummary => ({
  id, subject: "Grace Notes " + id, status: "sent", archiveUrl: "https://x/" + id, sentAt: createdAt, createdAt,
  issueDate: "", isDraft: false, dateLine: "",
});
// Newest first, as listCampaigns returns them.
const list = [c("oct25", "2026-10-23T14:00:00Z"), c("oct18", "2026-10-16T14:00:00Z"), c("oct11", "2026-10-09T14:00:00Z")];

test("the Sunday on or after a post's date", () => {
  assert.equal(cutoffDate("followingSunday", "2026-10-21"), "2026-10-25", "Wednesday → that Sunday");
  assert.equal(cutoffDate("followingSunday", "2026-10-25"), "2026-10-25", "a Sunday is its own cutoff");
  assert.equal(cutoffDate("postDate", "2026-10-21"), "2026-10-21");
  assert.equal(cutoffDate("latest", "2026-10-21"), null);
  assert.equal(cutoffDate("followingSunday", null), null, "no date: no cutoff");
});

test("picking the issue, as the Wednesday and Friday runs did", () => {
  assert.equal(pickCampaign(list, "latest", "2026-10-14")?.id, "oct25");
  assert.equal(pickCampaign(list, "followingSunday", "2026-10-14")?.id, "oct18", "Wed Oct 14 gets the issue made by Sun Oct 18");
  assert.equal(pickCampaign(list, "followingSunday", "2026-10-07")?.id, "oct11", "Wed Oct 7 gets the issue made by Sun Oct 11");
  assert.equal(pickCampaign(list, "postDate", "2026-10-20")?.id, "oct18");
  assert.equal(pickCampaign(list, "followingSunday", null)?.id, "oct25", "no publish date: newest");
  assert.equal(pickCampaign(list, "postDate", "2026-01-01")?.id, "oct25", "nothing old enough: newest, as the run did");
  assert.equal(pickCampaign([], "latest", null), null);
});

// The church website's issues (Grace Notes is written there now). Invented words only.
const sitePool = { query: async (_sql: string, params: string[]) => {
  const settings: Record<string, string> = { site_api_url: "https://api.example.org", site_api_key: "k".repeat(32) };
  return { rows: settings[params[0]] ? [{ value: settings[params[0]] }] : [] };
} } as unknown as Pool;
const siteRow = (id: string, issueDate: string, status: string, goesOutAt: string | null = null) =>
  ({ id, title: "Grace Notes " + id, issueDate, status, goesOutAt, url: "https://site.example.org/grace-notes" });
const siteRows = [siteRow("dec16", "2026-12-16", "draft"), siteRow("dec9", "2026-12-09", "draft"), siteRow("dec2", "2026-12-02", "sent", "2026-12-02T23:00:00Z")];
function siteFetch(asked: string[], rows = siteRows): typeof fetch {
  return (async (url: any) => {
    const path = new URL(String(url)).pathname;
    asked.push(path);
    const body = path.endsWith("/grace-notes")
      ? { issues: rows }
      : { issue: { ...rows.find((r) => path.endsWith("/" + r.id)), text: "The words of " + path.split("/").pop() } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

test("a Grace Notes post drafts from that week's website issue", async () => {
  const asked: string[] = [];
  const s = await resolveSource(sitePool, { kind: "gracenotes" }, null, "2026-12-09", undefined, siteFetch(asked));
  assert.deepEqual(s, {
    kind: "gracenotes", id: "dec9", title: "Grace Notes dec9", url: "https://site.example.org/grace-notes", date: "2026-12-09",
    dateLine: "Issue Dec 9, 2026 · draft", content: "The words of dec9", isDraft: true,
  });
  assert.deepEqual(asked, ["/social-posts/grace-notes", "/social-posts/grace-notes/dec9"]);
});

test("a picked issue wins over the week's", async () => {
  const asked: string[] = [];
  const s = await resolveSource(sitePool, { kind: "gracenotes" }, { kind: "gracenotes", id: "dec2" }, "2026-12-09", undefined, siteFetch(asked));
  assert.equal(s?.id, "dec2");
  assert.equal(s?.isDraft, false);
  assert.equal(s?.dateLine, "Issue Dec 2, 2026 · sent Dec 2, 2026");
  assert.deepEqual(asked, ["/social-posts/grace-notes/dec2"], "the list isn't needed");
});

test("an issue picked on a post counts whatever the event's source is, except 'none'", async () => {
  const asked: string[] = [];
  const ref = { kind: "gracenotes" as const, id: "dec2" };
  assert.equal((await resolveSource(sitePool, { kind: "mailchimp", subjectContains: "grace notes" }, ref, "2026-12-09", undefined, siteFetch(asked)))?.id, "dec2");
  assert.equal(await resolveSource(sitePool, { kind: "none" }, ref, "2026-12-09", undefined, siteFetch(asked)), null, "'none' on the post still outranks a stored issue");
});

test("the website has no issues yet", async () => {
  await assert.rejects(resolveSource(sitePool, { kind: "gracenotes" }, null, "2026-12-09", undefined, siteFetch([], [])),
    { message: "The church website has no Grace Notes issues yet." });
});
