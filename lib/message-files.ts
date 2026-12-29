import type { Experimental_DownloadFunction, UIMessage } from "ai";

// Files travel inside the message, as data: URLs. The chat page sends nothing else.
const isInline = (url: unknown) => typeof url === "string" && /^\s*data:/i.test(url);

/**
 * Keeps the files that are inside the messages and puts a short text in the
 * place of any other. Stored conversations have such files too: a PDF is saved
 * without its content.
 */
export function keepInlineFiles(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) =>
    Array.isArray(message.parts)
      ? {
          ...message,
          parts: message.parts.map((part) =>
            part.type === "file" && !isInline(part.url)
              ? { type: "text" as const, text: `(The file "${part.filename ?? "file"}" is not available any more.)` }
              : part
          ),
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
