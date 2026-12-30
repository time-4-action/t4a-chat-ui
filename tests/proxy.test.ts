import { readdirSync } from "node:fs";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "@/proxy";
import { fakes } from "./helpers/fakes";

// The proxy is the only place that asks for the "ai" role and whether the login still counts.

const login = vi.hoisted(() => ({ idToken: undefined as string | undefined }));
vi.mock("@/lib/auth", () => ({
  auth0: {
    middleware: async () => NextResponse.next(),
    getSession: async () => (login.idToken ? { user: { sub: "auth0|ana" }, tokenSet: { idToken: login.idToken } } : null),
  },
}));

let logins = 0;
function loginWith(...roles: string[]) {
  const payload = { "https://time-4-action.com/roles": roles, jti: ++logins };
  login.idToken = `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`;
}
const open = async (path: string) => {
  const res = await proxy(new NextRequest(`http://localhost${path}`));
  return { status: res.status, to: res.headers.get("location")?.replace("http://localhost", ""), next: res.headers.get("x-middleware-next") === "1" };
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

  it("is not needed for the files in public/ and the health check", () => {
    for (const path of ["/healthz", ...readdirSync("public").filter((f) => !f.endsWith(".json")).map((f) => `/${f}`)]) expect(matches(path), path).toBe(false);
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

  it("asks nobody while Auth0 is the login", async () => {
    answer(() => Response.json({ active: false }));
    loginWith("ai");
    expect(await open("/settings")).toMatchObject({ next: true });
    expect(asked).toEqual([]);
  });

  it("asks once for a login that counts", async () => {
    vi.stubEnv("AUTH0_DOMAIN", "login.example.com");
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

  // Last: after a failed question the check waits 10 seconds before it asks again.
  it("answers 503 when the login service does not", async () => {
    vi.stubEnv("AUTH0_DOMAIN", "login.example.com");
    answer(() => new Response("", { status: 502 }));
    loginWith("ai");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await open("/settings")).toMatchObject({ status: 503 });
    expect(await open("/api/usage")).toMatchObject({ status: 503 });
    expect(asked).toHaveLength(1);
    expect(log).toHaveBeenCalledWith("[login-check]", "the login service answered 502");
    log.mockRestore();
  });
});
