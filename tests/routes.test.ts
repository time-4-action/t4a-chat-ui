import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isValidElement } from "react";
import { calculateRequestCost } from "@/lib/models";
import { decrypt, encrypt } from "@/lib/gmail-crypto";
import { fakes, loginAs } from "./helpers/fakes";
import { openStore } from "./helpers/store";

// The behaviour of every route that touches the database, through the route
// handlers themselves. Written against the MongoDB version first and kept
// unchanged for Postgres, so it proves the responses stayed the same.

vi.mock("@/components/chat-window", () => ({ default: () => null }));

const ID = /^[0-9a-f]{24}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const HAIKU = "claude-haiku-4-5-20251001";
const DAY = 86_400_000;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;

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
  loginAs(alice);
});

async function call(handler: unknown, body?: unknown, id = ""): Promise<{ status: number; json: Json; text: string }> {
  const req = new NextRequest("http://localhost/x", {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await (handler as Handler)(req, { params: Promise.resolve({ id }) });
  const text = await res.text();
  let json: Json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a stream or a file */
  }
  return { status: res.status, json, text };
}

const conversations = () => import("@/app/api/conversations/route");
const conversation = () => import("@/app/api/conversations/[id]/route");
const tones = () => import("@/app/api/tones/route");
const tone = () => import("@/app/api/tones/[id]/route");
const preferences = () => import("@/app/api/preferences/route");
const memory = () => import("@/app/api/memory/route");
const usage = () => import("@/app/api/usage/route");
const chat = () => import("@/app/api/chat/route");

const newConversation = async (): Promise<string> => (await call((await conversations()).POST)).json._id;
const getConversation = async (id: string) => call((await conversation()).GET, undefined, id);
const user = (text: string) => ({ id: "u", role: "user", parts: [{ type: "text", text }] });
const assistant = (text: string) => ({ id: "a", role: "assistant", parts: [{ type: "text", text }] });
const say = async (conversationId: string, messages: unknown[], extra: object = {}) =>
  call((await chat()).POST, { conversationId, messages, ...extra });
const newTone = async (body: object = {}) => (await call((await tones()).POST, { name: "Brief", ...body })).json;

const cost = calculateRequestCost(HAIKU, 1000, 500, 200, 100);

describe("without a session", () => {
  it("answers 401", async () => {
    fakes.session = null;
    for (const handler of [
      (await conversations()).GET,
      (await conversations()).POST,
      (await conversation()).GET,
      (await conversation()).DELETE,
      (await tones()).GET,
      (await tone()).DELETE,
      (await preferences()).GET,
      (await memory()).GET,
      (await usage()).GET,
      (await chat()).POST,
    ]) {
      expect((await call(handler)).status).toBe(401);
    }
  });
});

describe("conversations", () => {
  it("creates one with the defaults", async () => {
    const { status, json } = await call((await conversations()).POST);
    expect(status).toBe(200);
    expect(json).toEqual({
      _id: expect.stringMatching(ID),
      __v: 0,
      userId: alice,
      title: "New Chat",
      messages: [],
      model: "claude-sonnet-4-6",
      totalCostUsd: 0,
      createdAt: expect.stringMatching(ISO),
      updatedAt: expect.stringMatching(ISO),
    });
    expect((await getConversation(json._id)).json).toEqual(json);
  });

  it("lists the user's latest 50, newest first, without messages", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) ids.push(await newConversation());
    await new Promise((r) => setTimeout(r, 5));
    await call((await conversation()).PATCH, { title: "Renamed" }, ids[10]);
    loginAs(bob);
    await newConversation();
    loginAs(alice);

    const { json } = await call((await conversations()).GET);
    expect(json).toHaveLength(50);
    expect(json[0]).toEqual({
      _id: ids[10],
      title: "Renamed",
      createdAt: expect.stringMatching(ISO),
      updatedAt: expect.stringMatching(ISO),
    });
    const times = json.map((c: Json) => c.updatedAt);
    expect(times).toEqual([...times].sort().reverse());
    expect(json.every((c: Json) => ids.includes(c._id))).toBe(true);
  });

  it("renames and deletes", async () => {
    const id = await newConversation();
    const renamed = await call((await conversation()).PATCH, { title: "Prices" }, id);
    expect(renamed.json).toMatchObject({ _id: id, title: "Prices", messages: [] });
    // No title in the body: only updatedAt moves.
    expect((await call((await conversation()).PATCH, {}, id)).json.title).toBe("Prices");
    expect((await call((await conversation()).DELETE, undefined, id)).json).toEqual({ success: true });
    expect((await getConversation(id)).status).toBe(404);
    expect((await call((await conversation()).DELETE, undefined, id)).json).toEqual({ success: true });
  });

  it("keeps other users out; an admin may only look", async () => {
    const id = await newConversation();
    loginAs(bob);
    expect((await getConversation(id)).status).toBe(404);
    expect((await call((await conversation()).PATCH, { title: "Mine" }, id)).status).toBe(404);
    await call((await conversation()).DELETE, undefined, id);
    const exported = await call((await import("@/app/api/export/route")).POST, {
      source: "conversation",
      format: "markdown",
      conversationId: id,
    });
    expect(exported.status).toBe(404);

    loginAs(bob, ["admin:all"]);
    expect((await getConversation(id)).json).toMatchObject({ _id: id, title: "New Chat" });
    expect((await call((await conversation()).PATCH, { title: "Mine" }, id)).status).toBe(404);
    await call((await conversation()).DELETE, undefined, id);
    expect((await say(id, [user("hi")])).status).toBe(403);

    loginAs(alice);
    expect((await getConversation(id)).json).toMatchObject({ title: "New Chat", messages: [] });
  });
});

