import { FieldProfiler, cleanName, yieldNow } from "./infer";
import { dictionaryColumns, tablesFromDictionary } from "./dictionary";
import { PROFILE_ROWS, Problems, SCAN_BYTES, type ReadInput, type ReadResult, type ReadTable, type ReadField } from "./types";
import type { SourceKey } from "@workspace/db";

const DELIMS = [",", "\t", ";", "|"] as const;
const DELIM_NAMES: Record<string, string> = { ",": "comma", "\t": "tab", ";": "semicolon", "|": "pipe" };

/** Pick the delimiter whose count per line is the most consistent over the first lines. */
export function sniffDelimiter(sample: string, fileName: string): string {
  if (/\.tsv$/i.test(fileName)) return "\t";
  if (/\.psv$/i.test(fileName)) return "|";
  const lines = sample.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best = ",";
  let bestScore = -1;
  for (const d of DELIMS) {
    const counts = lines.map((l) => {
      let n = 0;
      let q = false;
      for (const c of l) {
        if (c === '"') q = !q;
        else if (c === d && !q) n++;
      }
      return n;
    });
    if (!counts.length || counts[0] === 0) continue;
    const same = counts.filter((c) => c === counts[0]).length / counts.length;
    const score = same * 10 + Math.min(counts[0]!, 50) / 50;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** Streaming delimited-text parser: quotes, doubled quotes and newlines inside quotes, across chunk boundaries. */
class DelimitedParser {
  private field = "";
  private row: string[] = [];
  private inQuotes = false;
  private quotePending = false;
  private atFieldStart = true;
  line = 1;
  rowStartLine = 1;
  constructor(
    private delim: string,
    private onRow: (row: string[], line: number) => boolean,
  ) {}
  stopped = false;

  /** Returns how many characters of `text` were consumed (less than its length once onRow asks to stop). */
  push(text: string): number {
    const d = this.delim;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (this.inQuotes) {
        if (this.quotePending) {
          this.quotePending = false;
          if (c === '"') {
            this.field += '"';
            continue;
          }
          this.inQuotes = false;
          // fall through to unquoted handling of c
        } else if (c === '"') {
          this.quotePending = true;
          continue;
        } else {
          if (c === "\n") this.line++;
          this.field += c;
          continue;
        }
      }
      if (c === '"' && this.atFieldStart) {
        this.inQuotes = true;
        this.atFieldStart = false;
        continue;
      }
      if (c === d) {
        this.row.push(this.field);
        this.field = "";
        this.atFieldStart = true;
        continue;
      }
      if (c === "\r") continue;
      if (c === "\n") {
        this.line++;
        if (this.endRow()) return i + 1;
        continue;
      }
      this.field += c;
      this.atFieldStart = false;
    }
    return text.length;
  }

  private endRow(): boolean {
    this.row.push(this.field);
    const row = this.row;
    const line = this.rowStartLine;
    this.row = [];
    this.field = "";
    this.atFieldStart = true;
    this.rowStartLine = this.line;
    if (!this.onRow(row, line)) {
      this.stopped = true;
      return true;
    }
    return false;
  }

  end() {
    if (this.stopped) return;
    if (this.inQuotes && !this.quotePending) {
      // unterminated quote: hand back what we have
      this.inQuotes = false;
    }
    if (this.field !== "" || this.row.length) this.endRow();
  }
  get unterminatedQuote() {
    return this.inQuotes && !this.quotePending;
  }
}

function* slices(buf: Buffer, size = 256 * 1024) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

export async function readCsv(input: ReadInput): Promise<ReadResult> {
  const problems = new Problems();
  const decoder = new TextDecoder("utf-8");
  const tableName = cleanName(input.fileName.split(/[\\/]/).pop() ?? input.fileName);
  let bytesSeen = 0;
  let bytesParsed = 0;
  let parser: DelimitedParser | null = null;
  let pendingText = "";
  let headers: string[] | null = null;
  let profilers: FieldProfiler[] = [];
  let dictRows: string[][] | null = null;
  let dictCols: ReturnType<typeof dictionaryColumns> = null;
  let dataRows = 0;
  let stopReason: string | null = null;
  let delim = ",";
  let headerLine = 1;
  let firstChunk = true;

  const onRow = (row: string[], line: number): boolean => {
    if (!headers) {
      if (row.length === 1 && row[0]!.trim() === "") return true;
      const seen = new Map<string, number>();
      headers = row.map((h, i) => {
        let name = h.trim().replace(/^\uFEFF/, "");
        if (!name) {
          name = `column_${i + 1}`;
          problems.add(`line ${line}, column ${i + 1}`, `The header is empty; the column was named ${name}`);
        }
        const k = name.toLowerCase();
        const n = (seen.get(k) ?? 0) + 1;
        seen.set(k, n);
        if (n > 1) {
          problems.add(`line ${line}, column ${i + 1}`, `The header ${name} appears ${n} times; this one was named ${name}_${n}`);
          name = `${name}_${n}`;
        }
        return name;
      });
      headerLine = line;
      dictCols = dictionaryColumns(headers);
      if (dictCols) dictRows = [];
      else profilers = headers.map((h, i) => new FieldProfiler(h, i));
      return true;
    }
    if (row.length === 1 && row[0]!.trim() === "") return true;
    if (dictRows) {
      dictRows.push(row);
      return dictRows.length < PROFILE_ROWS;
    }
    if (row.length !== headers.length) {
      problems.add(
        `line ${line}`,
        `Found ${row.length} values where the header has ${headers.length}; ${row.length > headers.length ? "the extra values were left out" : "the missing values count as empty"}`,
      );
    }
    for (let i = 0; i < profilers.length; i++) profilers[i]!.add(row[i]);
    dataRows++;
    if (dataRows >= PROFILE_ROWS) {
      stopReason = `the first ${PROFILE_ROWS.toLocaleString("en-US")} rows`;
      return false;
    }
    return true;
  };

  for await (const chunk of input.chunks) {
    for (const piece of slices(chunk)) {
      bytesSeen += piece.length;
      if (parser?.stopped || stopReason) continue; // drain the rest without parsing it
      let text = decoder.decode(piece, { stream: true });
      if (firstChunk) {
        pendingText += text;
        if (pendingText.length < 64 * 1024) continue;
        pendingText = pendingText.replace(/^\uFEFF/, "");
        delim = sniffDelimiter(pendingText, input.fileName);
        parser = new DelimitedParser(delim, onRow);
        text = pendingText;
        pendingText = "";
        firstChunk = false;
      }
      const used = parser!.push(text);
      bytesParsed += used === text.length ? Buffer.byteLength(text) : Buffer.byteLength(text.slice(0, used));
      if (!parser!.stopped && bytesParsed >= SCAN_BYTES) {
        stopReason = `the first ${Math.round(SCAN_BYTES / 1024 / 1024)} MB`;
        parser!.stopped = true;
      }
    }
    await yieldNow();
  }
  if (firstChunk) {
    pendingText = (pendingText + decoder.decode()).replace(/^\uFEFF/, "");
    delim = sniffDelimiter(pendingText, input.fileName);
    parser = new DelimitedParser(delim, onRow);
    parser.push(pendingText);
  }
  if (!parser!.stopped && !stopReason) {
    if (parser!.unterminatedQuote) problems.add(`line ${parser!.rowStartLine}`, "A quoted value is never closed; the rest of the file was read as that one value");
    parser!.end();
    bytesParsed = bytesSeen;
  }
  const bytesTotal = Math.max(input.totalBytes ?? 0, bytesSeen);
  const bytesRead = Math.min(bytesParsed, bytesTotal);

  if (!headers) {
    problems.add("line 1", "The file is empty");
    return { kind: "csv", format: `${DELIM_NAMES[delim]}-delimited`, structure: "inferred", tables: [], links: [], problems: problems.list, problemCount: problems.count, rowsRead: 0, bytesRead, bytesTotal };
  }

  const dRows = dictRows as string[][] | null;
  const dCols = dictCols as ReturnType<typeof dictionaryColumns>;
  if (dRows && dCols) {
    const tables = tablesFromDictionary(dRows, dCols, problems, (i) => `row ${i + headerLine + 1}`, "");
    return {
      kind: "csv",
      format: "data dictionary",
      structure: "stated",
      tables,
      links: [],
      problems: problems.list,
      problemCount: problems.count,
      rowsRead: dRows.length,
      bytesRead,
      bytesTotal,
    };
  }

  const fields: ReadField[] = profilers.map((p, i) =>
    p.finish({ keepSamples: input.keepSamples, ordinal: i, isFirst: i === 0, key: headers![i]!.toLowerCase(), name: headers![i]! }),
  );
  const table: ReadTable = {
    key: tableName.toLowerCase(),
    name: tableName,
    schemaName: null,
    path: null,
    parentKey: null,
    definition: "",
    structure: "inferred",
    rowCount: dataRows,
    fields,
    keys: keysFromFields(fields),
  };
  return {
    kind: "csv",
    format: `${DELIM_NAMES[delim]}-delimited`,
    structure: "inferred",
    tables: [table],
    links: [],
    problems: problems.list,
    problemCount: problems.count,
    rowsRead: dataRows,
    bytesRead,
    bytesTotal,
  };
}

/** The first field that looks like a key becomes the primary key, later ones unique keys. */
export function keysFromFields(fields: ReadField[]): SourceKey[] {
  const keys: SourceKey[] = [];
  for (const f of fields) {
    if (!f.isKey) continue;
    if (!keys.length) keys.push({ kind: "primary", name: null, fields: [f.key] });
    else {
      keys.push({ kind: "unique", name: null, fields: [f.key] });
      f.isKey = false;
    }
  }
  return keys;
}
