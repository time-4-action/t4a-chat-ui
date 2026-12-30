import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, cleanJson, cleanText, connect, getSql, newId } from "@/lib/db";
import * as conversations from "@/models/conversation";
import * as gmail from "@/models/user-gmail";
import { checkLimit, getLimit } from "@/models/user-limit";
import * as memory from "@/models/user-memory";
import { getPreferences, savePreferences } from "@/models/user-preference";
import * as tones from "@/models/user-tone";
import { listUsage, recordUsage } from "@/models/user-usage";
import { createDatabase, openStore } from "./helpers/store";

let store: Awaited<ReturnType<typeof openStore>>;
let users = 0;
let alice = "";
let bob = "";

beforeAll(async () => {
  store = await openStore();
});
afterAll(async () => {
  await store.close();
});
beforeEach(() => {
  users++;
  alice = `auth0|alice-${users}`;
  bob = `auth0|bob-${users}`;
});

const turn = (text: string, costUsd = 0.25): conversations.Turn => ({
  id: newId(),
  model: "m",
  costUsd,
  user: { content: text, files: [], parts: null },
  assistant: { content: `re: ${text}`, parts: [{ type: "text", text: `re: ${text}` }] },
});
const reply = (costUsd: number) => ({
  modelId: "m",
  conversationCount: 1,
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 30,
  cacheCreationTokens: 40,
  totalCostUsd: costUsd,
});
const toneInput = (name: string): tones.ToneInput => ({
  name,
  description: "",
  tags: ["a"],
  examples: "",
  customPrompt: "",
  characteristics: "",
  generatedPrompt: "",
});

describe("migrations", () => {
  it("run once when several processes boot together, and again without effect", async () => {
    const before = process.env.DATABASE_URL;
    const database = await createDatabase();
    process.env.DATABASE_URL = before;
    const pools = Array.from({ length: 4 }, () => connect(database.url, 1));
    await Promise.all(pools.map((p) => p.begin(applyMigrations)));
    await pools[0].begin(applyMigrations);
    expect((await pools[0]`SELECT version FROM schema_migrations`).map((r) => r.version)).toEqual([1]);
    await Promise.all(pools.map((p) => p.end()));
    await database.drop();
  });

  // t4a-admin reads and writes these three tables; a change here breaks it.
  it("create the tables shared with t4a-admin exactly as agreed", async () => {
    const rows = await getSql()`
      SELECT table_name, string_agg(column_name || ' ' || data_type, ', ' ORDER BY ordinal_position) AS columns
      FROM information_schema.columns
      WHERE table_name IN ('conversations', 'user_usage', 'user_limits') GROUP BY table_name ORDER BY table_name`;
    expect(Object.fromEntries(rows.map((r) => [r.table_name, r.columns]))).toEqual({
      conversations:
        "id text, user_id text, title text, messages jsonb, model text, total_cost_usd double precision, " +
        "created_at timestamp with time zone, updated_at timestamp with time zone",
      user_usage:
        "user_id text, model_id text, conversation_count integer, input_tokens bigint, output_tokens bigint, " +
        "cache_read_tokens bigint, cache_creation_tokens bigint, total_cost_usd double precision",
      user_limits:
        "user_id text, limit_usd double precision, period text, current_spend_usd double precision, " +
        "period_start timestamp with time zone, updated_at timestamp with time zone",
    });
    const indexes = await getSql()<{ def: string }[]>`
      SELECT regexp_replace(indexdef, '^.* USING btree ', '') AS def FROM pg_indexes
      WHERE tablename IN ('conversations', 'user_usage', 'user_limits') ORDER BY tablename, def`;
    expect(indexes.map((i) => i.def)).toEqual(["(id)", "(user_id, updated_at DESC)", "(user_id)", "(user_id, model_id)"]);
  });
});

