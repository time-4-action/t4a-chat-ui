import { readdirSync } from "node:fs";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "@/proxy";
import { fakes } from "./helpers/fakes";

// The proxy is the only place that asks for the "ai" role and whether the login still counts.

const login = vi.hoisted(() => ({
  idToken: undefined as string | undefined,
  expiresIn: 600,
  renewed: 0,
  renew: (() => {}) as (response: NextResponse) => void,
}));
vi.mock("@/lib/auth", () => ({
  auth0: {
    middleware: async () => NextResponse.next(),
    getSession: async () => (login.idToken ? { user: { sub: "auth0|ana" }, tokenSet: { idToken: login.idToken, refreshToken: "refresh", expiresAt: Date.now() / 1000 + login.expiresIn } } : null),
    getAccessToken: async (_request: NextRequest, response: NextResponse) => {
      login.renewed++;
      login.renew(response);
    },
  },
}));

let logins = 0;
function loginWith(...roles: string[]) {
  const payload = { "https://time-4-action.com/roles": roles, jti: ++logins };
  login.idToken = `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`;
}
const open = async (path: string) => {
  const res = await proxy(new NextRequest(`http://localhost${path}`));
  return { status: res.status, to: res.headers.get("location")?.replace("http://localhost", ""), next: res.headers.get("x-middleware-next") === "1", cookie: res.headers.get("set-cookie") };
};
const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });

const paths = (id: string) =>
  readdirSync("app", { recursive: true, encoding: "utf8" })
    .filter((f) => /(^|\/)(page\.tsx|route\.ts)$/.test(f))
    .map((f) => "/" + f.split("/").slice(0, -1).join("/").replace(/\[\w+\]/g, id))
    .filter((p) => p !== "/healthz" && p !== "/unauthorized");

beforeEach(() => {
  vi.stubEnv("AUTH0_DOMAIN", "tenant.eu.auth0.com");
  vi.stubEnv("AUTH0_CLIENT_ID", "t4a-chat");
  vi.stubEnv("AUTH0_CLIENT_SECRET", "client-secret");
  Object.assign(login, { expiresIn: 600, renewed: 0, renew: () => {} });
});
afterEach(() => vi.unstubAllEnvs());

describe("the ai role", () => {
  it("is asked for on every page and route", async () => {
    expect(paths("1").length).toBeGreaterThan(20);
    for (const id of ["a".repeat(24), "a.png", "a.svg", "a.ico", "healthz"]) {
      for (const path of paths(id)) {
        expect(matches(path), path).toBe(true);
        loginWith("export");
        expect(await open(path), path).toMatchObject({ status: 307, to: "/unauthorized" });
        loginWith("ai");
        expect(await open(path), path).toMatchObject({ status: 200, next: true });
      }
    }
  });

  it("is asked for whatever a path ends in", async () => {
    for (const path of ["/chat/x.png", "/chat/x.svg", "/chat/favicon.ico", "/chat/logo.png", "/api/conversations/x.png", "/api/files/x.ico", "/api/x.svg", "/x.png", "/logo.png/x", "/healthz/x", "/healthzx", "/_next/image/x", "/_next/staticx"]) {
      expect(matches(path), path).toBe(true);
      loginWith("export");
      expect(await open(path), path).toMatchObject({ status: 307, to: "/unauthorized" });
    }
  });

  it("is not needed for the files in public/, Next's own files and the health check", () => {
    const files = readdirSync("public", { recursive: true, encoding: "utf8" }).map((f) => `/${f}`);
    expect(files).toContain("/logo.png");
    for (const path of ["/healthz", "/_next/static/chunks/a.js", "/_next/image?url=%2Flogo.png&w=64&q=75", ...files]) expect(matches(path), path).toBe(false);
  });
});

