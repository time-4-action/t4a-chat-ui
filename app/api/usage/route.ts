import { auth0 } from "@/lib/auth";
import { listUsage } from "@/models/user-usage";
import { getLimit } from "@/models/user-limit";
import { NextResponse } from "next/server";

export async function GET() {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });


  const [rows, limit] = await Promise.all([
    listUsage(session.user.sub),
    getLimit(session.user.sub),
  ]);

  const totalCostUsd = rows.reduce((sum, r) => sum + (r.totalCostUsd ?? 0), 0);
  const conversationCount = rows.reduce((sum, r) => sum + (r.conversationCount ?? 0), 0);
  const byModel = rows.map((r) => ({
    modelId: r.modelId,
    conversationCount: r.conversationCount,
    inputTokens: r.inputTokens ?? 0,
    outputTokens: r.outputTokens ?? 0,
    cacheReadTokens: r.cacheReadTokens ?? 0,
    cacheCreationTokens: r.cacheCreationTokens ?? 0,
    totalCostUsd: r.totalCostUsd,
  }));

  return NextResponse.json({ totalCostUsd, conversationCount, byModel, limit });
}