describe("ids and text", () => {
  it("makes ids like the ones from MongoDB", () => {
    const ids = Array.from({ length: 1000 }, newId);
    expect(ids.every((id) => /^[0-9a-f]{24}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(1000);
    expect(Math.abs(parseInt(ids[0].slice(0, 8), 16) - Date.now() / 1000)).toBeLessThan(5);
  });

  it("drops NUL and repairs half an emoji", () => {
    expect(cleanText("a\u0000b")).toBe("ab");
    expect(cleanText("x\ud83d")).toBe("x\ufffd");
    expect(cleanText("caf\u00e9 \u{1f600} \\u0000")).toBe("caf\u00e9 \u{1f600} \\u0000");
    expect(cleanJson({ "k\u0000": ["a\u0000", { d: new Date(0), n: 1, u: undefined, z: null }] })).toEqual({
      k: ["a", { d: "1970-01-01T00:00:00.000Z", n: 1, z: null }],
    });
  });

  it("stores such text everywhere a user or a model can put it", async () => {
    const bad = "a\u0000b\ud83d";
    const good = "ab\ufffd";
    const { _id } = await conversations.createConversation(alice);
    await conversations.appendTurn(_id, alice, {
      ...turn(bad),
      title: bad,
      assistant: { content: bad, parts: [{ type: "tool-x", output: { [bad]: bad } }] },
    });
    const c = (await conversations.getConversation(_id, alice))!;
    expect(c.title).toBe(good);
    expect(c.messages[0].content).toBe(good);
    expect(c.messages[1]).toMatchObject({ content: good, parts: [{ type: "tool-x", output: { [good]: good } }] });
    expect((await conversations.renameConversation(_id, alice, bad))!.title).toBe(good);

    await memory.saveMemory(alice, { workContext: bad });
    expect((await memory.getMemory(alice))!.workContext).toBe(good);
    const prefs = await savePreferences(alice, { personalInfo: { name: bad }, customInstructions: bad });
    expect([prefs.personalInfo.name, prefs.customInstructions]).toEqual([good, good]);
    const tone = await tones.createTone(alice, { ...toneInput(bad), tags: [bad] });
    expect([tone.name, tone.tags]).toEqual([good, [good]]);
  });
});

describe("one user's data", () => {
  it("can't be read, changed or deleted by another", async () => {
    const c = await conversations.createConversation(alice);
    await conversations.appendTurn(c._id, alice, turn("mine"));
    const t = await tones.createTone(alice, toneInput("mine"));
    await tones.setToneActive(t._id, alice, true);
    await memory.saveMemory(alice, { workContext: "mine" });
    await savePreferences(alice, { customInstructions: "mine" });
    await gmail.saveGmailToken(alice, { encryptedRefreshToken: "c", iv: "i", authTag: "t" }, "alice@example.com");
    await recordUsage(alice, newId(), reply(1));

    expect(await conversations.getConversation(c._id, bob)).toBeNull();
    expect(await conversations.listConversations(bob)).toEqual([]);
    expect(await conversations.renameConversation(c._id, bob, "x")).toBeNull();
    await conversations.appendTurn(c._id, bob, turn("x"));
    await conversations.deleteConversation(c._id, bob);
    expect(await conversations.ownsConversation(c._id, bob)).toBe(false);
    expect(await conversations.ownsConversation(c._id, alice)).toBe(true);
    expect(await tones.getTone(t._id, bob)).toBeNull();
    expect(await tones.getActiveTone(bob)).toBeNull();
    expect(await tones.updateTone(t._id, bob, toneInput("x"))).toBeNull();
    expect(await tones.setToneActive(t._id, bob, true)).toBeNull();
    expect(await tones.setToneActive(t._id, bob, false)).toBeNull();
    await tones.deleteTone(t._id, bob);
    expect(await memory.getMemory(bob)).toBeNull();
    await memory.saveMemory(bob, { workContext: "x" });
    expect(await getPreferences(bob)).toBeNull();
    await savePreferences(bob, { customInstructions: "x", userId: alice, _id: "x" });
    expect(await gmail.getGmailToken(bob)).toBeNull();
    await gmail.deleteGmailToken(bob);
    expect(await listUsage(bob)).toEqual([]);

    expect(await conversations.getConversation(c._id, alice)).toMatchObject({
      title: "New Chat",
      totalCostUsd: 0.25,
      messages: [{ content: "mine" }, { content: "re: mine" }],
    });
    expect(await tones.getActiveTone(alice)).toMatchObject({ name: "mine", isActive: true });
    expect(await memory.getMemory(alice)).toMatchObject({ workContext: "mine" });
    expect(await getPreferences(alice)).toMatchObject({ customInstructions: "mine" });
    expect(await gmail.getGmailToken(alice)).toEqual({ encryptedRefreshToken: "c", iv: "i", authTag: "t" });
  });
});

describe("things that happen at the same time", () => {
  it("keeps every message, cost and token of replies that finish together", async () => {
    await store.setLimit(alice, { limitUsd: 9, period: "total", currentSpendUsd: 1, periodStart: new Date(0) });
    const { _id } = await conversations.createConversation(alice);
    const N = 20;
    await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        await recordUsage(alice, newId(), reply(0.25));
        await conversations.appendTurn(_id, alice, turn(`q${i}`));
      }),
    );
    const c = (await conversations.getConversation(_id, alice))!;
    expect(c.totalCostUsd).toBe(5);
    expect(c.messages).toHaveLength(2 * N);
    c.messages.forEach((m, i) => i % 2 && expect(m.content).toBe(`re: ${c.messages[i - 1].content}`));
    expect(await listUsage(alice)).toEqual([
      {
        modelId: "m",
        conversationCount: N,
        inputTokens: 10 * N,
        outputTokens: 20 * N,
        cacheReadTokens: 30 * N,
        cacheCreationTokens: 40 * N,
        totalCostUsd: 5,
      },
    ]);
    expect((await getLimit(alice))!.currentSpendUsd).toBe(6);
  });

  it("makes one row when first saves collide", async () => {
    await Promise.all(Array.from({ length: 10 }, () => savePreferences(alice, { promptCaching: false })));
    await Promise.all(Array.from({ length: 10 }, () => memory.saveMemory(alice, { topOfMind: "x" })));
    const [n] = await getSql()`
      SELECT (SELECT count(*)::int FROM user_preferences WHERE user_id = ${alice}) AS p,
        (SELECT count(*)::int FROM user_memories WHERE user_id = ${alice}) AS m`;
    expect(n).toEqual({ p: 1, m: 1 });
  });

  it("leaves one active tone when two are switched on together", async () => {
    const all = await Promise.all(["a", "b", "c"].map((n) => tones.createTone(alice, toneInput(n))));
    for (let i = 0; i < 10; i++) {
      await Promise.all(all.map((t) => tones.setToneActive(t._id, alice, true)));
      expect((await tones.listTones(alice)).filter((t) => t.isActive)).toHaveLength(1);
    }
  });

  it("clears the spend once per window, not after a reply was counted in it", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000);
    for (let i = 0; i < 10; i++) {
      await store.setLimit(alice, { limitUsd: 5, period: "daily", currentSpendUsd: 6, periodStart: old });
      expect(await checkLimit(alice)).toBeNull();
      await Promise.all([recordUsage(alice, newId(), reply(0.5)), ...Array.from({ length: 5 }, () => checkLimit(alice))]);
      expect((await getLimit(alice))!.currentSpendUsd).toBe(0.5);
    }
  });

  it("a request that read the old window can't clear the new one", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 3 * 86_400_000);
    await store.setLimit(alice, { limitUsd: 5, period: "daily", currentSpendUsd: 6, periodStart: old });
    // Hold the row, so the check below reads the old window and then waits to reset it.
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let locked = () => {};
    const ready = new Promise<void>((r) => (locked = r));
    const first = getSql().begin(async (tx) => {
      await tx`UPDATE user_limits SET current_spend_usd = 4, period_start = ${now} WHERE user_id = ${alice}`;
      locked();
      await held;
    });
    await ready;
    const second = checkLimit(alice, now);
    await expect
      .poll(async () => (await getSql()`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`).length)
      .toBeGreaterThan(0);
    release();
    await first;
    expect(await second).toBeNull();
    expect((await getLimit(alice))!.currentSpendUsd).toBe(4);
  });
});

