import { auth0 } from "@/lib/auth";
import { loginStop } from "@/lib/login-check";
import { NextRequest, NextResponse } from "next/server";

const ROLES_CLAIM = "https://time-4-action.com/roles";

// Seconds before its end at which the token for the MCP server is renewed.
const RENEW_BEFORE = 60;
// After a renewal without an answer the next one waits 10 seconds, so an outage doesn't slow every request down.
const RETRY_MS = 10_000;
let quietUntil = 0;

/**
 * Renews the token for the MCP server when it is about to end, and saves it in the session cookie of this response.
 * The new login service takes each refresh token only once. If the new one got lost on the way to the browser (the
 * request was stopped), it says no: then this is false and the person goes through the login again, instead of
 * chatting on without tools.
 */
async function renewToken(request: NextRequest, response: NextResponse, { refreshToken, expiresAt }: { refreshToken?: string; expiresAt: number }) {
  if (!refreshToken || expiresAt - Date.now() / 1000 > RENEW_BEFORE || Date.now() < quietUntil) return true;
  try {
    await auth0.getAccessToken(request, response, { refresh: true });
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code === "invalid_grant") return false;
    // The login doesn't answer: go on without a new token, the chat then has no tools.
    quietUntil = Date.now() + RETRY_MS;
    console.error("[proxy] could not renew the token:", cause?.message ?? (err as Error).message);
  }
  return true;
}

export async function proxy(request: NextRequest) {
  const authResponse = await auth0.middleware(request);

  const { pathname } = request.nextUrl;

  // Allow auth flow and unauthorized page to pass through
  if (pathname.startsWith("/auth") || pathname === "/unauthorized") {
    return authResponse;
  }

  const session = await auth0.getSession(request);

  // Not logged in — auth0 middleware will handle redirect to login
  if (!session) return authResponse;

  const stop = await loginStop(request, session.tokenSet?.idToken);
  if (stop) return stop;

  const idToken = (session as any).tokenSet?.idToken;
  const tokenPayload = idToken
    ? JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString())
    : {};
  const roles = (tokenPayload[ROLES_CLAIM] as string[] | undefined) ?? [];

  if (!roles.includes("ai")) {
    return NextResponse.redirect(new URL("/unauthorized", request.url));
  }

  if (!(await renewToken(request, authResponse, session.tokenSet))) {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Log in again." }, { status: 401 });
    const login = new URL("/auth/login", request.url);
    login.searchParams.set("returnTo", pathname + request.nextUrl.search);
    return NextResponse.redirect(login);
  }

  return authResponse;
}

export const config = {
  matcher: [
    // Everything except Next's static files, the health check and the files in public/, each by its exact path: an ending
    // like .png says nothing about a page or an /api path. A new file in public/ goes into this list, or it needs a login.
    "/((?!_next/static/|_next/image$|healthz$|robots\\.txt$|sitemap\\.xml$|favicon\\.ico$|manifest\\.json$|logo\\.png$|logo\\.svg$|file\\.svg$|globe\\.svg$|next\\.svg$|vercel\\.svg$|window\\.svg$).*)",
  ],
};
