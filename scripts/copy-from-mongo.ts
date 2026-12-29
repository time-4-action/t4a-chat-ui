// One-off copy of this app's data from MongoDB to Postgres, run by hand at
// go-live (docs/deployment.md):
//
//   npm run build:copy            one file without dependencies: dist/copy-from-mongo.cjs
//   MONGODB_URI=... DATABASE_URL=... node dist/copy-from-mongo.cjs [--dry-run] [--replace]
//
// It only reads MongoDB and only writes Postgres; it calls nothing else. All
// writes are one transaction. Running it again is safe: rows already there are
// left alone and compared, a row that differs is reported.
//   --dry-run   do everything, then roll back
//   --replace   empty the tables first. Only while the app still runs on
//               MongoDB: it deletes whatever the app wrote to Postgres.
//
// It ends with the counts and exits 1 when a document did not arrive exactly
// once. The report names collections, ids and fields, never contents.
import { createHash } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import type postgres from "postgres";
import { applyMigrations, cleanJson, cleanText, connect, type Tx } from "@/lib/db";
import { communicationStyle, personalInfo } from "@/models/user-preference";

type Doc = Record<string, unknown>;
type Row = Record<string, postgres.ParameterOrJSON<never> | null>;

const notes = new Map<string, string[]>();
function note(where: string, id: string, what: string) {
  const key = `${where}: ${what}`;
  notes.set(key, [...(notes.get(key) ?? []), id]);
}

/** Reads the fields of one document, noting everything that is missing or not of the expected type. */
class Reader {
  private seen = new Set(["_id", "__v"]);
  readonly id: string;

  constructor(private collection: string, private doc: Doc) {
    this.id = doc._id instanceof ObjectId ? doc._id.toHexString() : cleanText(String(doc._id));
    if (!/^[0-9a-f]{24}$/.test(this.id)) this.note("_id is not an ObjectId, kept as text");
  }

  note(what: string) {
    note(this.collection, this.id, what);
  }

  get(field: string): unknown {
    this.seen.add(field);
    return this.doc[field];
  }

  private missing<T>(field: string, fallback: T): T {
    this.note(`${field} is missing, stored as ${fallback === "" ? "empty text" : JSON.stringify(fallback)}`);
    return fallback;
  }

  text(field: string, fallback: string | null): string | null {
    const v = this.get(field);
    if (v === undefined) return this.missing(field, fallback);
    if (v === null) return null;
    if (typeof v !== "string") this.note(`${field} is not text, converted`);
    const s = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (cleanText(s) !== s) this.note(`${field} had a NUL character, removed`);
    return cleanText(s);
  }

  /** A field the row can't exist without. */
  required(field: string): string {
    const v = this.get(field);
    if (typeof v !== "string" || v === "") throw new Error(`${field} is missing or not text`);
    return this.text(field, null)!;
  }

  number(field: string, fallback: number | null): number | null {
    const v = this.get(field);
    if (v === undefined || v === null) return this.missing(field, fallback);
    const n = Number(v); // Long and Decimal128 convert through toString()
    if (typeof v !== "number") this.note(`${field} is not a plain number, converted`);
    if (Number.isFinite(n)) return n;
    throw new Error(`${field} is not a number`);
  }

  integer(field: string): number {
    const n = this.number(field, 0)!;
    if (!Number.isInteger(n)) this.note(`${field} is not a whole number, rounded`);
    return Math.round(n);
  }

  boolean(field: string, fallback: boolean): boolean {
    const v = this.get(field);
    if (v === undefined || v === null) return this.missing(field, fallback);
    if (typeof v !== "boolean") this.note(`${field} is not true or false, converted`);
    return Boolean(v);
  }

  date(field: string, fallback?: Date): Date {
    const v = this.get(field);
    const d = v instanceof Date ? v : new Date(typeof v === "string" || typeof v === "number" ? v : NaN);
    if (!Number.isNaN(d.getTime())) {
      if (!(v instanceof Date)) this.note(`${field} is not a date, converted`);
      return d;
    }
    this.note(`${field} is missing or not a date, taken from ${fallback ? "createdAt" : "the _id"}`);
    if (fallback) return fallback;
    if (!ObjectId.isValid(this.id)) throw new Error(`${field} is missing`);
    return new ObjectId(this.id).getTimestamp();
  }

