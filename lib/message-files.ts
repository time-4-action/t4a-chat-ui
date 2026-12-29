import type { Experimental_DownloadFunction, UIMessage } from "ai";

// Files travel inside the message, as data: URLs. The chat page sends nothing else.
const isInline = (url: unknown) => typeof url === "string" && /^\s*data:[^,]*;base64,/i.test(url);

/**
 * Keeps the files that are inside the messages and puts a short text in the
 * place of any other. Stored conversations have such files too: a PDF is saved
 * without its content. Provider options on a part are dropped: the page sets none.
 */
export function keepInlineFiles(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) =>
    Array.isArray(message.parts)
      ? {
          ...message,
          parts: message.parts.map((part) => {
            if (part.type === "file" && !isInline(part.url)) {
              return { type: "text" as const, text: `(The file "${part.filename ?? "file"}" is not available any more.)` };
            }
            const kept = { ...part } as typeof part & { providerMetadata?: unknown; callProviderMetadata?: unknown };
            delete kept.providerMetadata;
            delete kept.callProviderMetadata;
            return kept;
          }),
        }
      : message
  );
}

/** For the AI SDK: inline files need no download, and nothing else may be downloaded. */
export const inlineFilesOnly: Experimental_DownloadFunction = async (files) =>
  files.map(({ url }) => {
    if (url.protocol !== "data:") throw new Error("Files must be part of the message.");
    return null;
  });