describe("tones", () => {
  it("creates, lists newest first, edits and deletes", async () => {
    fakes.generated = JSON.stringify({ characteristics: "Short.", systemPrompt: "Write short." });
    const created = await call((await tones()).POST, {
      name: " Brief ",
      description: "d",
      tags: ["short", "dry"],
      customPrompt: "No greetings.",
    });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({
      _id: expect.stringMatching(ID),
      __v: 0,
      userId: alice,
      name: "Brief",
      description: "d",
      tags: ["short", "dry"],
      examples: "",
      customPrompt: "No greetings.",
      characteristics: "Short.",
      generatedPrompt: "Write short.\n\nNo greetings.",
      isActive: false,
      createdAt: expect.stringMatching(ISO),
      updatedAt: expect.stringMatching(ISO),
    });
    await new Promise((r) => setTimeout(r, 5));
    const second = await newTone({ name: "Second" });
    expect((await call((await tones()).GET)).json).toEqual([second, created.json]);

    const edited = await call((await tone()).PATCH, { name: "Longer" }, created.json._id);
    expect(edited.json).toEqual({
      ...created.json,
      name: "Longer",
      description: "",
      tags: [],
      customPrompt: "",
      characteristics: "",
      generatedPrompt: "",
      updatedAt: expect.stringMatching(ISO),
    });
    expect((await call((await tone()).PATCH, { name: " " }, second._id)).status).toBe(400);
    expect((await call((await tone()).DELETE, undefined, second._id)).json).toEqual({ ok: true });
    expect((await call((await tones()).GET)).json).toHaveLength(1);
  });

  it("has at most one active tone", async () => {
    const a = await newTone({ name: "A" });
    const b = await newTone({ name: "B" });
    const active = async () =>
      (await call((await tones()).GET)).json.filter((t: Json) => t.isActive).map((t: Json) => t.name);
    expect((await call((await tone()).PATCH, { isActive: true }, a._id)).json).toMatchObject({ _id: a._id, isActive: true });
    await call((await tone()).PATCH, { isActive: true }, b._id);
    expect(await active()).toEqual(["B"]);
    await call((await tone()).PATCH, { isActive: false }, b._id);
    expect(await active()).toEqual([]);
  });

  it("keeps other users out", async () => {
    const mine = await newTone();
    await call((await tone()).PATCH, { isActive: true }, mine._id);
    loginAs(bob);
    expect((await call((await tones()).GET)).json).toEqual([]);
    expect((await call((await tone()).PATCH, { name: "Taken" }, mine._id)).json).toBeNull();
    expect((await call((await tone()).PATCH, { isActive: false }, mine._id)).json).toBeNull();
    expect((await call((await tone()).PATCH, { isActive: true }, mine._id)).json).toBeNull();
    await call((await tone()).DELETE, undefined, mine._id);
    loginAs(alice);
    expect((await call((await tones()).GET)).json).toMatchObject([{ name: "Brief", isActive: true }]);
  });
});

