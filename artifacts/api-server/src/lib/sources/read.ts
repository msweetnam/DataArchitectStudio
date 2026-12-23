import { readCsv } from "./csv";
import { readDdlText } from "./ddl";
import { readExcel } from "./excel";
import { readJsonText } from "./json";
import { readXmlText } from "./xml";
import { Problems, SCAN_BYTES, WHOLE_LIMIT, type ReadInput, type ReadResult, type SourceKind } from "./types";

const extensionsByKind: Record<SourceKind, string[]> = {
  csv: ["csv", "tsv", "txt", "psv", "dat", "tab"],
  excel: ["xlsx", "xlsm", "xls"],
  ddl: ["sql", "ddl"],
  json: ["json", "jsonl", "ndjson"],
  xml: ["xml", "xsd"],
};
export const SOURCE_EXTENSIONS = Object.values(extensionsByKind).flat();

export function kindFromName(fileName: string): SourceKind | null {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return (Object.keys(extensionsByKind) as SourceKind[]).find(kind => extensionsByKind[kind].includes(ext)) ?? null;
}

/** Read up to `limit` bytes into memory and count (but drop) the rest. */
async function collect(chunks: AsyncIterable<Buffer>, limit: number): Promise<{ buf: Buffer; seen: number }> {
  const parts: Buffer[] = [];
  let kept = 0;
  let seen = 0;
  for await (const c of chunks) {
    seen += c.length;
    if (kept < limit) {
      const take = c.subarray(0, Math.min(c.length, limit - kept));
      parts.push(take);
      kept += take.length;
    }
  }
  return { buf: Buffer.concat(parts), seen };
}

function sniffKind(head: string): SourceKind {
  const t = head.trimStart();
  if (t.startsWith("<")) return "xml";
  if (t.startsWith("{") || t.startsWith("[")) return "json";
  if (/\bCREATE\s+(OR\s+REPLACE\s+)?(\w+\s+)?TABLE\b/i.test(head)) return "ddl";
  return "csv";
}

/** Read a source file of any supported kind and work out (or take) its structure. */
export async function readSource(input: ReadInput): Promise<ReadResult> {
  let kind = kindFromName(input.fileName);
  if (/\.xls$/i.test(input.fileName)) {
    const { seen } = await collect(input.chunks, 0);
    const problems = new Problems();
    problems.add("whole file", "The old .xls format cannot be read; save the workbook as .xlsx and add it again");
    return { kind: "excel", format: "xls", structure: "inferred", tables: [], links: [], problems: problems.list, problemCount: 1, rowsRead: 0, bytesRead: 0, bytesTotal: Math.max(seen, input.totalBytes ?? 0) };
  }
  if (kind === "csv") return readCsv(input);
  const limit = kind === "xml" ? SCAN_BYTES : WHOLE_LIMIT;
  const { buf, seen } = await collect(input.chunks, limit);
  const total = Math.max(seen, input.totalBytes ?? 0);
  if (!kind) {
    kind = buf[0] === 0x50 && buf[1] === 0x4b ? "excel" : sniffKind(buf.subarray(0, 4096).toString("utf8"));
    if (kind === "csv") return readCsv({ ...input, chunks: (async function* () { yield buf; })(), totalBytes: total });
  }
  const text = () => buf.toString("utf8").replace(/^\uFEFF/, "");
  if (kind === "excel") {
    if (buf.length < total) {
      const problems = new Problems();
      problems.add("whole file", `The workbook is larger than ${Math.round(WHOLE_LIMIT / 1024 / 1024)} MB and was not read`);
      return { kind, format: null, structure: "inferred", tables: [], links: [], problems: problems.list, problemCount: 1, rowsRead: 0, bytesRead: 0, bytesTotal: total };
    }
    return readExcel(buf, input.fileName, input.keepSamples);
  }
  if (kind === "ddl") {
    const r = readDdlText(text(), buf.length);
    r.bytesTotal = total;
    return r;
  }
  if (kind === "json") return readJsonText(text(), input.fileName, input.keepSamples, buf.length, total);
  return readXmlText(text(), input.fileName, input.keepSamples, buf.length, total);
}

/** Wrap a buffer as the chunk stream readers expect (tests and re-reads from memory). */
export async function* chunksOf(buf: Buffer, size = 64 * 1024): AsyncIterable<Buffer> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

/**
 * Name to read a newer version of a source under: the original file's name with the new file's extension, so tables
 * named after the file (a CSV, a JSON array) keep their key and match the ones read before.
 */
export function rereadName(originalFileName: string, newFileName: string): string {
  const ext = newFileName.match(/\.[^.\\/]+$/)?.[0] ?? "";
  return originalFileName.replace(/\.[^.\\/]+$/, "") + ext;
}
