import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  applyAccounts,
  parseAnswer,
  pullConfigured,
  pullOnce,
  MANAGED_SLUGS,
  type PullDeps,
  type Queryable,
} from "./platform-accounts";

// Invented people only.
const ANSWER = {
  asOf: "2026-12-13T12:00:00.000Z",
  accounts: [
    { id: "a1", email: "Ada@Example.org", name: " Ada Admin ", hub: ["hub.admin", "hub.expenses"] },
    { id: "a2", email: "ben@example.org", name: "", hub: ["hub.minutes", "hub.signage", "hub.future"] },
  ],
};

test("reads the platform's answer into people, administrators and apps", () => {
  assert.deepEqual(parseAnswer(ANSWER), {
    ok: true,
    accounts: [
      { email: "ada@example.org", name: "Ada Admin", isAdmin: true, slugs: ["expenses"] },
      { email: "ben@example.org", name: "", isAdmin: false, slugs: ["meeting-minutes", "narthex-tv"] },
    ],
  });
});

test("refuses anything that isn't a whole, sensible list", () => {
  const admin = { email: "ada@example.org", name: "Ada", hub: ["hub.admin"] };
  const bad: unknown[] = [
    null,
    "accounts",
    {},
    { accounts: "nobody" },
    { accounts: [] },
    { accounts: [admin, null] },
    { accounts: [admin, { email: "not an address", name: "X", hub: [] }] },
    { accounts: [admin, { email: "ben@example.org", name: "Ben" }] },
    { accounts: [admin, { email: "ben@example.org", name: "Ben", hub: [1] }] },
    { accounts: [admin, { ...admin, email: "ADA@example.org" }] },
    // Nobody could reach the Users screen or anything else an administrator does.
    { accounts: [{ email: "ben@example.org", name: "Ben", hub: ["hub.expenses"] }] },
  ];
  for (const body of bad) {
    const parsed = parseAnswer(body);
    assert.equal(parsed.ok, false, JSON.stringify(body));
    if (!parsed.ok) assert.equal(parsed.reason.includes("@"), false);
  }
});

function recorder(): { db: Queryable; calls: { text: string; values: unknown[] }[] } {
  const calls: { text: string; values: unknown[] }[] = [];
  return {
    calls,
    db: {
      query: async (text, values = []) => {
        calls.push({ text, values });
        return { rows: [], rowCount: /RETURNING/.test(text) ? 1 : 0 };
      },
    },
  };
}

test("writes the list: adds, brings up to date, disables the rest, sets only managed apps", async () => {
  const parsed = parseAnswer(ANSWER);
  assert.ok(parsed.ok);
  const { db, calls } = recorder();
  const counts = await applyAccounts(db, parsed.accounts);
  assert.deepEqual(counts, { listed: 2, created: 1, disabled: 1 });

  const emails = ["ada@example.org", "ben@example.org"];
  assert.equal(calls.length, 5);
  const [insert, update, disable, untick, tick] = calls;
  assert.match(insert.text, /INSERT INTO users/);
  assert.deepEqual(insert.values, [emails, ["Ada Admin", ""], [true, false]]);
  assert.match(update.text, /UPDATE users u/);
  // Nobody is ever deleted, and whoever isn't listed is disabled and no administrator.
  assert.match(disable.text, /SET active = false, is_admin = false/);
  assert.deepEqual(disable.values, [emails]);
  assert.equal(calls.some((c) => /DELETE FROM users/.test(c.text)), false);
  // Only the managed apps' ticks are ever removed.
  assert.match(untick.text, /DELETE FROM user_app_access/);
  assert.deepEqual(untick.values[0], MANAGED_SLUGS);
  assert.equal(MANAGED_SLUGS.includes("content"), false);
  assert.equal(MANAGED_SLUGS.includes("whoami"), false);
  assert.deepEqual(tick.values, [
    ["ada@example.org", "ben@example.org", "ben@example.org"],
    ["expenses", "meeting-minutes", "narthex-tv"],
  ]);
});

function deps(over: Partial<PullDeps> & { answer?: () => Promise<Response> }): {
  deps: PullDeps;
  wrote: { n: number };
  warned: unknown[];
  asked: { url: string; auth: string | null }[];
} {
  const wrote = { n: 0 };
  const warned: unknown[] = [];
  const asked: { url: string; auth: string | null }[] = [];
  const base: PullDeps = {
    url: "https://api.example.org/service/hub/accounts",
    token: "grmc_hub_fixture",
    fetchFn: (async (url: string, init?: RequestInit) => {
      asked.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return over.answer ? over.answer() : Response.json(ANSWER);
    }) as unknown as typeof fetch,
    transaction: async (work) => {
      wrote.n++;
      return work(recorder().db);
    },
    log: { info: () => undefined, warn: (o, m) => warned.push([o, m]) },
  };
  return { deps: { ...base, ...over }, wrote, warned, asked };
}

test("a good answer is written once, asked for with the credential", async () => {
  const t = deps({});
  assert.equal(await pullOnce(t.deps), "applied");
  assert.equal(t.wrote.n, 1);
  assert.deepEqual(t.asked, [
    { url: "https://api.example.org/service/hub/accounts", auth: "Bearer grmc_hub_fixture" },
  ]);
});

test("a failed, refused, 503 or empty answer changes nothing", async () => {
  const answers: (() => Promise<Response>)[] = [
    async () => new Response(null, { status: 503 }),
    async () => new Response(null, { status: 401 }),
    async () => new Response(null, { status: 403 }),
    async () => new Response("<html>", { status: 200 }),
    async () => Response.json({ accounts: [], asOf: "x" }),
    async () => Response.json({ accounts: [{ email: "ben@example.org", name: "", hub: [] }] }),
    async () => {
      throw new Error("connect ECONNREFUSED");
    },
  ];
  for (const answer of answers) {
    const t = deps({ answer });
    assert.equal(await pullOnce(t.deps), "unchanged");
    assert.equal(t.wrote.n, 0);
    assert.equal(t.warned.length, 1);
    // Neither the credential nor an address is ever in a log line.
    assert.equal(JSON.stringify(t.warned).includes("grmc_hub_fixture"), false);
    assert.equal(JSON.stringify(t.warned).includes("@"), false);
  }
});

test("a write that fails is reported as nothing changed", async () => {
  const t = deps({
    transaction: async () => {
      throw new Error("deadlock");
    },
  });
  assert.equal(await pullOnce(t.deps), "unchanged");
});

test("is off unless both values are set", async () => {
  assert.equal(pullConfigured({}), false);
  assert.equal(pullConfigured({ PLATFORM_ACCOUNTS_URL: "https://x" }), false);
  assert.equal(pullConfigured({ PLATFORM_ACCOUNTS_URL: " ", PLATFORM_ACCOUNTS_TOKEN: "t" }), false);
  assert.equal(pullConfigured({ PLATFORM_ACCOUNTS_URL: "https://x", PLATFORM_ACCOUNTS_TOKEN: "t" }), true);
  const off = deps({ token: undefined });
  assert.equal(await pullOnce(off.deps), "off");
  assert.equal(off.asked.length, 0);
});
