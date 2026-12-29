import { tool, jsonSchema, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { contentDisposition } from "@/lib/content-disposition";
import { inlineFilesOnly, keepInlineFiles } from "@/lib/message-files";
import { calculateRequestCost } from "@/lib/models";
import { fakes, loginAs } from "./helpers/fakes";
import { openStore } from "./helpers/store";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// The chat model answers with these steps, in order; the last one repeats.
const HAIKU = "claude-haiku-4-5-20251001";
const model = vi.hoisted(() => ({ steps: [] as Json[], prompts: [] as Json[], beforeEnd: async () => {} }));
vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: () => () =>
    new MockLanguageModelV3({
      // The memory summary; "{}" changes nothing.
      doGenerate: async () => ({
        content: [{ type: "text", text: "{}" }],
        finishReason: { unified: "stop", raw: "x" },
        usage: { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } },
        warnings: [],
      }),
      doStream: async ({ prompt }) => {
        const step = model.steps[Math.min(model.prompts.length, model.steps.length - 1)];
        model.prompts.push(prompt);
        const body = step.tool
          ? [{ type: "tool-call", toolCallId: `t${model.prompts.length}`, toolName: "lookup", input: "{}" }]
          : step.text === ""
            ? []
            : [{ type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: step.text }, { type: "text-end", id: "1" }];
        const end = step.error
          ? { type: "error", error: new Error("provider stopped") }
          : {
              type: "finish",
              finishReason: { unified: step.tool ? "tool-calls" : "stop", raw: "x" },
              usage: {
                inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 100, text: 100, reasoning: 0 },
              },
            };
        const chunks = [{ type: "stream-start", warnings: [] }, ...body, end] as Json[];
        return {
          stream: simulateReadableStream({ chunks }).pipeThrough(
            new TransformStream({
              async transform(chunk, controller) {
                if (chunk === end) await model.beforeEnd();
                controller.enqueue(chunk);
              },
            }),
          ),
        };
      },
    }),
}));
vi.mock("@/lib/gmail-token", () => ({ getGmailAccessToken: async () => "fake-access" }));
vi.mock("@/lib/gmail-tools", () => ({
  buildGmailTools: () => ({
    lookup: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => "found" }),
  }),
}));
const attachment = vi.hoisted(() => ({ data: "" }));
vi.mock("googleapis", () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    gmail: () => ({ users: { messages: { attachments: { get: async () => ({ data: attachment }) } } } }),
  },
}));

let store: Awaited<ReturnType<typeof openStore>>;
let users = 0;
let alice = "";
let bob = "";
beforeAll(async () => {
  store = await openStore();
});
afterAll(() => store.close());
beforeEach(() => {
  users++;
  alice = `auth0|alice-${users}`;
  bob = `auth0|bob-${users}`;
  loginAs(alice);
  model.steps = [{ text: "Hello back" }];
  model.prompts = [];
  model.beforeEnd = async () => {};
});

const post = async (body: unknown, signal?: AbortSignal) => {
  const { POST } = await import("@/app/api/chat/route");
  return POST(new NextRequest("http://localhost/api/chat", { method: "POST", body: JSON.stringify(body), signal }));
};
const newConversation = async (): Promise<string> =>
  (await (await (await import("@/app/api/conversations/route")).POST()).json())._id;
const readConversation = async (id: string): Promise<Json> => {
  const { GET } = await import("@/app/api/conversations/[id]/route");
  return (await GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ id }) })).json();
};
const usage = async (): Promise<Json> => (await (await import("@/app/api/usage/route")).GET()).json();
const text = (t: string) => ({ type: "text", text: t });
const file = (url: unknown, extra: object = {}) => ({ type: "file", mediaType: "image/png", filename: "a.png", url, ...extra });
const user = (...parts: object[]) => ({ id: "u", role: "user", parts });
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const stepCost = calculateRequestCost(HAIKU, 1000, 100);

