import { auth0 } from "@/lib/auth";
import { createConversation, listConversations } from "@/models/conversation";
import { NextResponse } from "next/server";

export async function GET() {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  return NextResponse.json(await listConversations(session.user.sub));
}

export async function POST() {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  return NextResponse.json(await createConversation(session.user.sub));
}