describe("checkLimit", () => {
  const at = (s: string) => new Date(s); // local time, as the app counts its days
  const now = at("2026-12-16T15:30:00"); // a Wednesday

  it("lets a user without a limit, or under it, through", async () => {
    expect(await checkLimit(alice, now)).toBeNull();
    await store.setLimit(alice, { limitUsd: 5, period: "monthly", currentSpendUsd: 4.999, periodStart: at("2026-12-01T00:00:00") });
    expect(await checkLimit(alice, now)).toBeNull();
  });

  it.each([
    ["daily", "2026-12-16T00:00:00", "2026-12-17T00:00:00"],
    ["weekly", "2026-12-13T00:00:00", "2026-12-20T00:00:00"],
    ["monthly", "2026-12-01T00:00:00", "2027-01-01T00:00:00"],
  ])("%s: stops at the limit, starts again in the next window", async (period, start, reset) => {
    await store.setLimit(alice, { limitUsd: 5, period, currentSpendUsd: 5, periodStart: at(start) });
    expect(await checkLimit(alice, now)).toEqual({
      limitUsd: 5,
      period,
      currentSpendUsd: 5,
      periodStart: at(start),
      resetAt: at(reset),
    });
    // A millisecond before the window ends it still counts; at the end it starts from zero.
    expect(await checkLimit(alice, new Date(at(reset).getTime() - 1))).not.toBeNull();
    expect(await checkLimit(alice, at(reset))).toBeNull();
    expect(await getLimit(alice)).toMatchObject({ currentSpendUsd: 0, periodStart: at(reset) });
  });

  it("total: never starts again", async () => {
    await store.setLimit(alice, { limitUsd: 5, period: "total", currentSpendUsd: 5, periodStart: at("2020-01-01T00:00:00") });
    expect(await checkLimit(alice, now)).toMatchObject({ currentSpendUsd: 5, resetAt: null });
  });
});

describe("a write that is repeated", () => {
  it("adds a step and a turn only once", async () => {
    await store.setLimit(alice, { limitUsd: 9, period: "total", currentSpendUsd: 1, periodStart: new Date(0) });
    const { _id } = await conversations.createConversation(alice);
    const [step, t] = [newId(), turn("once")];
    await Promise.all(Array.from({ length: 5 }, () => recordUsage(alice, step, reply(0.25))));
    await Promise.all(Array.from({ length: 5 }, () => conversations.appendTurn(_id, alice, t)));
    await conversations.appendTurn(_id, alice, turn("twice"));
    expect(await listUsage(alice)).toMatchObject([{ conversationCount: 1, outputTokens: 20, totalCostUsd: 0.25 }]);
    expect((await getLimit(alice))!.currentSpendUsd).toBe(1.25);
    const c = (await conversations.getConversation(_id, alice))!;
    expect(c.messages.map((m) => m.content)).toEqual(["once", "re: once", "twice", "re: twice"]);
    expect(c.totalCostUsd).toBe(0.5);
  });
});
