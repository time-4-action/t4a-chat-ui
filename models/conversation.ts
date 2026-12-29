import { cleanJson, cleanText, getSql, newId, text } from "@/lib/db";

export interface MessageFile {
  mediaType: string;
  filename: string;
  url: string; // data URL for images; empty for PDFs (too large)
}

export interface Message {
  _id: string;
  role: "user" | "assistant";
  content: string;
  files: MessageFile[];
  // Full UIMessage parts JSON — enables proper history reconstruction (email cards, tool results)
  parts: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  createdAt: string;
}

export interface Conversation {
  _id: string;
  __v: number;
  userId: string;
  title: string | null;
  messages: Message[];
  model: string | null;
  totalCostUsd: number;
  createdAt: Date;
  updatedAt: Date;
}

export const DEFAULT_CONVERSATION_MODEL = "claude-sonnet-4-6";

// The JSON clients have always received; __v is a leftover of the MongoDB version.
const columns = () => getSql()`
  id AS "_id", 0 AS "__v", user_id AS "userId", title, messages, model, total_cost_usd AS "totalCostUsd",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function createConversation(userId: string): Promise<Conversation> {
  const sql = getSql();
  const now = new Date();
  const [row] = await sql<Conversation[]>`
    INSERT INTO conversations (id, user_id, title, messages, model, total_cost_usd, created_at, updated_at)
    VALUES (${newId()}, ${userId}, 'New Chat', '[]', ${DEFAULT_CONVERSATION_MODEL}, 0, ${now}, ${now})
    RETURNING ${columns()}`;
  return row;
}

export async function listConversations(userId: string) {
  return getSql()<Pick<Conversation, "_id" | "title" | "createdAt" | "updatedAt">[]>`
    SELECT id AS "_id", title, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM conversations WHERE user_id = ${userId}
    ORDER BY updated_at DESC LIMIT 50`;
}

export async function getConversation(id: string, userId: string): Promise<Conversation | null> {
  const [row] = await getSql()<Conversation[]>`
    SELECT ${columns()} FROM conversations WHERE id = ${id} AND user_id = ${userId}`;
  return row ?? null;
}

/** Any user's conversation. Only for callers that checked hasAdminAll(). */
export async function getConversationAsAdmin(id: string): Promise<Conversation | null> {
  const [row] = await getSql()<Conversation[]>`SELECT ${columns()} FROM conversations WHERE id = ${id}`;
  return row ?? null;
}

export async function ownsConversation(id: unknown, userId: string): Promise<boolean> {
  if (typeof id !== "string") return false;
  const rows = await getSql()`SELECT 1 FROM conversations WHERE id = ${id} AND user_id = ${userId}`;
  return rows.length > 0;
}

/** Without a title only updatedAt moves. */
export async function renameConversation(id: string, userId: string, title: unknown): Promise<Conversation | null> {
  const sql = getSql();
  const [row] = await sql<Conversation[]>`
    UPDATE conversations
    SET updated_at = ${new Date()} ${title === undefined ? sql`` : sql`, title = ${text(title)}`}
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING ${columns()}`;
  return row ?? null;
}

export async function deleteConversation(id: string, userId: string): Promise<void> {
  await getSql()`DELETE FROM conversations WHERE id = ${id} AND user_id = ${userId}`;
}

export interface Turn {
  /** Id of the question's message (newId()). A turn already stored under it is not stored again. */
  id: string;
  model: string;
  costUsd: number;
  /** Set on the first turn only. */
  title?: string;
  user: { content: string; files: MessageFile[]; parts: unknown };
  assistant: { content: string; parts: unknown };
}

/** Appends a question and its reply, once. One statement, so turns that finish together are all kept. */
export async function appendTurn(id: string, userId: string, turn: Turn): Promise<void> {
  const sql = getSql();
  const now = new Date();
  const messages = [
    { _id: turn.id, role: "user", ...turn.user, createdAt: now },
    { _id: newId(), role: "assistant", files: [], ...turn.assistant, createdAt: now },
  ];
  await sql`
    UPDATE conversations
    SET messages = coalesce(messages, '[]') || ${sql.json(cleanJson(messages))}::jsonb,
        total_cost_usd = coalesce(total_cost_usd, 0) + ${turn.costUsd},
        model = ${turn.model},
        updated_at = ${now}
        ${turn.title === undefined ? sql`` : sql`, title = ${cleanText(turn.title)}`}
    WHERE id = ${id} AND user_id = ${userId}
      AND NOT coalesce(messages, '[]') @> ${sql.json([{ _id: turn.id }])}::jsonb`;
}
