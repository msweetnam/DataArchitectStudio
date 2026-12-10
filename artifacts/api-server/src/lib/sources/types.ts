import type { FieldStats, SourceKey, SourceProblem } from "@workspace/db";

export type ReadField = {
  key: string;
  name: string;
  ordinal: number;
  sourceType: string;
  typeOrigin: "declared" | "inferred";
  logicalType: string;
  nullable: boolean;
  isKey: boolean;
  confidence: number;
  confidenceNote: string;
  samples: string[];
  stats: FieldStats | null;
  valueHashes: string[];
  definition: string;
};

export type ReadTable = {
  key: string;
  name: string;
  schemaName: string | null;
  path: string | null;
  parentKey: string | null;
  definition: string;
  structure: "stated" | "inferred";
  rowCount: number | null;
  fields: ReadField[];
  keys: SourceKey[];
};

/** A link the file itself states: a DDL foreign key, or JSON/XML nesting. */
export type ReadLink = {
  childTable: string;
  parentTable: string;
  childFields: string[];
  parentFields: string[];
  origin: "declared" | "nested";
  evidence: string;
};

export type SourceKind = "csv" | "excel" | "ddl" | "json" | "xml";

export type ReadResult = {
  kind: SourceKind;
  format: string | null;
  structure: "stated" | "inferred" | "mixed";
  tables: ReadTable[];
  links: ReadLink[];
  problems: SourceProblem[];
  problemCount: number;
  rowsRead: number;
  bytesRead: number;
  bytesTotal: number;
};

export type ReadInput = {
  fileName: string;
  /** The file's bytes as they arrive. */
  chunks: AsyncIterable<Buffer>;
  /** Size of the whole file when known. When larger than what arrives, only the start of the file was sent. */
  totalBytes: number | null;
  keepSamples: boolean;
};

/** How much of a text file the app reads to work out its structure; the rest is counted but not parsed. */
export const SCAN_BYTES = 64 * 1024 * 1024;
/** Largest file the app loads whole (workbooks, JSON documents, DDL scripts, schemas). */
export const WHOLE_LIMIT = 100 * 1024 * 1024;
/** Records profiled per table; later records are counted only. */
export const PROFILE_ROWS = 200_000;

/** Collects read problems, keeping the first 100 in detail and counting the rest. */
export class Problems {
  list: SourceProblem[] = [];
  count = 0;
  add(place: string, message: string) {
    this.count++;
    if (this.list.length < 100) this.list.push({ place, message });
  }
}
