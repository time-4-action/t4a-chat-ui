import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { getSql, migrate } from "@/lib/db";

export interface Limit {
  limitUsd: number;
  period: string;
  currentSpendUsd: number;
  periodStart: Date;
}

const SERVER = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55461/postgres";

/** An empty database of its own on the test server; DATABASE_URL points at it. */
export async function createDatabase() {
  const name = `chat_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(SERVER, { max: 1 });
  await admin`CREATE DATABASE ${admin(name)}`;
  const url = new URL(SERVER);
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.href;
  return {
    url: url.href,
    async drop() {
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
      await admin.end();
    },
  };
}

// Reads and writes the tables behind the app's back, for test setup and checks.
export async function openStore() {
  const database = await createDatabase();
  await migrate();
  const sql = getSql();
  return {
    async setLimit(userId: string, l: Limit) {
      const row = {
        user_id: userId,
        limit_usd: l.limitUsd,
        period: l.period,
        current_spend_usd: l.currentSpendUsd,
        period_start: l.periodStart,
        updated_at: new Date(),
      };
      await sql`INSERT INTO user_limits ${sql(row)} ON CONFLICT (user_id) DO UPDATE SET ${sql(row)}`;
    },
    async getLimit(userId: string): Promise<Limit | null> {
      const [row] = await sql<Limit[]>`
        SELECT limit_usd AS "limitUsd", period, current_spend_usd AS "currentSpendUsd", period_start AS "periodStart"
        FROM user_limits WHERE user_id = ${userId}`;
      return row ?? null;
    },
    async getGmail(userId: string): Promise<Record<string, unknown> | null> {
      const [row] = await sql`
        SELECT encrypted_refresh_token AS "encryptedRefreshToken", iv, auth_tag AS "authTag"
        FROM user_gmail WHERE user_id = ${userId}`;
      return row ?? null;
    },
    async close() {
      await sql.end();
      await database.drop();
    },
  };
}
