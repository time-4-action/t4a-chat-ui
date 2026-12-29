import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Decimal128, Long, MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, type Sql } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/gmail-crypto";
import { createDatabase } from "./helpers/store";

// Runs the bundled script as go-live does: a separate process, a real MongoDB
// and a real Postgres.

const MONGO = process.env.TEST_MONGODB_URL ?? "mongodb://127.0.0.1:57461";
const NAME = `chat_copy_${process.pid}_${Date.now()}`;
const T = new Date("2026-05-01T10:20:30.456Z");
const ALICE = "auth0|alice";

let mongo: MongoClient;
let db: Db;
let dir = "";
let script = "";
let target: Awaited<ReturnType<typeof createDatabase>>;
let sql: Sql;

beforeAll(async () => {
  mongo = await new MongoClient(MONGO).connect();
  db = mongo.db(NAME);
  dir = await mkdtemp(join(tmpdir(), "t4a-6-copy-"));
  script = join(dir, "copy.cjs");
  const { metafile } = await build({
    entryPoints: ["scripts/copy-from-mongo.ts"],
    bundle: true,
    platform: "node",
    outfile: script,
    logLevel: "error",
    metafile: true,
  });
  // Nothing that can send a message or call an outside service is in the script.
  const own = Object.keys(metafile!.inputs).filter((f) => !f.startsWith("node_modules/"));
  expect(own.sort()).toEqual(["lib/db.ts", "models/user-preference.ts", "scripts/copy-from-mongo.ts"]);
  expect(Object.keys(metafile!.inputs).join()).not.toMatch(/googleapis|google-auth|ai-sdk|anthropic|openai|auth0/);
});
afterAll(async () => {
  await db.dropDatabase();
  await mongo.close();
  await rm(dir, { recursive: true });
});
beforeEach(async () => {
  await db.dropDatabase();
  target = await createDatabase();
  sql = connect(target.url, 1);
  return async () => {
    await sql.end();
    await target.drop();
  };
});

function run(...args: string[]): Promise<{ code: number; out: string }> {
  const env = { NODE_ENV: "production" as const, PATH: process.env.PATH, MONGODB_URI: `${MONGO}/${NAME}`, DATABASE_URL: target.url };
  return new Promise((resolve) => {
    execFile("node", [script, ...args], { env }, (err, stdout, stderr) => {
      resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr });
    });
  });
}

const message = (content: string, extra: object = {}) => ({
  _id: new ObjectId(), role: "user", content, files: [], parts: [{ type: "text", text: content }], createdAt: T, ...extra,
});
const conversation = (extra: object = {}) => ({
  _id: new ObjectId(), __v: 0, userId: ALICE, title: "Prices", messages: [message("hi")], model: "claude-haiku-4-5-20251001",
  totalCostUsd: 0.0123456789, createdAt: T, updatedAt: new Date(T.getTime() + 5), ...extra,
});
const token = encrypt("fake-refresh-token");

async function seedAll() {
  const c = conversation();
  await db.collection("conversations").insertOne(c);
  await db.collection("userusages").insertOne({
    userId: ALICE, modelId: "m", conversationCount: 3, inputTokens: Long.fromNumber(5_000_000_000), outputTokens: 2,
    cacheReadTokens: 3, cacheCreationTokens: 4, totalCostUsd: 1.5, __v: 0,
  });
  await db.collection("userlimits").insertOne({
    userId: ALICE, limitUsd: 20, period: "monthly", currentSpendUsd: 1.5, periodStart: T, updatedAt: T,
  });
  const p = await db.collection("userpreferences").insertOne({
    userId: ALICE, personalInfo: { name: "Alice" }, communicationStyle: { tone: "formal", formality: "", signatureStyle: "" },
    emailTemplates: "", customInstructions: "Be brief", promptCaching: false, updatedAt: T,
  });
  await db.collection("usermemories").insertOne({
    userId: ALICE, workContext: "w", personalContext: "p", topOfMind: "t", recentActivity: "r", updatedAt: T,
  });
  await db.collection("usertones").insertOne({
    userId: ALICE, name: "Brief", description: "", tags: ["a", "b"], examples: "", customPrompt: "", characteristics: "",
    generatedPrompt: "g", isActive: true, createdAt: T, updatedAt: T,
  });
  await db.collection("usergmails").insertOne({
    userId: ALICE, encryptedRefreshToken: token.ciphertext, iv: token.iv, authTag: token.authTag,
    googleEmail: "alice@example.com", connectedAt: T, updatedAt: T,
  });
  return { conversation: c, preferenceId: p.insertedId.toHexString() };
}

