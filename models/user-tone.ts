import { cleanJson, getSql, newId, text } from "@/lib/db";

export interface ToneInput {
  name: string;
  description: string;
  tags: unknown;
  examples: string;
  customPrompt: string;
  characteristics: unknown;
  generatedPrompt: string;
}

export interface UserTone {
  _id: string;
  __v: number;
  userId: string;
  name: string;
  description: string | null;
  tags: string[];
  examples: string | null;
  customPrompt: string | null;
  characteristics: string | null;
  generatedPrompt: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const columns = () => getSql()`
  id AS "_id", 0 AS "__v", user_id AS "userId", name, description, tags, examples, custom_prompt AS "customPrompt",
  characteristics, generated_prompt AS "generatedPrompt", is_active AS "isActive",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

function toRow(tone: ToneInput) {
  const tags = Array.isArray(tone.tags) ? tone.tags : [tone.tags];
  return {
    name: text(tone.name),
    description: text(tone.description),
    tags: getSql().json(cleanJson(tags.map(text))),
    examples: text(tone.examples),
    custom_prompt: text(tone.customPrompt),
    characteristics: text(tone.characteristics),
    generated_prompt: text(tone.generatedPrompt),
  };
}

export async function listTones(userId: string): Promise<UserTone[]> {
  return getSql()<UserTone[]>`
    SELECT ${columns()} FROM user_tones WHERE user_id = ${userId} ORDER BY created_at DESC`;
}

export async function getTone(id: string, userId: string): Promise<UserTone | null> {
  const [row] = await getSql()<UserTone[]>`
    SELECT ${columns()} FROM user_tones WHERE id = ${id} AND user_id = ${userId}`;
  return row ?? null;
}

export async function getActiveTone(userId: string): Promise<UserTone | null> {
  const [row] = await getSql()<UserTone[]>`
    SELECT ${columns()} FROM user_tones WHERE user_id = ${userId} AND is_active ORDER BY created_at, id LIMIT 1`;
  return row ?? null;
}

export async function createTone(userId: string, tone: ToneInput): Promise<UserTone> {
  const sql = getSql();
  const now = new Date();
  const row = { id: newId(), user_id: userId, ...toRow(tone), is_active: false, created_at: now, updated_at: now };
  const [created] = await sql<UserTone[]>`INSERT INTO user_tones ${sql(row)} RETURNING ${columns()}`;
  return created;
}

export async function updateTone(id: string, userId: string, tone: ToneInput): Promise<UserTone | null> {
  const sql = getSql();
  const [row] = await sql<UserTone[]>`
    UPDATE user_tones SET ${sql({ ...toRow(tone), updated_at: new Date() })}
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING ${columns()}`;
  return row ?? null;
}

/** Switches a tone on or off. Switching one on switches the user's others off, in the same statement. */
export async function setToneActive(id: string, userId: string, active: boolean): Promise<UserTone | null> {
  const sql = getSql();
  const rows = await sql<UserTone[]>`
    UPDATE user_tones
    SET is_active = (id = ${id} AND ${active}),
        updated_at = CASE WHEN id = ${id} THEN ${new Date()} ELSE updated_at END
    WHERE user_id = ${userId} ${active ? sql`` : sql`AND id = ${id}`}
    RETURNING ${columns()}`;
  return rows.find((t) => t._id === id) ?? null;
}

export async function deleteTone(id: string, userId: string): Promise<void> {
  await getSql()`DELETE FROM user_tones WHERE id = ${id} AND user_id = ${userId}`;
}
