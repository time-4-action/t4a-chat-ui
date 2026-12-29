import { cleanJson, getSql, newId, text } from "@/lib/db";

const PERSONAL_INFO = { name: "", jobTitle: "", company: "", roleDescription: "" };
const COMMUNICATION_STYLE = { tone: "", formality: "", signatureStyle: "" };

type Group<T> = { [K in keyof T]: string | null };

export interface UserPreference {
  _id: string;
  __v: number;
  userId: string;
  personalInfo: Group<typeof PERSONAL_INFO>;
  communicationStyle: Group<typeof COMMUNICATION_STYLE>;
  emailTemplates: string | null;
  customInstructions: string | null;
  promptCaching: boolean | null;
  updatedAt: Date;
}

const columns = () => getSql()`
  id AS "_id", 0 AS "__v", user_id AS "userId", personal_info AS "personalInfo",
  communication_style AS "communicationStyle", email_templates AS "emailTemplates",
  custom_instructions AS "customInstructions", prompt_caching AS "promptCaching", updated_at AS "updatedAt"`;

/** The known fields of a nested group; missing ones get their default, unknown ones are dropped. */
export function group<T extends Record<string, string>>(defaults: T, value: unknown): Group<T> {
  const given = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(defaults).map(([k, d]) => [k, given[k] === undefined ? d : text(given[k])]),
  ) as Group<T>;
}
export const personalInfo = (v: unknown) => group(PERSONAL_INFO, v);
export const communicationStyle = (v: unknown) => group(COMMUNICATION_STYLE, v);

export async function getPreferences(userId: string): Promise<UserPreference | null> {
  const [row] = await getSql()<UserPreference[]>`
    SELECT ${columns()} FROM user_preferences WHERE user_id = ${userId}`;
  return row ?? null;
}

/** Saves the fields present in the request body and leaves the others alone; a nested group is replaced whole. */
export async function savePreferences(userId: string, body: Record<string, unknown>): Promise<UserPreference> {
  const sql = getSql();
  const caching = body.promptCaching;
  if (caching !== undefined && caching !== null && typeof caching !== "boolean") {
    throw new TypeError("promptCaching must be true or false");
  }
  const given = {
    updated_at: new Date(),
    ...(body.personalInfo !== undefined && { personal_info: sql.json(cleanJson(personalInfo(body.personalInfo))) }),
    ...(body.communicationStyle !== undefined && {
      communication_style: sql.json(cleanJson(communicationStyle(body.communicationStyle))),
    }),
    ...(body.emailTemplates !== undefined && { email_templates: text(body.emailTemplates) }),
    ...(body.customInstructions !== undefined && { custom_instructions: text(body.customInstructions) }),
    ...(caching !== undefined && { prompt_caching: caching }),
  };
  const row = {
    id: newId(),
    user_id: userId,
    personal_info: sql.json(PERSONAL_INFO),
    communication_style: sql.json(COMMUNICATION_STYLE),
    email_templates: "",
    custom_instructions: "",
    prompt_caching: true,
    ...given,
  };
  const [saved] = await sql<UserPreference[]>`
    INSERT INTO user_preferences ${sql(row)}
    ON CONFLICT (user_id) DO UPDATE SET ${sql(given)}
    RETURNING ${columns()}`;
  return saved;
}
