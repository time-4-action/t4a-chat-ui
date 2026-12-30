import { auth0 } from "@/lib/auth";
import { getGmailAccessToken } from "@/lib/gmail-token";
import { contentDisposition } from "@/lib/content-disposition";
import { isInlineImage } from "@/lib/inline-images";
import { google } from "googleapis";
import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const session = await auth0.getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = req.nextUrl;
  const messageId = searchParams.get("messageId");
  const attachmentId = searchParams.get("attachmentId");
  const filename = searchParams.get("filename") ?? "attachment";

  // Allowlist mimeType — reject anything not in the known-safe set to prevent Content-Type spoofing/XSS
  const ALLOWED_MIME_TYPES = new Set([
    "application/octet-stream",
    "application/pdf",
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "text/plain",
    "text/csv",
    "application/zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
  ]);
  const requestedMime = searchParams.get("mimeType") ?? "";
  const mimeType = ALLOWED_MIME_TYPES.has(requestedMime) ? requestedMime : "application/octet-stream";

  if (!messageId || !attachmentId) {
    return NextResponse.json({ error: "Missing messageId or attachmentId" }, { status: 400 });
  }

  const accessToken = await getGmailAccessToken(session.user.sub);
  if (!accessToken) {
    return NextResponse.json({ error: "Gmail not connected" }, { status: 403 });
  }

  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken });
  const gmail = google.gmail({ version: "v1", auth });

  const res = await gmail.users.messages.attachments.get({
    userId: "me",
    messageId,
    id: attachmentId,
  });

  const raw = res.data.data ?? "";
  const bytes = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64");

  const disposition = contentDisposition(isInlineImage(mimeType) ? "inline" : "attachment", filename);

  return new NextResponse(bytes, {
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": disposition,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
