import { auth0 } from "@/lib/auth";
import { getConversation, getConversationAsAdmin } from "@/models/conversation";
import { redirect, notFound } from "next/navigation";
import ChatWindow from "@/components/chat-window";
import { UIMessage } from "ai";
import { DEFAULT_MODEL, ModelId } from "@/lib/models";
import { hasAdminAll } from "@/lib/permissions";
import type { Metadata } from "next";
import { cache } from "react";

// The user's own conversation, or anyone's for an admin. Cached per request:
// the title and the page both need it.
const loadConversation = cache(async (id: string) => {
  const session = await auth0.getSession();
  if (!session) return null;
  return hasAdminAll(session) ? getConversationAsAdmin(id) : getConversation(id, session.user.sub);
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const title = (await loadConversation(id))?.title ?? "New Chat";
  return { title: `Time 4 Action Chat - ${title}` };
}

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth0.getSession();
  if (!session) redirect("/auth/login");

  const conv = await loadConversation(id);
  if (!conv) notFound();

  const initialMessages: UIMessage[] = conv.messages.map((m) => ({
    id: m._id,
    role: m.role,
    // Use stored parts (full tool results) when available; fall back to text-only for old messages
    parts: m.parts ?? [
      ...(m.files ?? []).map((f) => ({
        type: "file" as const,
        mediaType: f.mediaType,
        filename: f.filename,
        url: f.url,
      })),
      { type: "text" as const, text: m.content },
    ],
  }));

  const isAdminView = conv.userId !== session.user.sub;

  return (
    <ChatWindow
      conversationId={id}
      initialMessages={initialMessages}
      initialModel={(conv.model as ModelId) ?? DEFAULT_MODEL}
      initialCost={conv.totalCostUsd ?? 0}
      readOnly={isAdminView}
      ownerId={isAdminView ? conv.userId : undefined}
    />
  );
}
