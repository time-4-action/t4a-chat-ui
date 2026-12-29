// Liveness probe for the deploy job and the public verify step. Outside the
// auth proxy (see the matcher in proxy.ts) and it doesn't ask the
// database. A deploy still needs one: the server applies its migrations before
// it answers at all (instrumentation.ts). It reports no version: the deploy
// checks APP_VERSION inside the container instead.
export const dynamic = "force-dynamic";

export function GET() {
  return new Response("ok", {
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
  });
}
