/**
 * A Content-Disposition header for any file name: plain ASCII for old clients,
 * and the real name in filename* (RFC 6266). Quotes and control characters
 * can't get into the header.
 */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const name = filename.toWellFormed().replace(/[\u0000-\u001f\u007f"]/g, "").trim() || "attachment";
  const ascii = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^ -~]|\\/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
