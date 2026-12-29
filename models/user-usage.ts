import { getSql } from "@/lib/db";

// One row per (user, model): accumulates permanently, unaffected by conversation deletes.
export interface UserUsage {
  modelId: string;
  conversationCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalCostUsd: number;
}

export async function listUsage(userId: string): Promise<UserUsage[]> {
  return getSql()<UserUsage[]>`
    SELECT model_id AS "modelId", conversation_count AS "conversationCount", input_tokens AS "inputTokens",
      output_tokens AS "outputTokens", cache_read_tokens AS "cacheReadTokens",
      cache_creation_tokens AS "cacheCreationTokens", total_cost_usd AS "totalCostUsd"
    FROM user_usage WHERE user_id = ${userId}`;
}

/**
 * Adds one step of a reply to the user's usage and to the spending limit's
 * current window, both or neither, and only once per step id. The additions
 * happen in the database, so replies that finish together are all counted.
 *
 * One statement and not begin(): when the connection breaks in the middle of a
 * transaction, postgres.js throws outside of our reach.
 */
export async function recordUsage(userId: string, stepId: string, u: UserUsage): Promise<void> {
  await getSql()`
    WITH step AS (
      INSERT INTO counted_steps (id) VALUES (${stepId}) ON CONFLICT DO NOTHING RETURNING id
    ), usage AS (
      INSERT INTO user_usage AS t (user_id, model_id, conversation_count, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, total_cost_usd)
      SELECT ${userId}, ${u.modelId}, ${u.conversationCount}::int, ${u.inputTokens}::bigint, ${u.outputTokens}::bigint,
        ${u.cacheReadTokens}::bigint, ${u.cacheCreationTokens}::bigint, ${u.totalCostUsd}::float8
      FROM step
      ON CONFLICT (user_id, model_id) DO UPDATE SET
        conversation_count    = coalesce(t.conversation_count, 0)    + excluded.conversation_count,
        input_tokens          = coalesce(t.input_tokens, 0)          + excluded.input_tokens,
        output_tokens         = coalesce(t.output_tokens, 0)         + excluded.output_tokens,
        cache_read_tokens     = coalesce(t.cache_read_tokens, 0)     + excluded.cache_read_tokens,
        cache_creation_tokens = coalesce(t.cache_creation_tokens, 0) + excluded.cache_creation_tokens,
        total_cost_usd        = coalesce(t.total_cost_usd, 0)        + excluded.total_cost_usd
    )
    UPDATE user_limits
    SET current_spend_usd = coalesce(current_spend_usd, 0) + ${u.totalCostUsd}::float8, updated_at = ${new Date()}
    WHERE user_id = ${userId} AND ${u.totalCostUsd}::float8 > 0 AND EXISTS (SELECT FROM step)`;
}