describe("the token for the MCP server", () => {
  it("is renewed in its last minute, not before", async () => {
    loginWith("ai");
    login.renew = (response) => void response.cookies.set("__session", "new");
    expect(await open("/chat/new")).toMatchObject({ next: true, cookie: null });
    expect(login.renewed).toBe(0);
    login.expiresIn = 50;
    expect(await open("/chat/new")).toMatchObject({ next: true, cookie: "__session=new; Path=/" });
    expect(login.renewed).toBe(1);
  });

  it("leads to the login when it can't be renewed any more", async () => {
    loginWith("ai");
    login.expiresIn = -5;
    login.renew = () => {
      throw Object.assign(new Error("expired"), { cause: { code: "invalid_grant" } });
    };
    expect(await open("/chat/new?x=1")).toMatchObject({ status: 307, to: "/auth/login?returnTo=%2Fchat%2Fnew%3Fx%3D1" });
    expect(await open("/api/chat")).toMatchObject({ status: 401 });
  });

  it("is not needed to go on while the login doesn't answer", async () => {
    loginWith("ai");
    login.expiresIn = -5;
    login.renew = () => {
      throw new Error("no answer");
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await open("/chat/new")).toMatchObject({ next: true });
    expect(await open("/api/usage")).toMatchObject({ next: true });
    expect(login.renewed).toBe(1); // tried again after 10 seconds, not for every request
    expect(log).toHaveBeenCalledWith("[proxy] could not renew the token:", "no answer");
    log.mockRestore();
  });
});

describe("the login check", () => {
  let asked: { url: string; body: unknown }[];
  const answer = (make: () => Response) => {
    asked = [];
    fakes.fetch = (url, init) => {
      asked.push({ url, body: JSON.parse(String(init?.body)) });
      return make();
    };
  };

  it.each(["tenant.eu.auth0.com", "tenant.eu.auth0.com/", "https://Tenant.EU.Auth0.com/", ""])("asks nobody while Auth0 is the login (%j)", async (domain) => {
    vi.stubEnv("AUTH0_DOMAIN", domain);
    answer(() => Response.json({ active: false }));
    loginWith("ai");
    expect(await open("/settings")).toMatchObject({ next: true });
    expect(asked).toEqual([]);
  });

  it.each(["login.example.com", "https://Login.example.com/"])("asks once for a login that counts (%s)", async (domain) => {
    vi.stubEnv("AUTH0_DOMAIN", domain);
    answer(() => Response.json({ active: true }));
    loginWith("ai");
    expect(await open("/settings")).toMatchObject({ next: true });
    expect(await open("/api/usage")).toMatchObject({ next: true });
    expect(asked).toEqual([
      { url: "https://login.example.com/api/auth/session-check", body: { client_id: "t4a-chat", client_secret: "client-secret", id_token: login.idToken } },
    ]);
  });

  it("sends someone whose login ended to the login, and answers scripts with 401", async () => {
    vi.stubEnv("AUTH0_DOMAIN", "login.example.com");
    answer(() => Response.json({ active: false }));
    loginWith("ai");
    expect(await open("/chat/new?x=1")).toMatchObject({ status: 303, to: "/auth/login?returnTo=%2Fchat%2Fnew%3Fx%3D1" });
    expect(await open("/api/usage")).toMatchObject({ status: 401 });
    expect(await open("/auth/login")).toMatchObject({ next: true });
  });

  it.each([
    ["is lost", () => { throw new Error("no answer"); }],
    ["is a 502", () => new Response("", { status: 502 })],
  ])("asks a second time when the first answer %s", async (_what, first) => {
    vi.stubEnv("AUTH0_DOMAIN", "login.example.com");
    answer(() => (asked.length === 1 ? first() : Response.json({ active: true })));
    loginWith("ai");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await open("/settings")).toMatchObject({ status: 200, next: true });
    expect(asked).toHaveLength(2);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  // Last: after a failed question the check waits 10 seconds before it asks again.
  it("answers 503 when the login service does not", async () => {
    vi.stubEnv("AUTH0_DOMAIN", "login.example.com");
    answer(() => new Response("", { status: 502 }));
    loginWith("ai");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await open("/settings")).toMatchObject({ status: 503 });
    expect(await open("/api/usage")).toMatchObject({ status: 503 });
    expect(asked).toHaveLength(2); // both for the first page, none for the second
    expect(log).toHaveBeenCalledWith("[login-check]", "the login service answered 502");
    log.mockRestore();
  });
});

describe("the login library", () => {
  it.each(["tenant.eu.auth0.com", "tenant.eu.auth0.com/", "https://Tenant.eu.auth0.com/", " login.example.com/ "])("starts with %s as the domain", async (domain) => {
    vi.stubEnv("AUTH0_DOMAIN", domain);
    vi.stubEnv("AUTH0_SECRET", "0".repeat(64));
    vi.stubEnv("APP_BASE_URL", "http://localhost");
    vi.resetModules();
    const { auth0 } = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
    expect(await auth0.getSession(new NextRequest("http://localhost/"))).toBeNull();
  });
});
