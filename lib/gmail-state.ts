import { createHmac, randomBytes, timingSafeEqual } from "crypto";

// The Gmail connect flow: the browser keeps a random value in a cookie, and
// Google gets that value combined with the user as `state`. The callback
// accepts only the pair, and the cookie is gone after one use.

export const STATE_COOKIE = "__Host-gmail-state";
export const STATE_COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
export const STATE_MAX_AGE = 10 * 60; // seconds

const stateFor = (secret: string, userId: string) => createHmac("sha256", secret).update(userId).digest("hex");

export function createState(userId: string) {
  const secret = randomBytes(32).toString("hex");
  return { secret, state: stateFor(secret, userId) };
}

export function isValidState(state: string | null, secret: string | undefined, userId: string): boolean {
  if (!state || !secret) return false;
  const given = Buffer.from(state);
  const expected = Buffer.from(stateFor(secret, userId));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
