import { Document, Packer, Paragraph } from "docx";
import { NextRequest } from "next/server";
import { beforeEach, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { POST } from "@/app/api/parse-file/route";
import { loginAs } from "./helpers/fakes";

beforeEach(() => loginAs("auth0|ana"));

async function parse(name: string, content: Uint8Array | string) {
  const form = new FormData();
  form.set("file", new File([content as BlobPart], name));
  const res = await POST(new NextRequest("http://localhost/api/parse-file", { method: "POST", body: form }));
  return { status: res.status, body: await res.json() };
}

it("reads the text of a Word file", async () => {
  const doc = new Document({ sections: [{ children: [new Paragraph("Žiga & <b>"), new Paragraph("second")] }] });
  const { status, body } = await parse("Letter.DOCX", await Packer.toBuffer(doc));
  expect(status).toBe(200);
  expect(body.text).toBe("Žiga & <b>\n\nsecond\n\n");
});

it.each(["xlsx", "biff8", "ods"] as const)("reads the sheets of a %s file", async (bookType) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Naziv", "Cena"], ["Jadro č, 5.0", 499.9]]), "Cenik");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([]), "Empty");
  const content = XLSX.write(book, { type: "buffer", bookType });
  const { status, body } = await parse(`list.${bookType === "biff8" ? "xls" : bookType}`, content);
  expect(status).toBe(200);
  expect(body.text).toBe('Sheet: Cenik\nNaziv,Cena\n"Jadro č, 5.0",499.9');
});

it("answers with an error for a broken or unknown file", async () => {
  expect((await parse("broken.docx", "not a zip")).status).toBe(500);
  expect((await parse("notes.exe", "x")).status).toBe(400);
});
