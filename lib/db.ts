import { randomBytes } from "node:crypto";
import net from "node:net";
import postgres from "postgres";

// One pool per process, cached on globalThis so dev HMR reuses it. The database
// role allows 30 connections; 10 is plenty for this app.
const globalForDb = globalThis as unknown as { _sql?: Sql };

export type Sql = ReturnType<typeof connect>;
export type Tx = postgres.TransactionSql<{ bigint: number }>;

// A request must fail in seconds, not hang, when the database doesn't answer: a
// new connection gets 5 s and a statement 10 s. A frozen server can't end the
// statement itself, so a connection that stays silent 5 s longer is dropped.
// Unused connections are closed before that (idle_timeout).
export function connect(url: string, max = 10, statementSeconds = 10) {
  return postgres(url, {
    max,
    idle_timeout: statementSeconds,
    connect_timeout: 5,
    // After an outage, try again at once instead of backing off for up to 20 s.
    backoff: () => 0.5,
    connection: { TimeZone: "UTC", statement_timeout: statementSeconds * 1000 },
    // Not in the types of postgres.js, but in its README.
    ...{ socket: (o: { host: string[]; port: number[] }) => openSocket(o.host[0], o.port[0], statementSeconds + 5) },
    onnotice: () => {},
    // Token counters are bigint; they come back as numbers, not strings.
    types: {
      bigint: { to: 20, from: [20], parse: (s: string) => Number(s), serialize: (n: number) => String(n) },
    },
  });
}

function openSocket(host: string, port: number, silentSeconds: number): net.Socket {
  const socket = net.connect({ host, port });
  socket.setTimeout(silentSeconds * 1000, () => {
    socket.destroy(Object.assign(new Error(`the database did not answer for ${silentSeconds} s`), { code: "ETIMEDOUT" }));
  });
  return Object.assign(socket, { host, port }); // postgres.js names them in its errors
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL not set");
  return url;
}

export function getSql(): Sql {
  return (globalForDb._sql ??= connect(databaseUrl()));
}

// Schema migrations, applied in order at boot (instrumentation.ts). Append new
// ones; never edit one that has shipped.
const MIGRATIONS: string[] = [
  /* 1: initial schema, moved from MongoDB */ `
  -- t4a-admin reads these three tables and writes user_limits (its
  -- CHAT_DATABASE_URL). Changing them means changing t4a-admin too.
  CREATE TABLE conversations (
    id             text PRIMARY KEY,
    user_id        text,
    title          text,
    messages       jsonb,
    model          text,
    total_cost_usd double precision,
    created_at     timestamptz,
    updated_at     timestamptz
  );
  CREATE INDEX conversations_user_updated_idx ON conversations (user_id, updated_at DESC);

  CREATE TABLE user_usage (
    user_id               text,
    model_id              text,
    conversation_count    int,
    input_tokens          bigint,
    output_tokens         bigint,
    cache_read_tokens     bigint,
    cache_creation_tokens bigint,
    total_cost_usd        double precision,
    PRIMARY KEY (user_id, model_id)
  );

  CREATE TABLE user_limits (
    user_id           text PRIMARY KEY,
    limit_usd         double precision,
    period            text,
    current_spend_usd double precision,
    period_start      timestamptz,
    updated_at        timestamptz
  );

  -- Model steps already added to user_usage and user_limits, so that a repeated
  -- write is not counted twice.
  CREATE TABLE counted_steps (
    id         text PRIMARY KEY,
    counted_at timestamptz NOT NULL DEFAULT now()
  );

  -- 'copied': the last copy from MongoDB, with a hash of every table it wrote.
  -- 'in_use': the app has started on this database, so the copy must not touch
  -- it any more. 'seen': the app was running then.
  CREATE TABLE data_move (
    event  text PRIMARY KEY,
    at     timestamptz NOT NULL,
    hashes jsonb
  );

  CREATE TABLE user_preferences (
    id                  text PRIMARY KEY,
    user_id             text NOT NULL UNIQUE,
    personal_info       jsonb NOT NULL,
    communication_style jsonb NOT NULL,
    email_templates     text,
    custom_instructions text,
    prompt_caching      boolean,
    updated_at          timestamptz
  );

  CREATE TABLE user_memories (
    id               text PRIMARY KEY,
    user_id          text NOT NULL UNIQUE,
    work_context     text,
    personal_context text,
    top_of_mind      text,
    recent_activity  text,
    updated_at       timestamptz
  );

  CREATE TABLE user_tones (
    id               text PRIMARY KEY,
    user_id          text NOT NULL,
    name             text NOT NULL,
    description      text,
    tags             jsonb NOT NULL,
    examples         text,
    custom_prompt    text,
    characteristics  text,
    generated_prompt text,
    is_active        boolean NOT NULL,
    created_at       timestamptz,
    updated_at       timestamptz
  );
  CREATE INDEX user_tones_user_created_idx ON user_tones (user_id, created_at DESC);

  -- The refresh token is AES-256-GCM encrypted by lib/gmail-crypto.ts (hex).
  CREATE TABLE user_gmail (
    id                      text PRIMARY KEY,
    user_id                 text NOT NULL UNIQUE,
    encrypted_refresh_token text NOT NULL,
    iv                      text NOT NULL,
    auth_tag                text NOT NULL,
    google_email            text,
    connected_at            timestamptz,
    updated_at              timestamptz
  );
  `,
];

