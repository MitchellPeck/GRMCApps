import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Pool } from "pg";
import { FetchFn, SiteIssue, cleanApiUrl, getSiteIssueText, listSiteIssues, pickSiteIssue, siteDateLine } from "./site-issues";

/** A pool that only answers settings reads. */
const poolWith = (settings: Record<string, string>): Pool => ({
  query: async (_sql: string, params: string[]) => ({ rows: settings[params[0]] ? [{ value: settings[params[0]] }] : [] }),
}) as unknown as Pool;
const CONNECTED = { site_api_url: "https://api.example.org", site_api_key: "k".repeat(32), default_timezone: "America/New_York" };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const raw = (id: string, issueDate: string, status: string, goesOutAt: string | null = null) =>
  ({ id, title: "Grace Notes " + id, issueDate, status, goesOutAt, url: "https://site.example.org/grace-notes" });
const issue = (id: string, issueDate: string, status = "draft"): SiteIssue =>
  ({ ...raw(id, issueDate, status), isDraft: status === "draft" || status === "failed", dateLine: "" });

test("an address is tidied", () => {
  assert.equal(cleanApiUrl(" api.grmc.app/ "), "https://api.grmc.app");
  assert.equal(cleanApiUrl("https://api.grmc.app///"), "https://api.grmc.app");
  assert.equal(cleanApiUrl("http://localhost:4000"), "http://localhost:4000");
  assert.equal(cleanApiUrl(""), "");
  assert.throws(() => cleanApiUrl("ftp://x"), /isn't a web address/);
  assert.throws(() => cleanApiUrl("not an address"), /isn't a web address/);
  // The setup guide's check is a full route address: pasted whole, only the api's own address is kept.
  assert.equal(cleanApiUrl("https://api.grmc.app/social-posts/grace-notes"), "https://api.grmc.app");
  assert.equal(cleanApiUrl("https://api.grmc.app/social-posts/grace-notes/"), "https://api.grmc.app");
  assert.equal(cleanApiUrl("https://example.org/api"), "https://example.org/api", "an api under a path stays");
});

test("one honest date line", () => {
  assert.equal(siteDateLine({ issueDate: "2026-12-09", status: "draft", goesOutAt: null }), "Issue Dec 9, 2026 · draft");
  assert.equal(siteDateLine({ issueDate: "2026-12-09", status: "failed", goesOutAt: null }), "Issue Dec 9, 2026 · draft");
  assert.equal(siteDateLine({ issueDate: "2026-12-09", status: "scheduled", goesOutAt: "2026-12-09T23:00:00Z" }), "Issue Dec 9, 2026 · scheduled to send Dec 9, 2026");
  assert.equal(siteDateLine({ issueDate: "2026-12-02", status: "sent", goesOutAt: "2026-12-02T23:00:00Z" }), "Issue Dec 2, 2026 · sent Dec 2, 2026");
  assert.equal(siteDateLine({ issueDate: "2026-12-02", status: "sending", goesOutAt: null }), "Issue Dec 2, 2026 · sent");
});

test("the issue for a post's week", () => {
  // Newest first, as the website lists them; the failed Dec 9 is the older of the two.
  const list = [issue("dec16", "2026-12-16"), issue("dec9", "2026-12-09"), issue("dec9-failed", "2026-12-09", "failed"), issue("dec2", "2026-12-02", "sent")];
  assert.equal(pickSiteIssue(list, "2026-12-09")?.id, "dec9", "Wednesday gets that day's issue, the newer of two");
  assert.equal(pickSiteIssue(list, "2026-12-12")?.id, "dec9", "Saturday still gets that week's");
  assert.equal(pickSiteIssue(list, "2026-12-16")?.id, "dec16");
  assert.equal(pickSiteIssue(list, "2026-12-05")?.id, "dec2", "the Sunday after is Dec 6: next Wednesday's isn't out yet");
  assert.equal(pickSiteIssue(list, null)?.id, "dec16", "no date: newest");
  assert.equal(pickSiteIssue(list, "2026-01-01")?.id, "dec16", "nothing old enough: newest");
  assert.equal(pickSiteIssue([], "2026-12-09"), null);
});

test("an issue that hasn't gone out yet is marked, scheduled or not", async () => {
  const f: FetchFn = async () => json(200, { issues: [
    raw("a", "2026-12-09", "scheduled", "2026-12-09T23:00:00Z"), raw("b", "2026-12-09", "draft"), raw("c", "2026-12-09", "failed"),
    raw("d", "2026-12-02", "sending"), raw("e", "2026-12-02", "sent", "2026-12-02T23:00:00Z"),
  ] });
  const list = await listSiteIssues(poolWith(CONNECTED), f);
  assert.deepEqual(list.map((i: SiteIssue) => [i.id, i.isDraft]), [["a", true], ["b", true], ["c", true], ["d", false], ["e", false]]);
});

test("not connected", async () => {
  const never: FetchFn = async () => { throw new Error("must not be called"); };
  const partly: Record<string, string>[] = [{}, { site_api_url: "https://api.example.org" }, { site_api_key: "k".repeat(32) }];
  for (const s of partly) {
    await assert.rejects(listSiteIssues(poolWith(s), never), { message: "The church website isn't connected. Go to Settings." });
    await assert.rejects(getSiteIssueText(poolWith(s), "abc", never), { message: "The church website isn't connected. Go to Settings." });
  }
});

test("the key goes as a bearer, to the saved address", async () => {
  const seen: Array<{ url: string; auth: string }> = [];
  const f: FetchFn = async (url: any, init?: RequestInit) => {
    seen.push({ url: String(url), auth: String(new Headers(init?.headers).get("authorization")) });
    return String(url).endsWith("/grace-notes")
      ? json(200, { issues: [raw("a", "2026-12-09", "draft"), raw("b", "2026-12-02", "sent", "2026-12-02T23:00:00Z")] })
      : json(200, { issue: { ...raw("a", "2026-12-09", "draft"), text: "Coming up\nPotluck" } });
  };
  const list = await listSiteIssues(poolWith(CONNECTED), f);
  assert.deepEqual(list.map((i: SiteIssue) => [i.id, i.isDraft, i.dateLine]), [["a", true, "Issue Dec 9, 2026 · draft"], ["b", false, "Issue Dec 2, 2026 · sent Dec 2, 2026"]]);
  const one = await getSiteIssueText(poolWith(CONNECTED), "a/b", f);
  assert.equal(one.text, "Coming up\nPotluck");
  assert.equal(one.issue.isDraft, true);
  assert.deepEqual(seen, [
    { url: "https://api.example.org/social-posts/grace-notes", auth: "Bearer " + "k".repeat(32) },
    { url: "https://api.example.org/social-posts/grace-notes/a%2Fb", auth: "Bearer " + "k".repeat(32) },
  ]);
});

test("a refusal is shown as itself", async () => {
  const answers = (status: number): FetchFn => async () => new Response("", { status });
  await assert.rejects(listSiteIssues(poolWith(CONNECTED), answers(401)), { message: "The church website answered 401." });
  await assert.rejects(listSiteIssues(poolWith(CONNECTED), answers(404)), { message: "The church website answered 404." });
  await assert.rejects(getSiteIssueText(poolWith(CONNECTED), "x", answers(503)), { message: "The church website answered 503." });
  await assert.rejects(getSiteIssueText(poolWith(CONNECTED), "x", answers(404)), { message: "That issue is gone from the church website." });
});

test("an answer that isn't JSON, or no answer", async () => {
  const html: FetchFn = async () => new Response("<html>secret words</html>", { status: 200 });
  await assert.rejects(listSiteIssues(poolWith(CONNECTED), html), { message: "The church website answered 200, but not with an issue." });
  const wrongShape: FetchFn = async () => json(200, { issues: "nope" });
  await assert.rejects(listSiteIssues(poolWith(CONNECTED), wrongShape), { message: "The church website answered 200, but not with an issue." });
  const noText: FetchFn = async () => json(200, { issue: raw("a", "2026-12-09", "draft") });
  await assert.rejects(getSiteIssueText(poolWith(CONNECTED), "a", noText), { message: "The church website answered 200, but not with an issue." });
  const down: FetchFn = async () => { throw new Error("connect ECONNREFUSED " + "k".repeat(32)); };
  await assert.rejects(listSiteIssues(poolWith(CONNECTED), down), { message: "The church website didn't answer." });
});

test("a request gives up after 10 seconds", async () => {
  let signal: AbortSignal | null | undefined;
  const f: FetchFn = async (_url: any, init?: RequestInit) => { signal = init?.signal; return json(200, { issues: [] }); };
  assert.deepEqual(await listSiteIssues(poolWith(CONNECTED), f), []);
  assert.ok(signal, "a timeout signal is passed");
});

test("text is cut at 8,000 characters", async () => {
  const f: FetchFn = async () => json(200, { issue: { ...raw("a", "2026-12-09", "sent", "2026-12-09T23:00:00Z"), text: "x".repeat(9000) } });
  assert.equal((await getSiteIssueText(poolWith(CONNECTED), "a", f)).text.length, 8000);
});
