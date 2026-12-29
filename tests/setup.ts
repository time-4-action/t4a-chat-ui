import { beforeEach, vi } from "vitest";
import { fakeFetch, fakes, resetFakes } from "./helpers/fakes";

// Nothing in the tests may reach Anthropic, OpenAI, Google, MCP or Auth0: the
// models are mocks, `fetch` answers only what a test put in fakes.fetch, and the
// credentials are made up.
Object.assign(process.env, {
  ANTHROPIC_API_KEY: "test",
  OPENAI_API_KEY: "test",
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
  GMAIL_TOKEN_ENCRYPTION_KEY: "test-encryption-key",
  AUTH0_BASE_URL: "http://localhost:3000",
});
delete process.env.MCP_SERVER_URL;

vi.stubGlobal("fetch", fakeFetch);

vi.mock("@/lib/auth", () => ({
  auth0: {
    getSession: async () => fakes.session,
    getAccessToken: async () => {
      throw new Error("no Auth0 in tests");
    },
  },
}));

vi.mock("@ai-sdk/anthropic", async () => {
  const { mockModel } = await import("./helpers/fakes");
  return { createAnthropic: () => mockModel };
});
vi.mock("@ai-sdk/openai", async () => {
  const { mockModel } = await import("./helpers/fakes");
  return { createOpenAI: () => mockModel };
});

// The real Gmail tools can create drafts in a mailbox; tests never build them.
vi.mock("@/lib/gmail-tools", () => ({ buildGmailTools: () => ({}) }));

beforeEach(() => resetFakes());