describe("preferences", () => {
  it("answers 400 when promptCaching is not true or false, and changes nothing", async () => {
    for (const promptCaching of ["false", 0, {}]) {
      const { status, json } = await call((await preferences()).PUT, { promptCaching, customInstructions: "x" });
      expect(status).toBe(400);
      expect(json.error).toContain("promptCaching");
    }
    expect((await call((await preferences()).GET)).json).toEqual({});
  });

  it("is empty at first, fills the defaults on the first save, keeps what a later save leaves out", async () => {
    expect((await call((await preferences()).GET)).json).toEqual({});

    const first = await call((await preferences()).PUT, { promptCaching: false });
    expect(first.json).toEqual({
      _id: expect.stringMatching(ID),
      __v: 0,
      userId: alice,
      personalInfo: { name: "", jobTitle: "", company: "", roleDescription: "" },
      communicationStyle: { tone: "", formality: "", signatureStyle: "" },
      emailTemplates: "",
      customInstructions: "",
      promptCaching: false,
      updatedAt: expect.stringMatching(ISO),
    });

    await call((await preferences()).PUT, {
      personalInfo: { name: "Alice", company: "Example", shoeSize: 38 },
      customInstructions: "Be brief",
      somethingElse: 1,
      userId: bob,
    });
    // A nested group is replaced as a whole.
    const last = await call((await preferences()).PUT, { personalInfo: { name: "Alice B." } });
    expect(last.json).toEqual({
      ...first.json,
      personalInfo: { name: "Alice B.", jobTitle: "", company: "", roleDescription: "" },
      customInstructions: "Be brief",
      updatedAt: expect.stringMatching(ISO),
    });
    expect((await call((await preferences()).GET)).json).toEqual(last.json);

    loginAs(bob);
    expect((await call((await preferences()).GET)).json).toEqual({});
  });
});

describe("memory", () => {
  const empty = { workContext: "", personalContext: "", topOfMind: "", recentActivity: "", updatedAt: null };

  it("imports, clears one section, clears all, per user", async () => {
    expect((await call((await memory()).GET)).json).toEqual(empty);
    fakes.generated = JSON.stringify({ workContext: "Works at Example.", personalContext: "Skis.", topOfMind: "" });
    const imported = { workContext: "Works at Example.", personalContext: "Skis.", topOfMind: "", recentActivity: "" };
    expect((await call((await memory()).POST, { text: "x" })).json).toEqual(imported);

    loginAs(bob);
    expect((await call((await memory()).GET)).json).toEqual(empty);
    await call((await memory()).DELETE, { all: true });

    loginAs(alice);
    expect((await call((await memory()).GET)).json).toEqual({ ...imported, updatedAt: expect.stringMatching(ISO) });
    expect((await call((await memory()).DELETE, { section: "userId" })).status).toBe(400);
    expect((await call((await memory()).DELETE, { section: "workContext" })).json).toEqual({ ok: true });
    expect((await call((await memory()).GET)).json).toMatchObject({ workContext: "", personalContext: "Skis." });
    expect((await call((await memory()).DELETE, { all: true })).json).toEqual({ ok: true });
    expect((await call((await memory()).GET)).json).toMatchObject({ workContext: "", personalContext: "" });
  });
});

