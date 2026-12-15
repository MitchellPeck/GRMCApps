import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fileNameForApproval, getApprovedImageBytes, listApprovedImages, platformApprovals,
} from "./approvals-client";

test("the extension follows what Approvals actually sent, not the title", () => {
  assert.equal(fileNameForApproval("Advent series", "image/png"), "Advent-series.png");
  assert.equal(fileNameForApproval("Advent series", "image/jpeg"), "Advent-series.jpg");
  assert.equal(fileNameForApproval("Advent series", "image/webp"), "Advent-series.webp");
  // Anything unrecognised is treated as a JPEG, which the converter will
  // normalise anyway if it turns out not to be one.
  assert.equal(fileNameForApproval("Advent series", "application/octet-stream"), "Advent-series.jpg");
});

test("a title cannot escape its directory or surprise a shell", () => {
  assert.equal(fileNameForApproval("../../etc/passwd", "image/png"), "etc-passwd.png");
  assert.ok(!fileNameForApproval("a/b`c$(d)", "image/png").includes("/"));
  assert.equal(fileNameForApproval("", "image/png"), "approved.png");
  assert.equal(fileNameForApproval("...", "image/png"), "approved.png");
});

test("a very long title is trimmed rather than making an unusable filename", () => {
  const name = fileNameForApproval("A".repeat(300), "image/png");
  assert.ok(name.length <= 64, name.length + " chars");
  assert.ok(name.endsWith(".png"));
});

// ── where the approved graphics are read from ──────────────────────────────
// Obviously not a real credential.
const FAKE_TOKEN = "not-a-real-token-for-tests";
const PLATFORM = {
  PLATFORM_APPROVALS_URL: "https://api.example.test/service/approvals/approved",
  PLATFORM_APPROVALS_TOKEN: FAKE_TOKEN,
};
const caller = { "x-auth-email": "staff@example.test", "x-auth-signature": "abc" };

interface Call { url: string; headers: Record<string, string>; redirect?: string }
function fakeFetch(answer: () => Response) {
  const calls: Call[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      redirect: init?.redirect,
    });
    return answer();
  }) as typeof fetch;
  return { calls, fetchFn };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const failure = async (run: () => Promise<unknown>): Promise<Error> => {
  try { await run(); } catch (e) { return e as Error; }
  throw new Error("expected a failed read, got an answer");
};

test("with either variable unset the old Approvals app is read, as before", async () => {
  for (const env of [{}, { PLATFORM_APPROVALS_URL: PLATFORM.PLATFORM_APPROVALS_URL },
    { PLATFORM_APPROVALS_TOKEN: FAKE_TOKEN }, { PLATFORM_APPROVALS_URL: "  ", PLATFORM_APPROVALS_TOKEN: FAKE_TOKEN }]) {
    assert.deepEqual(platformApprovals(env), { use: "old" });
    const list = fakeFetch(() => json(200, { ok: true, images: [{ id: 7, title: "Advent", currentVersion: 2 }] }));
    assert.deepEqual(await listApprovedImages(caller, { env, fetchFn: list.fetchFn }),
      [{ id: 7, title: "Advent", currentVersion: 2 }]);
    assert.equal(list.calls[0].url, "http://approvals:3000/api/approved");
    // The person's own identity, and no bearer.
    assert.deepEqual(list.calls[0].headers, caller);

    const image = fakeFetch(() => new Response(Buffer.from("png"), { status: 200, headers: { "content-type": "image/png" } }));
    const got = await getApprovedImageBytes(caller, 7, { env, fetchFn: image.fetchFn });
    assert.equal(image.calls[0].url, "http://approvals:3000/api/approved/7/image");
    assert.deepEqual(image.calls[0].headers, caller);
    assert.equal(got.contentType, "image/png");
  }
});