describe("copy-from-mongo", () => {
  it("copies every collection exactly, and again without effect", async () => {
    const seeded = await seedAll();
    const first = await run();
    expect(first.out).toContain("OK: every document is in Postgres");
    expect(first.code).toBe(0);
    expect(first.out).not.toContain("Missing or odd fields");
    // No contents and no tokens in the report.
    for (const secret of [token.ciphertext, token.iv, token.authTag, "alice@example.com", "Be brief", "Prices"]) {
      expect(first.out).not.toContain(secret);
    }

    const [c] = await sql`SELECT * FROM conversations`;
    expect(c).toEqual({
      id: seeded.conversation._id.toHexString(),
      user_id: ALICE,
      title: "Prices",
      messages: JSON.parse(JSON.stringify(seeded.conversation.messages)),
      model: "claude-haiku-4-5-20251001",
      total_cost_usd: 0.0123456789,
      created_at: T,
      updated_at: seeded.conversation.updatedAt,
    });
    expect((await sql`SELECT * FROM user_usage`)[0]).toEqual({
      user_id: ALICE, model_id: "m", conversation_count: 3, input_tokens: 5_000_000_000, output_tokens: 2,
      cache_read_tokens: 3, cache_creation_tokens: 4, total_cost_usd: 1.5,
    });
    expect((await sql`SELECT * FROM user_limits`)[0]).toEqual({
      user_id: ALICE, limit_usd: 20, period: "monthly", current_spend_usd: 1.5, period_start: T, updated_at: T,
    });
    expect((await sql`SELECT * FROM user_preferences`)[0]).toMatchObject({
      id: seeded.preferenceId,
      personal_info: { name: "Alice", jobTitle: "", company: "", roleDescription: "" },
      custom_instructions: "Be brief",
      prompt_caching: false,
    });
    expect((await sql`SELECT * FROM user_memories`)[0]).toMatchObject({ user_id: ALICE, top_of_mind: "t" });
    expect((await sql`SELECT * FROM user_tones`)[0]).toMatchObject({ name: "Brief", tags: ["a", "b"], is_active: true });
    const [g] = await sql`SELECT * FROM user_gmail`;
    expect(decrypt(g.encrypted_refresh_token, g.iv, g.auth_tag)).toBe("fake-refresh-token");

    const second = await run();
    expect(second.code).toBe(0);
    expect(second.out).toContain("conversations 1 -> conversations 1 (0 added) ok");
  });

  it("--dry-run reports the same and writes nothing", async () => {
    await seedAll();
    const { code, out } = await run("--dry-run");
    expect(code).toBe(0);
    expect(out).toContain("conversations 1 -> conversations 1 (1 added) ok");
    expect(out).toContain("dry run, nothing was written");
    expect(await sql`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'`).toHaveLength(0);
  });

  it("stores NUL characters as nothing, and says so", async () => {
    await db.collection("conversations").insertOne(
      conversation({ title: "a\u0000b", messages: [message("c\u0000d", { parts: [{ type: "tool-x", output: { k: "e\u0000f" } }] })] }),
    );
    const { code, out } = await run();
    expect(code).toBe(0);
    expect(out).toContain("conversations: title had a NUL character, removed (1:");
    expect(out).toContain("conversations: messages had a NUL character, removed (1:");
    const [c] = await sql`SELECT title, messages FROM conversations`;
    expect(c).toMatchObject({ title: "ab", messages: [{ content: "cd", parts: [{ output: { k: "ef" } }] }] });
  });

  it("copies documents with missing or odd fields and reports each", async () => {
    const id = new ObjectId();
    await db.collection("conversations").insertMany([
      { _id: id, userId: ALICE, messages: [{ role: "user", content: "old" }] },
      conversation({ userId: undefined, title: 7, totalCostUsd: Decimal128.fromString("1.25"), createdAt: T.toISOString(), pinned: true }),
    ]);
    await db.collection("userusages").insertOne({ userId: ALICE, modelId: "m", inputTokens: 1.5, totalCostUsd: 1 });
    const { code, out } = await run();
    expect(code).toBe(0);
    for (const s of [
      "title is missing, stored as \"New Chat\"",
      "createdAt is missing or not a date, taken from the _id",
      "updatedAt is missing or not a date, taken from createdAt",
      "a message without _id, given one",
      "no owner, only an admin can open it",
      "title is not text, converted",
      "totalCostUsd is not a plain number, converted",
      "createdAt is not a date, converted",
      "unknown field pinned, NOT copied",
      "inputTokens is not a whole number, rounded",
      "cacheReadTokens is missing, stored as 0",
    ]) {
      expect(out).toContain(s);
    }
    const [old] = await sql`SELECT * FROM conversations WHERE id = ${id.toHexString()}`;
    expect(old).toMatchObject({ created_at: id.getTimestamp(), updated_at: id.getTimestamp(), total_cost_usd: 0 });
    expect(old.messages).toEqual([{ _id: expect.stringMatching(/^[0-9a-f]{24}$/), role: "user", content: "old" }]);
    expect((await sql`SELECT title, total_cost_usd FROM conversations WHERE user_id IS NULL`)[0]).toEqual({
      title: "7",
      total_cost_usd: 1.25,
    });
    // The generated message id is stable, so a second run sees no difference.
    expect((await run()).code).toBe(0);
  });

  it("fails when a document can't be stored, naming it, and keeps the rest", async () => {
    const bad = new ObjectId();
    await db.collection("usergmails").insertMany([
      { _id: bad, userId: "auth0|bob", iv: "i", authTag: "t" },
      { userId: ALICE, encryptedRefreshToken: "c", iv: "i", authTag: "t", googleEmail: "", connectedAt: T, updatedAt: T },
    ]);
    // Two documents for one user: only possible where MongoDB's unique index was missing.
    await db.collection("usermemories").insertMany([
      { userId: ALICE, workContext: "one", updatedAt: T },
      { userId: ALICE, workContext: "two", updatedAt: T },
    ]);
    const { code, out } = await run();
    expect(code).toBe(1);
    expect(out).toContain(`usergmails ${bad.toHexString()}: NOT copied, encryptedRefreshToken is missing`);
    expect(out).toContain("usergmails 2 -> user_gmail 1 (1 added) MISMATCH");
    expect(out).toContain("usermemories 2 -> user_memories 1 (1 added) MISMATCH");
    expect(await sql`SELECT 1 FROM user_gmail`).toHaveLength(1);
  });

  it("never overwrites what the app wrote since; --replace starts over", async () => {
    const { conversation: c } = await seedAll();
    await run();
    await sql`UPDATE conversations SET title = 'Renamed on Postgres'`;
    await sql`INSERT INTO conversations (id, user_id) VALUES ('new-on-postgres', ${ALICE})`;
    const again = await run();
    expect(again.code).toBe(1);
    expect(again.out).toContain(`conversations ${c._id.toHexString()}: NOT copied, Postgres holds a different row`);
    expect(again.out).toContain("conversations: 1 documents but 2 rows");
    expect((await sql`SELECT title FROM conversations WHERE id = ${c._id.toHexString()}`)[0].title).toBe("Renamed on Postgres");

    expect((await run("--replace", "--dry-run")).code).toBe(0);
    expect(await sql`SELECT 1 FROM conversations`).toHaveLength(2);
    expect((await run("--replace")).code).toBe(0);
    expect((await sql`SELECT title FROM conversations`).map((r) => r.title)).toEqual(["Prices"]);
  });

  it("refuses a mistyped option before touching anything", async () => {
    const { code, out } = await run("--dryrun");
    expect(code).toBe(1);
    expect(out).toContain("unknown argument --dryrun");
    expect(await sql`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'`).toHaveLength(0);
  });
});
