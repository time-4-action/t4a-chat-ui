import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connect, getSql, migrate, newId, retryWrite, type Sql } from "@/lib/db";
import { appendTurn, createConversation, getConversation } from "@/models/conversation";
import { recordUsage } from "@/models/user-usage";
import { openProxy } from "./helpers/proxy";
import { createDatabase } from "./helpers/store";

// Long conversations while connections keep breaking, also in the middle of an
// answer: nothing may be lost, doubled or mixed up, then or afterwards.
// postgres.js 3.4.12 did not pass this: it gave other rows back.

const CONVERSATIONS = Number(process.env.LARGE_CONVERSATIONS ?? 6);
const TURNS = Number(process.env.LARGE_TURNS ?? 5);

let database: Awaited<ReturnType<typeof createDatabase>>;
let proxy: Awaited<ReturnType<typeof openProxy>>;
let direct: Sql;

beforeAll(async () => {
  database = await createDatabase();
  proxy = await openProxy(database.url);
  process.env.DATABASE_URL = proxy.url;
  await migrate();
  direct = connect(database.url, 1);
});
afterAll(async () => {
  await Promise.all([getSql().end({ timeout: 1 }), direct.end()]);
  await proxy.down();
  await database.drop();
});

/** The same text for the same place, different everywhere else; 30 KB to 200 KB. */
function reply(conversation: number, turn: number): string {
  const line = createHash("sha512").update(`${conversation}/${turn}`).digest("base64") + " č š ž \n";
  return `${conversation}/${turn} ` + line.repeat(300 + ((conversation * 7 + turn * 3) % 10) * 180);
}

it("keeps long conversations right while connections break", async () => {
  const user = "auth0|alice";
  await direct`INSERT INTO user_limits (user_id, limit_usd, period, current_spend_usd) VALUES (${user}, 9, 'total', 0)`;
  const ids: string[] = [];
  for (let c = 0; c < CONVERSATIONS; c++) ids.push((await createConversation(user))._id);

  /** How many turns a conversation has. Throws when anything in it is not what was stored. */
  const check = async (c: number) => {
    const found = await getConversation(ids[c], user);
    if (found?._id !== ids[c] || found.messages.length % 2) throw new Error("WRONG: another row or half a turn");
    found.messages.forEach((m, i) => {
      if (m.content !== (i % 2 ? reply(c, i >> 1) : `question ${c}/${i >> 1}`)) throw new Error("WRONG: other content");
    });
    return found.messages.length / 2;
  };

  // The network breaks, also in the middle of a long answer, or Postgres ends the connection.
  const WAYS = [
    () => proxy.cut(),
    () => void (proxy.cutLongAnswer = true),
    () => direct`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()`.execute(),
  ];
  let busy = true;
  let cuts = 0;
  let reads = 0;
  let failed = 0;
  const wrong: unknown[] = [];
  const cutting = setInterval(() => WAYS[++cuts % WAYS.length](), 120);
  const reading = Promise.all(
    Array.from({ length: 4 }, async (_, r) => {
      for (let i = r; busy; i++) {
        await check(i % CONVERSATIONS).then(
          () => reads++,
          (err: Error) => (err.message.startsWith("WRONG") ? wrong.push(err.message) : failed++),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }),
  );
  await Promise.all(
    ids.map(async (id, c) => {
      for (let t = 0; t < TURNS; t++) {
        const turn = {
          id: newId(), model: "m", costUsd: 1,
          user: { content: `question ${c}/${t}`, files: [], parts: null },
          assistant: { content: reply(c, t), parts: [] },
        };
        const usage = {
          modelId: "m", conversationCount: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
          cacheCreationTokens: 0, totalCostUsd: 1,
        };
        await Promise.all([retryWrite(() => appendTurn(id, user, turn)), retryWrite(() => recordUsage(user, turn.id, usage))]);
        // Reported as stored, so it is in the table.
        const [{ n }] = await direct`SELECT jsonb_array_length(messages) AS n FROM conversations WHERE id = ${id}`;
        expect(n).toBe(2 * (t + 1));
      }
    }),
  );
  clearInterval(cutting);
  proxy.cutLongAnswer = false;
  busy = false;
  await reading;
  console.log(`[large] ${cuts} cuts, ${reads} reads right, ${failed} failed, ${wrong.length} wrong`);
  expect(wrong).toEqual([]);
  expect(cuts).toBeGreaterThan(5);

  // After things have calmed down every read works, on every connection.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const calm = await Promise.all(Array.from({ length: 10 * CONVERSATIONS }, (_, i) => check(i % CONVERSATIONS)));
  expect(new Set(calm)).toEqual(new Set([TURNS]));
  const [sum] = await direct`
    SELECT (SELECT conversation_count FROM user_usage) AS steps, (SELECT current_spend_usd FROM user_limits) AS spent,
      (SELECT sum(total_cost_usd) FROM conversations) AS cost`;
  const n = CONVERSATIONS * TURNS;
  expect(sum).toEqual({ steps: n, spent: n, cost: n });
});