describe("message files", () => {
  it.each([
    "https://files.example.com/a.png",
    " HTTP://files.example.com/a.png",
    "ht\ntp://files.example.com/a.png",
    "//files.example.com/a.png",
    "file:///tmp/a.png",
    "blob:https://files.example.com/1",
    "file-abc123",
    "data:text/plain,hello",
    "data:,https://files.example.com/;base64,x",
    "",
    null,
    { href: PNG },
  ])("keeps %j out of the prompt and out of the store", async (url) => {
    const fetched = vi.fn(() => new Response("x"));
    fakes.fetch = fetched;
    const id = await newConversation();
    const res = await post({
      conversationId: id,
      messages: [
        user(file(url), text("Look")),
        { id: "a", role: "assistant", parts: [{ type: "step-start" }, file(url), text("Yes")] },
        user(file(url, { mediaType: "application/pdf" }), text("And now?")),
      ],
    });
    expect(await res.text()).toContain("Hello back");
    expect(fetched).not.toHaveBeenCalled();
    const parts = model.prompts[0].flatMap((m: Json) => (Array.isArray(m.content) ? m.content : []));
    expect(parts.filter((p: Json) => p.type === "file")).toEqual([]);
    expect(JSON.stringify(parts)).toContain('The file \\"a.png\\" is not available any more.');
    const saved = await readConversation(id);
    expect(saved.messages[0].files).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain("example.com");
  });

  it.each([PNG, " DATA:image/png;base64,iVBORw0KGgo="])("passes %j on to the model", async (url) => {
    const res = await post({ messages: [user(file(url), text("Look"))] });
    expect(await res.text()).toContain("Hello back");
    const content = model.prompts[0].at(-1).content;
    expect(content[0]).toMatchObject({ type: "file", mediaType: "image/png", data: "iVBORw0KGgo=" });
  });

  it("leaves tool results as they are, without opening links in them", async () => {
    const fetched = vi.fn(() => new Response("x"));
    fakes.fetch = fetched;
    const output = { type: "content", value: [{ type: "image-url", url: "https://files.example.com/a.png" }] };
    const res = await post({
      messages: [
        user(text("Look")),
        { id: "a", role: "assistant", parts: [{ type: "tool-lookup", toolCallId: "c", state: "output-available", input: {}, output }, text("Yes")] },
        user(text("And now?")),
      ],
    });
    expect(await res.text()).toContain("Hello back");
    expect(fetched).not.toHaveBeenCalled();
    const result = model.prompts[0].find((m: Json) => m.role === "tool").content[0].output;
    expect(result).toEqual({ type: "json", value: output });
  });

  it("drops provider options that come with a part", async () => {
    const options = { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" }, x: "from-the-page" } };
    const lookup = { type: "tool-lookup", toolCallId: "c", state: "output-available", input: {}, output: "found" };
    const res = await post({
      messages: [
        user(file(PNG, { providerMetadata: options }), { ...text("Look"), providerMetadata: options }),
        { id: "a", role: "assistant", parts: [{ ...lookup, callProviderMetadata: options }, text("Yes")] },
        user(text("And now?")),
      ],
    });
    expect(await res.text()).toContain("Hello back");
    expect(JSON.stringify(model.prompts[0])).toContain("found");
    expect(JSON.stringify(model.prompts[0])).not.toContain("from-the-page");
  });

  it("has a second check in the AI SDK's download step", async () => {
    const item = (url: string) => ({ url: new URL(url), isUrlSupportedByModel: true });
    expect(await inlineFilesOnly([item(PNG)])).toEqual([null]);
    await expect(inlineFilesOnly([item(PNG), item("https://files.example.com/a.png")])).rejects.toThrow("part of the message");
  });

  it("continues a stored conversation that has a PDF", async () => {
    const id = await newConversation();
    const pdf = file("data:application/pdf;base64,JVBERi0=", { mediaType: "application/pdf", filename: "offer.pdf" });
    await (await post({ conversationId: id, messages: [user(pdf, text("Read this"))] })).text();
    const stored = (await readConversation(id)).messages;
    expect(stored[0].files).toEqual([{ mediaType: "application/pdf", filename: "offer.pdf", url: "" }]);

    const history = stored.map((m: Json) => ({ id: m._id, role: m.role, parts: m.parts }));
    const res = await post({ conversationId: id, messages: [...history, user(text("And the price?"))] });
    expect(await res.text()).toContain("Hello back");
    expect((await readConversation(id)).messages).toHaveLength(4);
  });

  it("does not trip over messages without parts", () => {
    const odd = [{ id: "1", role: "user" }] as unknown as UIMessage[];
    expect(keepInlineFiles(odd)).toEqual(odd);
  });
});

describe("usage", () => {
  const expectSteps = async (n: number, conversations: number) => {
    const u = await usage();
    expect(u.byModel).toHaveLength(1);
    expect(u.byModel[0]).toMatchObject({ inputTokens: 1000 * n, outputTokens: 100 * n, conversationCount: conversations });
    expect(u.totalCostUsd).toBeCloseTo(n * stepCost, 12);
    expect(u.limit.currentSpendUsd).toBeCloseTo(n * stepCost, 12);
  };
  beforeEach(() => store.setLimit(alice, { limitUsd: 5, period: "total", currentSpendUsd: 0, periodStart: new Date(0) }));

  it("is counted once for a normal reply", async () => {
    const id = await newConversation();
    model.steps = [{ tool: true }, { text: "Done" }];
    await (await post({ conversationId: id, messages: [user(text("Hi"))] })).text();
    await expectSteps(2, 1);
    expect((await readConversation(id)).totalCostUsd).toBeCloseTo(2 * stepCost, 12);
  });

  it("is counted without a conversation", async () => {
    await (await post({ messages: [user(text("Hi"))] })).text();
    await expectSteps(1, 0);
  });

  it("is counted for an empty reply", async () => {
    model.steps = [{ text: "" }];
    await (await post({ conversationId: await newConversation(), messages: [user(text("Hi"))] })).text();
    await expectSteps(1, 1);
  });

  it("is counted for the finished steps of a reply that fails later", async () => {
    model.steps = [{ tool: true }, { text: "Half", error: true }];
    await (await post({ conversationId: await newConversation(), messages: [user(text("Hi"))] })).text();
    await expectSteps(1, 1);
  });

  it("is counted when the browser stops reading, and no further step starts", async () => {
    const id = await newConversation();
    model.steps = [{ tool: true }, { text: "Never asked for" }];
    const browser = new AbortController();
    let stopped = () => {};
    const gone = new Promise<void>((r) => (stopped = r));
    model.beforeEnd = () => gone;
    const res = await post({ conversationId: id, messages: [user(text("Hi"))] }, browser.signal);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    browser.abort();
    stopped();
    await vi.waitFor(() => expectSteps(1, 1));
    await new Promise((r) => setTimeout(r, 200));
    expect(model.prompts).toHaveLength(1);
    expect((await readConversation(id)).messages).toEqual([]);
  });

  it("stops the next message once the limit is reached", async () => {
    await store.setLimit(alice, { limitUsd: stepCost / 2, period: "total", currentSpendUsd: 0, periodStart: new Date(0) });
    expect((await post({ messages: [user(text("Hi"))] })).status).toBe(200);
    await vi.waitFor(async () => expect((await post({ messages: [user(text("Hi"))] })).status).toBe(429));
  });
});

describe("the conversation of a message", () => {
  it("must exist and be the user's own", async () => {
    const theirs = await newConversation();
    loginAs(bob);
    for (const conversationId of [theirs, "0123456789abcdef01234567", "new", { $ne: null }, ["x"], 7]) {
      const res = await post({ conversationId, messages: [user(text("Hi"))] });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("forbidden");
    }
    expect(model.prompts).toEqual([]);
    loginAs(alice);
    expect((await readConversation(theirs)).messages).toEqual([]);
  });
});

describe("gmail attachments", () => {
  const get = async (mimeType: string, filename = "a.bin") => {
    const { GET } = await import("@/app/api/gmail/attachment/route");
    const q = new URLSearchParams({ messageId: "m", attachmentId: "a", filename, mimeType });
    return (await GET(new NextRequest(`http://localhost/api/gmail/attachment?${q}`))).headers;
  };

  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])("shows %s in the page", async (type) => {
    const h = await get(type);
    expect(h.get("content-type")).toBe(type);
    expect(h.get("content-disposition")).toMatch(/^inline;/);
    expect(h.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    ["image/svg+xml", "application/octet-stream"],
    ["IMAGE/PNG", "application/octet-stream"],
    ["text/html", "application/octet-stream"],
    ["application/xhtml+xml", "application/octet-stream"],
    ["text/xml", "application/octet-stream"],
    ["image/png, text/html", "application/octet-stream"],
    ["", "application/octet-stream"],
    ["application/pdf", "application/pdf"],
    ["text/plain", "text/plain"],
  ])("downloads %j", async (type, served) => {
    const h = await get(type);
    expect(h.get("content-type")).toBe(served);
    expect(h.get("content-disposition")).toMatch(/^attachment;/);
    expect(h.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("gmail attachment names", () => {
  it.each([
    ["offer.pdf", "offer.pdf", "offer.pdf"],
    ["Ponudba č š ž Đ.pdf", "Ponudba c s z _.pdf", "Ponudba%20%C4%8D%20%C5%A1%20%C5%BE%20%C4%90.pdf"],
    ["価格 €.pdf", "__ _.pdf", "%E4%BE%A1%E6%A0%BC%20%E2%82%AC.pdf"],
    ['a"b\r\nX: y\\(1).pdf', "abX: y_(1).pdf", "abX%3A%20y%5C%281%29.pdf"],
    ["", "attachment", "attachment"],
  ])("%j", (name, ascii, encoded) => {
    const value = contentDisposition("attachment", name);
    expect(value).toBe(`attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
    expect(() => new Headers({ "Content-Disposition": value })).not.toThrow();
  });

  it("work in the route", async () => {
    const { GET } = await import("@/app/api/gmail/attachment/route");
    const q = new URLSearchParams({ messageId: "m", attachmentId: "a", filename: "Račun š.pdf", mimeType: "application/pdf" });
    const res = await GET(new NextRequest(`http://localhost/api/gmail/attachment?${q}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''Ra%C4%8Dun%20%C5%A1.pdf");
  });
});

describe("gmail connect", () => {
  const COOKIE = "__Host-gmail-state";
  const start = async () => {
    const res = await (await import("@/app/api/gmail/connect/route")).GET();
    const [pair, ...attributes] = res.headers.get("set-cookie")!.split("; ");
    return {
      state: new URL(res.headers.get("location")!).searchParams.get("state")!,
      cookie: pair,
      attributes: attributes.map((a) => a.toLowerCase()),
    };
  };
  const finish = async (state: string, cookie?: string) => {
    const { GET } = await import("@/app/api/gmail/callback/route");
    const url = `http://localhost:3000/api/gmail/callback?code=c&state=${encodeURIComponent(state)}`;
    const res = await GET(new NextRequest(url, { headers: cookie ? { cookie } : {} }));
    return { to: res.headers.get("location")!, setCookie: res.headers.get("set-cookie") };
  };
  const google = vi.fn((url: string) =>
    Response.json(url.endsWith("/token") ? { refresh_token: "fake", access_token: "fake" } : { email: "alice@example.com" }),
  );
  beforeEach(() => {
    google.mockClear();
    fakes.fetch = google;
  });

  it("uses a new random state each time, kept in a protected cookie", async () => {
    const a = await start();
    const b = await start();
    expect(a.state).toMatch(/^[0-9a-f]{64}$/);
    expect(a.state).not.toBe(b.state);
    expect(a.cookie).not.toBe(b.cookie);
    expect(a.cookie).not.toContain(a.state);
    expect(a.attributes).toEqual(expect.arrayContaining(["httponly", "secure", "samesite=lax", "path=/", "max-age=600"]));
  });

  it("connects with the matching pair and clears the cookie", async () => {
    const { state, cookie } = await start();
    const { to, setCookie } = await finish(state, cookie);
    expect(to).toContain("gmailConnected=true");
    expect(setCookie).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0`));
    expect(setCookie).toContain("Secure");
    expect(await store.getGmail(alice)).not.toBeNull();
  });

  it("refuses anything else before talking to Google", async () => {
    const mine = await start();
    const other = await start();
    for (const [state, cookie] of [
      [mine.state, undefined],
      [mine.state, other.cookie],
      [mine.state.slice(1), mine.cookie],
      ["", mine.cookie],
      [alice, mine.cookie],
      ["\u00e9".repeat(64), mine.cookie],
    ] as const) {
      const { to, setCookie } = await finish(state, cookie);
      expect(to).toContain("gmailError=invalid_state");
      expect(setCookie).toContain("Max-Age=0");
    }
    loginAs(bob); // the same browser, another user
    expect((await finish(mine.state, mine.cookie)).to).toContain("gmailError=invalid_state");
    expect(google).not.toHaveBeenCalled();
    expect(await store.getGmail(alice)).toBeNull();
    expect(await store.getGmail(bob)).toBeNull();
  });
});