  json(field: string, fallback: unknown): postgres.JSONValue {
    const v = this.get(field);
    if (v === undefined || v === null) return this.missing(field, fallback) as postgres.JSONValue;
    const clean = cleanJson(v);
    if (JSON.stringify(clean) !== JSON.stringify(v)) this.note(`${field} had a NUL character, removed`);
    return clean;
  }

  /** Fields the app never had: reported, because no column takes them. */
  noteUnknown() {
    for (const f of Object.keys(this.doc)) if (!this.seen.has(f)) this.note(`unknown field ${f}, NOT copied`);
  }
}

function group(r: Reader, field: string, pick: (v: unknown) => Record<string, string | null>) {
  const v = (r.get(field) ?? {}) as Doc;
  const picked = pick(v);
  for (const k of Object.keys(v)) if (!(k in picked)) r.note(`unknown field ${field}.${k}, NOT copied`);
  if (Object.keys(picked).some((k) => typeof v[k] === "string" && v[k] !== picked[k])) {
    r.note(`${field} had a NUL character, removed`);
  }
  return picked;
}

function messages(r: Reader): postgres.JSONValue {
  const list = r.json("messages", []);
  if (!Array.isArray(list)) throw new Error("messages is not a list");
  return list.map((m, i) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error(`message ${i} is not an object`);
    const message = m as Record<string, postgres.JSONValue>;
    if (typeof message.content !== "string") r.note("a message without text content, kept as it is");
    if (message.role !== "user" && message.role !== "assistant") r.note("a message with an odd role, kept as it is");
    if (message._id) return message;
    r.note("a message without _id, given one");
    // The same on every run, so a second run finds the row unchanged.
    return { ...message, _id: createHash("sha256").update(`${r.id}/${i}`).digest("hex").slice(0, 24) };
  });
}

const PERIODS = ["monthly", "weekly", "daily", "total"];

const COPIES: { collection: string; table: string; row: (r: Reader, json: (v: postgres.JSONValue) => postgres.Parameter) => Row }[] = [
  {
    collection: "conversations",
    table: "conversations",
    row: (r, json) => {
      const created = r.date("createdAt");
      const userId = r.text("userId", null);
      if (!userId) r.note("no owner, only an admin can open it");
      return {
        id: r.id,
        user_id: userId,
        title: r.text("title", "New Chat"),
        messages: json(messages(r)),
        model: r.text("model", "claude-sonnet-4-6"),
        total_cost_usd: r.number("totalCostUsd", 0),
        created_at: created,
        updated_at: r.date("updatedAt", created),
      };
    },
  },
  {
    collection: "userusages",
    table: "user_usage",
    row: (r) => ({
      user_id: r.required("userId"),
      model_id: r.required("modelId"),
      conversation_count: r.integer("conversationCount"),
      input_tokens: r.integer("inputTokens"),
      output_tokens: r.integer("outputTokens"),
      cache_read_tokens: r.integer("cacheReadTokens"),
      cache_creation_tokens: r.integer("cacheCreationTokens"),
      total_cost_usd: r.number("totalCostUsd", 0),
    }),
  },
  {
    collection: "userlimits",
    table: "user_limits",
    row: (r) => {
      const period = r.required("period");
      if (!PERIODS.includes(period)) r.note("period is not one the app knows, kept as it is");
      return {
        user_id: r.required("userId"),
        limit_usd: r.number("limitUsd", null),
        period,
        current_spend_usd: r.number("currentSpendUsd", 0),
        period_start: r.date("periodStart"),
        updated_at: r.date("updatedAt"),
      };
    },
  },
  {
    collection: "userpreferences",
    table: "user_preferences",
    row: (r, json) => ({
      id: r.id,
      user_id: r.required("userId"),
      personal_info: json(group(r, "personalInfo", personalInfo)),
      communication_style: json(group(r, "communicationStyle", communicationStyle)),
      email_templates: r.text("emailTemplates", ""),
      custom_instructions: r.text("customInstructions", ""),
      prompt_caching: r.boolean("promptCaching", true),
      updated_at: r.date("updatedAt"),
    }),
  },
  {
    collection: "usermemories",
    table: "user_memories",
    row: (r) => ({
      id: r.id,
      user_id: r.required("userId"),
      work_context: r.text("workContext", ""),
      personal_context: r.text("personalContext", ""),
      top_of_mind: r.text("topOfMind", ""),
      recent_activity: r.text("recentActivity", ""),
      updated_at: r.date("updatedAt"),
    }),
  },
  {
    collection: "usertones",
    table: "user_tones",
    row: (r, json) => {
      const created = r.date("createdAt");
      return {
        id: r.id,
        user_id: r.required("userId"),
        name: r.required("name"),
        description: r.text("description", ""),
        tags: json(r.json("tags", [])),
        examples: r.text("examples", ""),
        custom_prompt: r.text("customPrompt", ""),
        characteristics: r.text("characteristics", ""),
        generated_prompt: r.text("generatedPrompt", ""),
        is_active: r.boolean("isActive", false),
        created_at: created,
        updated_at: r.date("updatedAt", created),
      };
    },
  },
  {
    // Copied as stored: the token stays encrypted with GMAIL_TOKEN_ENCRYPTION_KEY.
    collection: "usergmails",
    table: "user_gmail",
    row: (r) => ({
      id: r.id,
      user_id: r.required("userId"),
      encrypted_refresh_token: r.required("encryptedRefreshToken"),
      iv: r.required("iv"),
      auth_tag: r.required("authTag"),
      google_email: r.text("googleEmail", ""),
      connected_at: r.date("connectedAt"),
      updated_at: r.date("updatedAt"),
    }),
  },
];