/** Applies pending migrations inside a transaction. An advisory lock serialises several processes. */
export async function applyMigrations(tx: Tx): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('t4a-chat-migrate'))`;
  await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
    version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  const [{ v }] = await tx<{ v: number }[]>`
    SELECT coalesce(max(version), 0)::int AS v FROM schema_migrations`;
  for (let i = v; i < MIGRATIONS.length; i++) {
    await tx.unsafe(MIGRATIONS[i]);
    await tx`INSERT INTO schema_migrations (version) VALUES (${i + 1})`;
    console.log(`[db] applied migration ${i + 1}`);
  }
}

/** Called when the app starts. A migration may take longer than a request. */
export async function migrate(): Promise<void> {
  const sql = connect(databaseUrl(), 1, 600);
  try {
    await sql.begin(async (tx) => {
      await applyMigrations(tx);
      await tx`INSERT INTO data_move (event, at) VALUES ('in_use', now()) ON CONFLICT DO NOTHING`;
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
  await noteRunning();
  await forgetOldSteps();
}

/** A sign of life for the copy script, which must not overwrite the data of a running app. */
export async function noteRunning(): Promise<void> {
  await getSql()`
    INSERT INTO data_move (event, at) VALUES ('seen', now()) ON CONFLICT (event) DO UPDATE SET at = excluded.at`;
}

/** A write is repeated for seconds; a day is plenty. */
export async function forgetOldSteps(): Promise<void> {
  await getSql()`DELETE FROM counted_steps WHERE counted_at < now() - interval '1 day'`;
}

/** Called once, after migrate(). */
export function startUpkeep(): void {
  const every = (minutes: number, work: () => Promise<void>) =>
    setInterval(() => work().catch((err) => console.error("[db] upkeep failed:", errorLine(err))), minutes * 60_000).unref();
  every(1, noteRunning);
  every(60, forgetOldSteps);
}

/** An error in one line for the log: its code and message, never its other fields. */
export function errorLine(err: unknown): string {
  const { code, message } = (err ?? {}) as { code?: string; message?: string };
  return [code, message].filter(Boolean).join(" ") || "unknown error";
}

const AWAY = new Set([
  // postgres.js
  "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
  // Node
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
  // Postgres: shutting down, crashed, starting, too many connections, statement took too long
  "57P01", "57P02", "57P03", "53300", "57014",
]);

/**
 * Repeats a write for about 30 seconds while the database doesn't answer. The
 * connection can also break after the write was stored, so the write itself
 * must be safe to repeat.
 */
export async function retryWrite(write: () => Promise<void>, retryFor = 30_000): Promise<void> {
  const end = Date.now() + retryFor;
  for (;;) {
    try {
      return await write();
    } catch (err) {
      const code = String((err as { code?: string }).code);
      if (!(AWAY.has(code) || code.startsWith("08")) || Date.now() >= end) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/** A new id in the format of the ids that came from MongoDB: 24 hex characters, time first. */
export function newId(): string {
  const seconds = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
  return seconds + randomBytes(8).toString("hex");
}

/**
 * Text Postgres accepts. It refuses NUL in text and jsonb, and half of a
 * surrogate pair (an emoji cut in two) in jsonb. NUL is dropped; half a pair
 * becomes U+FFFD, as MongoDB stored it.
 */
export function cleanText(s: string): string {
  return s.replaceAll("\u0000", "").toWellFormed();
}

/** A string field from a request: null and undefined stay, scalars become text, anything else is refused. */
export function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new TypeError(`expected text, got ${Array.isArray(value) ? "array" : typeof value}`);
}

/** The JSON form of a value (dates as ISO strings), with every string and key made safe for jsonb. */
export function cleanJson(value: unknown): postgres.JSONValue {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return cleanText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k), walk(x)]));
    }
    return v;
  };
  return walk(JSON.parse(JSON.stringify(value ?? null))) as postgres.JSONValue;
}
