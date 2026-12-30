import { auth0 } from "@/lib/auth";
import { getGmailAccount } from "@/models/user-gmail";
import { NextResponse } from "next/server";

export async function GET() {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const record = await getGmailAccount(session.user.sub);

  if (!record) return NextResponse.json({ connected: false });

  return NextResponse.json({
    connected: true,
    email: record.googleEmail,
    connectedAt: record.connectedAt,
  });
}