test("with both set the platform is read with the bearer, and the person's hub identity stays here", async () => {
  const list = fakeFetch(() => json(200, { ok: true, images: [
    { id: 12, title: "Copied from the hub", currentVersion: 3 },
    { id: 100003, title: "Made on the platform", currentVersion: 1 },
  ] }));
  const images = await listApprovedImages(caller, { env: PLATFORM, fetchFn: list.fetchFn });
  assert.deepEqual(images.map((i) => i.id), [12, 100003]);
  assert.equal(list.calls.length, 1);
  assert.equal(list.calls[0].url, "https://api.example.test/service/approvals/approved");
  assert.equal(list.calls[0].headers.authorization, `Bearer ${FAKE_TOKEN}`);
  assert.equal(list.calls[0].redirect, "error");
  assert.ok(!Object.keys(list.calls[0].headers).some((k) => k.startsWith("x-auth")));
  assert.ok(!list.calls[0].url.includes(FAKE_TOKEN));

  const image = fakeFetch(() => new Response(Buffer.from("webp-bytes"), { status: 200, headers: { "content-type": "image/webp" } }));
  const got = await getApprovedImageBytes(caller, 100003, { env: PLATFORM, fetchFn: image.fetchFn });
  assert.equal(image.calls[0].url, "https://api.example.test/service/approvals/approved/100003/image");
  assert.equal(image.calls[0].headers.authorization, `Bearer ${FAKE_TOKEN}`);
  assert.ok(!Object.keys(image.calls[0].headers).some((k) => k.startsWith("x-auth")));
  assert.equal(got.contentType, "image/webp");
  assert.equal(got.bytes.toString(), "webp-bytes");
});

test("a trailing slash on the platform address doesn't double up", async () => {
  const env = { ...PLATFORM, PLATFORM_APPROVALS_URL: PLATFORM.PLATFORM_APPROVALS_URL + "/" };
  const image = fakeFetch(() => new Response(Buffer.from("x"), { status: 200 }));
  await getApprovedImageBytes(caller, 5, { env, fetchFn: image.fetchFn });
  assert.equal(image.calls[0].url, "https://api.example.test/service/approvals/approved/5/image");
});

test("a failed platform read is an error, never an empty gallery, and never names the token", async () => {
  const answers: Array<() => Response> = [
    () => new Response(null, { status: 401 }),
    () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 503 }),
    () => json(503, { ok: false, error: "The approved graphics can't be read right now." }),
    () => json(200, { ok: false, error: "no" }),
    () => json(200, { ok: true }),
    () => json(200, { images: [] }),
    () => json(200, { ok: true, images: [{ id: "12", title: "A string id" }] }),
    () => json(200, { ok: true, images: [{ id: 12 }] }),
    () => new Response("<html>a proxy's page</html>", { status: 200 }),
    () => new Response(null, { status: 204 }),
    () => { throw new Error("connect ECONNREFUSED"); },
  ];
  for (const answer of answers) {
    const err = await failure(() => listApprovedImages(caller, { env: PLATFORM, fetchFn: fakeFetch(answer).fetchFn }));
    assert.ok(err.message.length > 0);
    assert.ok(!err.message.includes(FAKE_TOKEN), err.message);
  }
  for (const status of [401, 403, 404, 503]) {
    const err = await failure(() => getApprovedImageBytes(caller, 12, {
      env: PLATFORM, fetchFn: fakeFetch(() => new Response(null, { status })).fetchFn }));
    assert.match(err.message, new RegExp(String(status)));
    assert.ok(!err.message.includes(FAKE_TOKEN));
  }
});

test("an approved list that really is empty is still a good answer", async () => {
  const list = fakeFetch(() => json(200, { ok: true, images: [] }));
  assert.deepEqual(await listApprovedImages(caller, { env: PLATFORM, fetchFn: list.fetchFn }), []);
});

test("an id that isn't a whole positive number never reaches the platform", async () => {
  for (const id of [NaN, 0, -3, 1.5]) {
    const image = fakeFetch(() => new Response(Buffer.from("x"), { status: 200 }));
    await failure(() => getApprovedImageBytes(caller, id, { env: PLATFORM, fetchFn: image.fetchFn }));
    assert.equal(image.calls.length, 0);
  }
});

test("the token is only ever sent to a plain https address", async () => {
  for (const url of ["http://api.example.test/service/approvals/approved", "not an address",
    "https://user:pw@api.example.test/x", "https://api.example.test/x?token=1"]) {
    const env = { PLATFORM_APPROVALS_URL: url, PLATFORM_APPROVALS_TOKEN: FAKE_TOKEN };
    assert.equal(platformApprovals(env).use, "misconfigured");
    const list = fakeFetch(() => json(200, { ok: true, images: [] }));
    const err = await failure(() => listApprovedImages(caller, { env, fetchFn: list.fetchFn }));
    assert.match(err.message, /PLATFORM_APPROVALS_URL/);
    assert.ok(!err.message.includes(FAKE_TOKEN));
    // Not the platform, and not quietly the old app either.
    assert.equal(list.calls.length, 0);
  }
});
