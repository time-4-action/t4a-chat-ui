import { getSql } from "@/lib/db";

// One row per user: t4a-admin sets the cap, the chat route enforces it.
export interface UserLimit {
  limitUsd: number | null;
  period: string; // monthly | weekly | daily | total
  currentSpendUsd: number; // accumulator for the current window
  periodStart: Date | null; // when the current window started
}

const columns = () => getSql()`
  limit_usd AS "limitUsd", period, coalesce(current_spend_usd, 0) AS "currentSpendUsd", period_start AS "periodStart"`;

export async function getLimit(userId: string): Promise<UserLimit | null> {
  const [row] = await getSql()<UserLimit[]>`SELECT ${columns()} FROM user_limits WHERE user_id = ${userId}`;
  return row ?? null;
}

function getPeriodStart(period: string, now: Date): Date {
  const d = new Date(now);
  if (period === "daily") {
    d.setHours(0, 0, 0, 0);
    return d;
  }
  if (period === "weekly") {
    const day = d.getDay(); // 0=Sun
    d.setDate(d.getDate() - day);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  if (period === "monthly") {
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  // total — period never resets; use epoch as fixed start
  return new Date(0);
}

function getNextReset(period: string, periodStart: Date): Date | null {
  if (period === "total") return null;
  const d = new Date(periodStart);
  if (period === "daily")   { d.setDate(d.getDate() + 1); return d; }
  if (period === "weekly")  { d.setDate(d.getDate() + 7); return d; }
  if (period === "monthly") { d.setMonth(d.getMonth() + 1); return d; }
  return null;
}

/** The user's limit when it is used up, with the time it resets; null when they may send. */
export async function checkLimit(userId: string, now = new Date()) {
  let limit = await getLimit(userId);
  if (!limit) return null;

  const start = getPeriodStart(limit.period, now);
  if (limit.periodStart && limit.periodStart < start) {
    // Only the first request of a new window clears the spend: the condition is
    // checked again on the row itself, so a slower request can't wipe what a
    // reply has added since.
    const [reset] = await getSql()<UserLimit[]>`
      UPDATE user_limits SET current_spend_usd = 0, period_start = ${start}, updated_at = ${now}
      WHERE user_id = ${userId} AND period = ${limit.period} AND period_start < ${start}
      RETURNING ${columns()}`;
    limit = reset ?? (await getLimit(userId));
    if (!limit) return null;
  }
  if (limit.limitUsd === null || limit.currentSpendUsd < limit.limitUsd) return null;
  return { ...limit, resetAt: limit.periodStart && getNextReset(limit.period, limit.periodStart) };
}