class DryRun extends Error {}

async function main(): Promise<boolean> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--dry-run" && a !== "--replace");
  if (unknown.length) throw new Error(`unknown argument ${unknown[0]}`);
  const dryRun = args.includes("--dry-run");
  const { MONGODB_URI, DATABASE_URL } = process.env;
  if (!MONGODB_URI || !DATABASE_URL) throw new Error("set MONGODB_URI (the old database) and DATABASE_URL (the new one)");

  const mongo = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
  const sql = connect(DATABASE_URL, 1);
  const problems: string[] = [];
  const counts: { collection: string; documents: number; table: string; rows: number; added: number }[] = [];

  const copy = async (tx: Tx) => {
    await applyMigrations(tx);
    if (args.includes("--replace")) await tx`TRUNCATE ${tx(COPIES.map((c) => c.table))}`;

    for (const { collection, table, row } of COPIES) {
      const source = mongo.db().collection(collection);
      let added = 0;
      for await (const doc of source.find().sort({ _id: 1 })) {
        const r = new Reader(collection, doc);
        try {
          const values = row(r, (v) => tx.json(v) as postgres.Parameter);
          r.noteUnknown();
          await tx.savepoint(async (sp) => {
            const inserted = await sp`INSERT INTO ${sp(table)} ${sp(values as Doc as never)} ON CONFLICT DO NOTHING`;
            added += inserted.count;
            const same = Object.entries(values).map(([k, v]) => sp`AND ${sp(k)} IS NOT DISTINCT FROM ${v as string}`);
            const found = await sp`SELECT 1 FROM ${sp(table)} WHERE true ${same}`;
            if (found.length !== 1) {
              throw new Error("Postgres holds a different row for it (a duplicate, or changed since an earlier copy)");
            }
          });
        } catch (err) {
          problems.push(`${collection} ${r.id}: NOT copied, ${(err as Error).message}`);
        }
      }
      const documents = await source.countDocuments();
      const [{ rows }] = await tx<{ rows: number }[]>`SELECT count(*)::int AS rows FROM ${tx(table)}`;
      counts.push({ collection, documents, table, rows, added });
      if (documents !== rows) problems.push(`${collection}: ${documents} documents but ${rows} rows in ${table}`);
    }
    if (dryRun) throw new DryRun();
  };

  try {
    await mongo.connect();
    await sql.begin(copy).catch((err) => {
      if (!(err instanceof DryRun)) throw err;
    });
  } finally {
    await Promise.all([mongo.close(), sql.end()]);
  }

  if (notes.size) console.log("\nMissing or odd fields:");
  for (const [what, ids] of notes) {
    console.log(`  ${what} (${ids.length}: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""})`);
  }
  console.log("\nCounts:");
  for (const c of counts) {
    const mark = c.documents === c.rows ? "ok" : "MISMATCH";
    console.log(`  ${c.collection} ${c.documents} -> ${c.table} ${c.rows} (${c.added} added) ${mark}`);
  }
  if (problems.length) console.log(`\nProblems:\n  ${problems.join("\n  ")}`);
  const result = problems.length ? `FAILED: ${problems.length} problem(s) above` : "OK: every document is in Postgres";
  console.log(`\n${result}${dryRun ? " (dry run, nothing was written)" : ""}`);
  return problems.length === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    // Driver errors can quote the connection string; the message alone never does.
    console.error(`copy failed, nothing was written: ${(err as Error).message}`);
    process.exit(1);
  },
);
