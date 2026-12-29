import { MockLanguageModelV3, simulateReadableStream } from "ai/test";

type Session = { user: { sub: string }; tokenSet?: { accessToken?: string } } | null;

export interface Reply {
  text: string;
  noCache: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

const defaultReply: Reply = { text: "Hello back", noCache: 1000, cacheRead: 200, cacheWrite: 100, output: 500 };

export const fakes = {
  session: null as Session,
  /** What the chat model streams back. */
  reply: defaultReply,
  /** Awaited before a streamed reply ends, to line up several replies. */
  beforeReplyEnds: async (): Promise<void> => {},
  /** What generateText returns (memory summary, tone analysis). */
  generated: "{}",
  /** Every system prompt a chat model received. */
  systemPrompts: [] as string[],
  fetch: undefined as undefined | ((url: string, init?: RequestInit) => Response),
};

export function resetFakes() {
  fakes.session = null;
  fakes.reply = defaultReply;
  fakes.beforeReplyEnds = async () => {};
  fakes.generated = "{}";
  fakes.systemPrompts = [];
  fakes.fetch = undefined;
}

const realFetch = globalThis.fetch;

export const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("data:")) return realFetch(url); // decoded in-process, no network
  if (!fakes.fetch) throw new Error(`unexpected network call in a test: ${url}`);
  return fakes.fetch(url, init);
};

export function loginAs(sub: string, permissions: string[] = []) {
  const payload = Buffer.from(JSON.stringify({ permissions })).toString("base64url");
  fakes.session = { user: { sub }, tokenSet: { accessToken: `x.${payload}.x` } };
}

export function mockModel(modelId: string) {
  return new MockLanguageModelV3({
    modelId,
    doGenerate: async () => ({
      content: [{ type: "text", text: fakes.generated }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async ({ prompt }) => {
      const system = prompt.find((m) => m.role === "system");
      if (system) fakes.systemPrompts.push(system.content as string);
      const r = fakes.reply;
      await fakes.beforeReplyEnds();
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: r.text },
            { type: "text-end", id: "1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: r.noCache + r.cacheRead + r.cacheWrite,
                  noCache: r.noCache,
                  cacheRead: r.cacheRead,
                  cacheWrite: r.cacheWrite,
                },
                outputTokens: { total: r.output, text: r.output, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });
}
