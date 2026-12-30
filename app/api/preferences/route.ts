import { auth0 } from "@/lib/auth";
import { getPreferences, savePreferences } from "@/models/user-preference";
import { NextRequest, NextResponse } from "next/server";

export async function GET() {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const prefs = await getPreferences(session.user.sub);
  return NextResponse.json(prefs ?? {});
}

export async function PUT(req: NextRequest) {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json()) ?? {};
  if (!["boolean", "undefined"].includes(typeof body.promptCaching) && body.promptCaching !== null) {
    return NextResponse.json({ error: "promptCaching must be true or false" }, { status: 400 });
  }
  const prefs = await savePreferences(session.user.sub, body);

  return NextResponse.json(prefs);
}
