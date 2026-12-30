import { getSql, newId, text } from "@/lib/db";

export const MEMORY_SECTIONS = ["workContext", "personalContext", "topOfMind", "recentActivity"] as const;
export type MemorySection = (typeof MEMORY_SECTIONS)[number];
export type MemorySummary = Record<MemorySection, string>;

const COLUMN: Record<MemorySection, string> = {
  workContext: "work_context",
  personalContext: "personal_context",
  topOfMind: "top_of_mind",
  recentActivity: "recent_activity",
};

export async function getMemory(userId: string): Promise<(MemorySummary & { updatedAt: Date }) | null> {
  const [row] = await getSql()<(MemorySummary & { updatedAt: Date })[]>`
    SELECT work_context AS "workContext", personal_context AS "personalContext", top_of_mind AS "topOfMind",
      recent_activity AS "recentActivity", updated_at AS "updatedAt"
    FROM user_memories WHERE user_id = ${userId}`;
  return row ?? null;
}

/** Writes the given sections and leaves the others alone. */
export async function saveMemory(userId: string, sections: Partial<Record<MemorySection, unknown>>): Promise<void> {
  const sql = getSql();
  const given: Record<string, string | Date | null> = { updated_at: new Date() };
  for (const s of MEMORY_SECTIONS) if (sections[s] !== undefined) given[COLUMN[s]] = text(sections[s]);
  const row = {
    id: newId(),
    user_id: userId,
    work_context: "",
    personal_context: "",
    top_of_mind: "",
    recent_activity: "",
    ...given,
  };
  await sql`
    INSERT INTO user_memories ${sql(row)}
    ON CONFLICT (user_id) DO UPDATE SET ${sql(given)}`;
}