describe("chat", () => {
  it("stores a question and a reply with NUL characters, without them", async () => {
    const id = await newConversation();
    fakes.reply = { ...fakes.reply, text: "an\u0000swer" };
    await say(id, [user("quest\u0000ion")]);
    const { json } = await getConversation(id);
    expect(json.title).toBe("question");
    expect(json.messages.map((m: Json) => m.content)).toEqual(["question", "answer"]);
    expect(json.messages.map((m: Json) => m.parts.at(-1).text)).toEqual(["question", "answer"]);
    expect((await call((await usage()).GET)).json.totalCostUsd).toBe(cost);
  });

  it("stores the turn, its cost and its tokens", async () => {
    const id = await newConversation();
    const image = { type: "file", mediaType: "image/png", filename: "a.png", url: "data:image/png;base64,iVBORw0KGgo=" };
    const first = await say(id, [{ id: "u", role: "user", parts: [image, { type: "text", text: "Stock of SKU 1?" }] }]);
    expect(first.status).toBe(200);
    expect(first.text).toContain("Hello back");

    const { json } = await getConversation(id);
    expect(json).toMatchObject({ title: "Stock of SKU 1?", model: HAIKU, userId: alice });
    expect(json.totalCostUsd).toBeCloseTo(cost, 12);
    const file = { mediaType: "image/png", filename: "a.png", url: image.url };
    expect(json.messages).toEqual([
      {
        _id: expect.stringMatching(ID),
        role: "user",
        content: "Stock of SKU 1?",
        files: [file],
        parts: [{ type: "file", ...file }, { type: "text", text: "Stock of SKU 1?", state: "done" }],
        createdAt: expect.stringMatching(ISO),
      },
      {
        _id: expect.stringMatching(ID),
        role: "assistant",
        content: "Hello back",
        files: [],
        parts: [{ type: "step-start" }, { type: "text", text: "Hello back", state: "done" }],
        createdAt: expect.stringMatching(ISO),
      },
    ]);

    await say(id, [user("Stock of SKU 1?"), assistant("Hello back"), user("And SKU 2?")]);
    const again = (await getConversation(id)).json;
    expect(again.title).toBe("Stock of SKU 1?");
    expect(again.messages.map((m: Json) => m.content)).toEqual(["Stock of SKU 1?", "Hello back", "And SKU 2?", "Hello back"]);
    expect(again.totalCostUsd).toBeCloseTo(2 * cost, 12);

    const u = (await call((await usage()).GET)).json;
    expect(u).toEqual({
      totalCostUsd: expect.closeTo(2 * cost, 12),
      conversationCount: 1,
      byModel: [
        {
          modelId: HAIKU,
          conversationCount: 1,
          inputTokens: 2000,
          outputTokens: 1000,
          cacheReadTokens: 400,
          cacheCreationTokens: 200,
          totalCostUsd: expect.closeTo(2 * cost, 12),
        },
      ],
      limit: null,
    });

    const exported = await call((await import("@/app/api/export/route")).POST, {
      source: "conversation",
      format: "markdown",
      conversationId: id,
    });
    expect(exported.text).toContain("And SKU 2?");

    loginAs(bob);
    expect((await call((await usage()).GET)).json).toEqual({ totalCostUsd: 0, conversationCount: 0, byModel: [], limit: null });
  });

  it("opens a conversation page with the stored messages", async () => {
    const id = await newConversation();
    await say(id, [user("Hi")]);
    const { default: Page } = await import("@/app/chat/[id]/page");
    const page = await Page({ params: Promise.resolve({ id }) });
    if (!isValidElement<Json>(page)) throw new Error("no page");
    expect(page.props).toMatchObject({ conversationId: id, initialModel: HAIKU, readOnly: false });
    expect(page.props.initialCost).toBeCloseTo(cost, 12);
    expect(page.props.initialMessages).toEqual([
      { id: expect.stringMatching(ID), role: "user", parts: [{ type: "text", text: "Hi", state: "done" }] },
      {
        id: expect.stringMatching(ID),
        role: "assistant",
        parts: [{ type: "step-start" }, { type: "text", text: "Hello back", state: "done" }],
      },
    ]);
    loginAs(bob);
    await expect(Page({ params: Promise.resolve({ id }) })).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("puts preferences, memory and the tone into the prompt, only the user's own", async () => {
    await call((await preferences()).PUT, { personalInfo: { name: "Alice" }, customInstructions: "Be brief" });
    fakes.generated = JSON.stringify({ workContext: "Sells boards." });
    await call((await memory()).POST, { text: "x" });
    const brief = await newTone({ name: "Brief", customPrompt: "No greetings." });
    const other = await newTone({ name: "Other", customPrompt: "Greet twice." });
    await call((await tone()).PATCH, { isActive: true }, brief._id);

    const promptFor = async (extra: object = {}) => {
      await say(await newConversation(), [user("Hi")], extra);
      return fakes.systemPrompts.at(-1)!;
    };
    const active = await promptFor();
    for (const s of ["Name: Alice", "Be brief", "Sells boards.", "No greetings."]) expect(active).toContain(s);
    const chosen = await promptFor({ toneId: other._id });
    expect(chosen).toContain("Greet twice.");
    expect(chosen).not.toContain("No greetings.");

    loginAs(bob);
    const bobs = await promptFor({ toneId: brief._id });
    for (const s of ["Alice", "Be brief", "Sells boards.", "No greetings."]) expect(bobs).not.toContain(s);
  });

  it("updates the memory after the reply", async () => {
    fakes.generated = JSON.stringify({ topOfMind: "Asks about stock." });
    await say(await newConversation(), [user("Hi")]);
    await vi.waitFor(async () =>
      expect((await call((await memory()).GET)).json).toMatchObject({ topOfMind: "Asks about stock.", workContext: "" }),
    );
  });

  it("counts every reply when several finish at the same time", async () => {
    await store.setLimit(alice, { limitUsd: 100, period: "total", currentSpendUsd: 1, periodStart: new Date(0) });
    const id = await newConversation();
    const N = 8;
    let waiting = 0;
    let release = () => {};
    const all = new Promise<void>((r) => (release = r));
    fakes.beforeReplyEnds = () => {
      if (++waiting === N) release();
      return all;
    };
    const replies = await Promise.all(Array.from({ length: N }, (_, i) => say(id, [user(`Question ${i}`)])));
    expect(replies.map((r) => r.status)).toEqual(Array(N).fill(200));

    const { json } = await getConversation(id);
    expect(json.messages).toHaveLength(2 * N);
    expect(new Set(json.messages.map((m: Json) => m._id)).size).toBe(2 * N);
    expect(json.totalCostUsd).toBeCloseTo(N * cost, 10);
    const u = (await call((await usage()).GET)).json;
    expect(u.byModel).toHaveLength(1);
    expect(u.byModel[0]).toMatchObject({ conversationCount: N, inputTokens: N * 1000, outputTokens: N * 500 });
    expect(u.totalCostUsd).toBeCloseTo(N * cost, 10);
    expect(u.limit.currentSpendUsd).toBeCloseTo(1 + N * cost, 10);
  });

  it("saves a reply with a NUL character", async () => {
    const id = await newConversation();
    fakes.reply = { ...fakes.reply, text: "before\u0000after" };
    expect((await say(id, [user("pasted\u0000text")])).status).toBe(200);
    const { json } = await getConversation(id);
    expect(json.messages.map((m: Json) => m.content.replace("\u0000", ""))).toEqual(["pastedtext", "beforeafter"]);
    expect(json.title.replace("\u0000", "")).toBe("pastedtext");
  });
});

describe("spending limit", () => {
  it("refuses a message over the limit and says when it resets", async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    await store.setLimit(alice, { limitUsd: 5, period: "daily", currentSpendUsd: 5, periodStart: start });
    const id = await newConversation();
    const { status, json } = await say(id, [user("Hi")]);
    expect(status).toBe(429);
    const reset = new Date(start);
    reset.setDate(reset.getDate() + 1);
    expect(json).toEqual({
      error: "limit_exceeded",
      limitUsd: 5,
      currentSpendUsd: 5,
      period: "daily",
      resetAt: reset.toISOString(),
    });
    expect((await getConversation(id)).json.messages).toEqual([]);
  });

  it("never resets a total limit", async () => {
    await store.setLimit(alice, { limitUsd: 5, period: "total", currentSpendUsd: 6, periodStart: new Date(0) });
    const { status, json } = await say(await newConversation(), [user("Hi")]);
    expect(status).toBe(429);
    expect(json).toMatchObject({ resetAt: null, currentSpendUsd: 6 });
  });

  it.each(["daily", "weekly", "monthly"])("starts a new %s window at zero", async (period) => {
    await store.setLimit(alice, {
      limitUsd: 5,
      period,
      currentSpendUsd: 6,
      periodStart: new Date(Date.now() - 40 * DAY),
    });
    expect((await say(await newConversation(), [user("Hi")])).status).toBe(200);
    const limit = await store.getLimit(alice);
    expect(limit!.currentSpendUsd).toBeCloseTo(cost, 12);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    if (period === "weekly") start.setDate(start.getDate() - start.getDay());
    if (period === "monthly") start.setDate(1);
    expect(new Date(limit!.periodStart).toISOString()).toBe(start.toISOString());

    const u = (await call((await usage()).GET)).json;
    expect(u.limit).toEqual({
      limitUsd: 5,
      period,
      currentSpendUsd: expect.closeTo(cost, 12),
      periodStart: start.toISOString(),
    });
  });
});

describe("gmail", () => {
  const status = async () => call((await import("@/app/api/gmail/status/route")).GET);

  it("stores the encrypted token, reports the account and disconnects", async () => {
    expect((await status()).json).toEqual({ connected: false });

    const google = (url: string) =>
      Response.json(
        url.endsWith("/token")
          ? { refresh_token: "fake-refresh", access_token: "fake-access" }
          : { email: "alice@example.com" },
      );
    fakes.fetch = google;
    const connect = await (await import("@/app/api/gmail/connect/route")).GET();
    const state = new URL(connect.headers.get("location")!).searchParams.get("state");
    const { GET } = await import("@/app/api/gmail/callback/route");
    const back = await GET(
      new NextRequest(`http://localhost:3000/api/gmail/callback?code=c&state=${state}`, {
        headers: { cookie: connect.headers.get("set-cookie")!.split(";")[0] },
      }),
    );
    expect(back.headers.get("location")).toBe("http://localhost:3000/settings?gmailConnected=true");

    const { json } = await status();
    expect(json).toEqual({ connected: true, email: "alice@example.com", connectedAt: expect.stringMatching(ISO) });
    const stored = await store.getGmail(alice);
    expect(JSON.stringify(stored)).not.toContain("fake-refresh");
    expect(decrypt(stored!.encryptedRefreshToken as string, stored!.iv as string, stored!.authTag as string)).toBe(
      "fake-refresh",
    );
    // The format in the database, so copied rows stay readable.
    expect(Object.keys(encrypt("x"))).toEqual(["ciphertext", "iv", "authTag"]);
    expect(stored!.iv).toMatch(/^[0-9a-f]{24}$/);
    expect(stored!.authTag).toMatch(/^[0-9a-f]{32}$/);

    const { getGmailAccessToken } = await import("@/lib/gmail-token");
    expect(await getGmailAccessToken(alice)).toBe("fake-access");
    expect(await getGmailAccessToken(bob)).toBeNull();

    const { DELETE } = await import("@/app/api/gmail/disconnect/route");
    loginAs(bob);
    expect((await status()).json).toEqual({ connected: false });
    expect(await (await DELETE()).json()).toEqual({ ok: true });
    loginAs(alice);
    expect((await status()).json.connected).toBe(true);
    expect(await (await DELETE()).json()).toEqual({ ok: true });
    expect((await status()).json).toEqual({ connected: false });
  });
});
