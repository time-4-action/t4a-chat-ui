import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, errorLine, getSql, migrate, retryWrite, type Sql } from "@/lib/db";
import { calculateRequestCost } from "@/lib/models";
import { fakes, loginAs } from "./helpers/fakes";
import { openProxy } from "./helpers/proxy";
import { createDatabase } from "./helpers/store";

// A reply that finishes while Postgres can't be reached: it is paid for, so it
// must be stored once Postgres is back, and only once.

const HAIKU = "claude-haiku-4-5-20251001";
const cost = calculateRequestCost(HAIKU, 1000, 500, 200, 100);

let database: Awaited<ReturnType<typeof createDatabase>>;
let proxy: Awaited<ReturnType<typeof openProxy>>;
let sql: Sql; // goes to Postgres directly
let users = 0;
let alice = "";

beforeAll(async () => {
  database = await createDatabase();
  proxy = await openProxy(database.url);
  process.env.DATABASE_URL = proxy.url;
  await migrate();
  sql = connect(database.url, 1);
});
afterAll(async () => {
  await Promise.all([getSql().end({ timeout: 1 }), sql.end()]);
  await proxy.down();
  await database.drop();
});
beforeEach(async () => {
  alice = `auth0|alice-${++users}`;
  loginAs(alice);
  await sql`
    INSERT INTO user_limits (user_id, limit_usd, period, current_spend_usd, period_start, updated_at)
    VALUES (${alice}, 100, 'total', 0, now(), now())`;
});

async function say(stored = true) {
  const { _id } = await (await (await import("@/app/api/conversations/route")).POST()).json();
  const messages = [{ id: "u", role: "user", parts: [{ type: "text", text: "a private question" }] }];
  const { POST } = await import("@/app/api/chat/route");
  const res = await POST(
    new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify({ conversationId: stored ? _id : undefined, messages, model: HAIKU }) }),
  );
  return { id: _id as string, reply: await res.text() };
}

async function expectStoredOnce(id: string) {
  const [c] = await sql`SELECT title, messages, total_cost_usd FROM conversations WHERE id = ${id}`;
  expect(c.messages.map((m: { content: string }) => m.content)).toEqual(["a private question", "Hello back"]);
  expect(c).toMatchObject({ title: "a private question", total_cost_usd: cost });
}
async function expectCountedOnce(conversations = 1) {
  expect(await sql`SELECT conversation_count AS n, output_tokens AS t, total_cost_usd AS usd FROM user_usage WHERE user_id = ${alice}`)
    .toEqual([{ n: conversations, t: 500, usd: cost }]);
  expect((await sql`SELECT current_spend_usd AS usd FROM user_limits WHERE user_id = ${alice}`)[0].usd).toBe(cost);
}

describe("a reply that finishes while Postgres is away", () => {
  it("is saved when it comes back", async () => {
    fakes.beforeReplyEnds = async () => {
      await proxy.down();
      setTimeout(() => proxy.up(), 4000);
    };
    const { id, reply } = await say();
    expect(reply).toContain("Hello back");
    await expectStoredOnce(id);
    await expectCountedOnce();
  });

  // The write is stored, but the connection breaks before the app hears of it.
  it("counts its usage once when the answer to that write is lost", async () => {
    fakes.beforeReplyEnds = async () => void (proxy.loseAnswer = "UPDATE 1\0");
    await say(false); // nothing else to write than the usage
    expect(proxy.loseAnswer).toBeNull();
    await expectCountedOnce(0);
  });

  it("stores its messages once when the answer to that write is lost", async () => {
    await sql`DELETE FROM user_limits WHERE user_id = ${alice}`; // so that only the messages answer "UPDATE 1"
    fakes.beforeReplyEnds = async () => void (proxy.loseAnswer = "UPDATE 1\0");
    const { id } = await say();
    expect(proxy.loseAnswer).toBeNull();
    await expectStoredOnce(id);
  });

  it("leaves one line in the log, without contents, when it can't be saved", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fakes.beforeReplyEnds = async () => void (await sql`ALTER TABLE conversations RENAME TO away`);
    try {
      const { id } = await say();
      const lines = log.mock.calls.map((c) => c.join(" ")).filter((l) => l.startsWith("[chat]"));
      expect(lines).toEqual([`[chat] a reply in conversation ${id} not saved: 42P01 relation "conversations" does not exist`]);
    } finally {
      await sql`ALTER TABLE away RENAME TO conversations`;
      log.mockRestore();
    }
  });
});

describe("retryWrite", () => {
  it("gives up after the given time, and at once when the write itself is wrong", async () => {
    const refused = vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { code: "ECONNREFUSED" })));
    await expect(retryWrite(refused, 1500)).rejects.toThrow("x");
    expect(refused).toHaveBeenCalledTimes(3);
    const wrong = vi.fn(async () => Promise.reject(Object.assign(new Error("y"), { code: "22P02" })));
    await expect(retryWrite(wrong)).rejects.toThrow("y");
    expect(wrong).toHaveBeenCalledTimes(1);
  });
});

describe("errorLine", () => {
  it.each(["postgres://u:s3cret@host:port/db", "postgres://u:s3cret%@host/db", "u:s3cret@host/db", "postgres://u:s3c#ret@host/db"])(
    "never shows the password of a malformed DATABASE_URL (%#)",
    async (url) => {
      const err = await (async () => connect(url, 1)`SELECT 1`)().catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(errorLine(err)).not.toMatch(/s3c/);
    },
  );
});
