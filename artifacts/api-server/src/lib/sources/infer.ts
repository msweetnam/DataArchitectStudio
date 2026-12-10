import { createHash } from "node:crypto";
import type { FieldStats } from "@workspace/db";
import { PROFILE_ROWS, type ReadField } from "./types";

/** Kinds a single value can be. "code" is digits with a leading zero (e.g. 00123): text that looks numeric. */
type Kind = "integer" | "decimal" | "boolean" | "date" | "timestamp" | "time" | "code" | "text";

const BOOL = /^(true|false)$/i;
const INT = /^[+-]?(0|[1-9]\d*)$/;
const LEADING_ZERO = /^0\d+$/;
const DEC = /^[+-]?(\d+\.\d*|\.\d+|\d+(\.\d+)?[eE][+-]?\d+)$/;
const DATE_ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_US = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const TS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const TIME = /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

function validDate(y: number, m: number, d: number) {
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

export function kindOf(v: string): Kind {
  if (BOOL.test(v)) return "boolean";
  if (LEADING_ZERO.test(v)) return "code";
  if (INT.test(v)) return "integer";
  if (DEC.test(v)) return "decimal";
  let m = v.match(DATE_ISO);
  if (m) return validDate(+m[1]!, +m[2]!, +m[3]!) ? "date" : "text";
  m = v.match(DATE_US);
  if (m) return validDate(+m[3]!, +m[1]!, +m[2]!) || validDate(+m[3]!, +m[2]!, +m[1]!) ? "date" : "text";
  if (TS.test(v)) return "timestamp";
  if (TIME.test(v)) return "time";
  return "text";
}

const NICE_LENGTHS = [1, 2, 3, 5, 10, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 255, 500, 1000, 2000, 4000];
export function niceLength(n: number): number | null {
  for (const x of NICE_LENGTHS) if (n <= x) return x;
  return null;
}

const ID_LIKE = /(^id$|_id$|[a-z]Id$|^key$|_key$|_code$|_no$|_num$|_number$|^code$|^sku$|^uuid$|_uuid$|^guid$)/i;
export function idLike(name: string) {
  return ID_LIKE.test(name);
}
/** Names that suggest a record's own identifier (codes such as postal_code are excluded). */
const KEY_NAME = /(^id$|_id$|[a-z]Id$|^key$|_key$|_no$|_num$|_number$|^sku$|^uuid$|_uuid$|^guid$)/i;

export function hashValue(v: string): string {
  return createHash("sha1").update(v.trim().toLowerCase()).digest("hex").slice(0, 10);
}

const MAX_DISTINCT = 10000;
const MAX_HASHED = 2000;

/**
 * Collects simple statistics for one field while a file is read, then decides its type, logical type, whether it
 * can be empty and whether it looks like a key. Values may be strings (CSV, XML) or typed (JSON, Excel).
 */
export class FieldProfiler {
  values = 0;
  empty = 0;
  private kinds: Partial<Record<Kind, number>> = {};
  private distinct = new Set<string>();
  private distinctCapped = false;
  private samples: string[] = [];
  private minLen = Infinity;
  private maxLen = 0;
  private intDigits = 0;
  private scale = 0;
  private maxAbs = 0;
  private min: string | null = null;
  private max: string | null = null;
  private numericMin: number | null = null;
  private numericMax: number | null = null;
  firstSeen: number;

  /** Key candidates (key-like name or first field) keep every distinct value read, so uniqueness can be proven. */
  private distinctLimit: number;
  constructor(readonly name: string, order: number) {
    this.firstSeen = order;
    this.distinctLimit = KEY_NAME.test(name) || order === 0 ? PROFILE_ROWS : MAX_DISTINCT;
  }

  addMissing(n: number) {
    if (n > 0) this.empty += n;
  }

  add(raw: unknown) {
    if (raw === null || raw === undefined) {
      this.empty++;
      return;
    }
    let v: string;
    let kind: Kind;
    if (typeof raw === "number") {
      v = String(raw);
      kind = Number.isInteger(raw) ? "integer" : "decimal";
    } else if (typeof raw === "boolean") {
      v = String(raw);
      kind = "boolean";
    } else if (raw instanceof Date) {
      const iso = raw.toISOString();
      const dateOnly = iso.endsWith("T00:00:00.000Z");
      v = dateOnly ? iso.slice(0, 10) : iso;
      kind = dateOnly ? "date" : "timestamp";
    } else {
      v = String(raw).trim();
      if (v === "") {
        this.empty++;
        return;
      }
      kind = kindOf(v);
    }
    this.values++;
    this.kinds[kind] = (this.kinds[kind] ?? 0) + 1;
    const len = [...v].length;
    if (len < this.minLen) this.minLen = len;
    if (len > this.maxLen) this.maxLen = len;
    if (kind === "integer" || kind === "decimal") {
      const n = Number(v);
      if (Number.isFinite(n)) {
        if (this.numericMin === null || n < this.numericMin) this.numericMin = n;
        if (this.numericMax === null || n > this.numericMax) this.numericMax = n;
        this.maxAbs = Math.max(this.maxAbs, Math.abs(n));
      }
      const m = v.replace(/^[+-]/, "").match(/^(\d*)(?:\.(\d*))?$/);
      if (m) {
        this.intDigits = Math.max(this.intDigits, m[1]!.replace(/^0+(?=\d)/, "").length);
        this.scale = Math.max(this.scale, (m[2] ?? "").length);
      }
    } else {
      if (this.min === null || v < this.min) this.min = v;
      if (this.max === null || v > this.max) this.max = v;
    }
    if (!this.distinctCapped) {
      if (!this.distinct.has(v)) {
        if (this.distinct.size >= this.distinctLimit) this.distinctCapped = true;
        else this.distinct.add(v);
      }
    }
    if (this.samples.length < 5 && !this.samples.includes(v)) this.samples.push(v.length > 80 ? `${v.slice(0, 77)}...` : v);
  }

  /** Decide the type from the values read. */
  finish(opts: { keepSamples: boolean; ordinal: number; isFirst?: boolean; key: string; name?: string }): ReadField {
    const total = this.values;
    const kinds = Object.entries(this.kinds) as [Kind, number][];
    const count = (k: Kind) => this.kinds[k] ?? 0;
    let kind: Kind = "text";
    let off = 0; // values that do not fit the chosen kind
    if (total === 0) kind = "text";
    else if (kinds.length === 1) kind = kinds[0]![0];
    else if (count("integer") + count("decimal") === total) kind = "decimal";
    else if (count("integer") + count("code") === total) kind = "text"; // digits, some with leading zeros: text
    else if (count("date") + count("timestamp") === total) kind = "timestamp";
    else {
      const [topKind, top] = kinds.sort((a, b) => b[1] - a[1])[0]!;
      kind = "text";
      off = total - top;
      void topKind;
    }
    if (kind === "code") kind = "text";

    let sourceType: string;
    let logicalType: string;
    switch (kind) {
      case "integer":
        sourceType = this.maxAbs > 2147483647 ? "bigint" : "integer";
        logicalType = this.maxAbs > 2147483647 ? "BigInt" : "Integer";
        break;
      case "decimal": {
        const p = Math.max(1, this.intDigits + this.scale);
        const s = this.scale;
        sourceType = `decimal(${p},${s})`;
        logicalType = `Decimal(${Math.min(38, Math.max(p, s + 1))},${s})`;
        break;
      }
      case "boolean":
        sourceType = "boolean";
        logicalType = "Boolean";
        break;
      case "date":
        sourceType = "date";
        logicalType = "Date";
        break;
      case "timestamp":
        sourceType = "timestamp";
        logicalType = "Timestamp";
        break;
      case "time":
        sourceType = "time";
        logicalType = "Time";
        break;
      default: {
        const n = niceLength(this.maxLen || 1);
        sourceType = `text(${this.maxLen || 0})`;
        logicalType = n ? `String(${n})` : "Text";
      }
    }

    const unique = total > 1 && !this.distinctCapped && this.distinct.size === total && this.empty === 0;
    const name = opts.name ?? this.name;
    const keyish = KEY_NAME.test(name) || !!(opts.isFirst && /^(integer|text|code)$/.test(kind));
    const isKey = unique && keyish && kind !== "decimal" && kind !== "boolean";

    let confidence = total >= 1000 ? 0.95 : total >= 100 ? 0.85 : total >= 20 ? 0.7 : total > 0 ? 0.5 : 0.2;
    const notes: string[] = [];
    if (total === 0) notes.push("No values were read, so the type is a guess");
    else {
      const k = kind === "text" ? (count("code") ? `text (${count("code")} with leading zeros, so they stay text)` : "text") : kind === "decimal" && count("integer") ? "numbers" : kind;
      notes.push(off ? `${total - off} of ${total} values read look like ${kinds[0]![0]}, but ${off} do not, so it is text` : `All ${total} values read are ${k}`);
      if (off) confidence = Math.min(confidence, 0.6);
    }
    if (this.empty) notes.push(`${this.empty} empty`);
    else if (total) notes.push("none empty");
    if (isKey) notes.push("every value is different, so it looks like a key");
    if (total > 0 && total < 20) notes.push(`only ${total} values to go on, so this is a fair guess rather than sure`);

    const stats: FieldStats = {
      values: total,
      empty: this.empty,
      distinct: this.distinct.size,
      ...(this.distinctCapped ? { distinctCapped: true } : {}),
      ...(total ? { minLength: this.minLen, maxLength: this.maxLen } : {}),
      ...(opts.keepSamples
        ? this.numericMin !== null && (kind === "integer" || kind === "decimal")
          ? { min: String(this.numericMin), max: String(this.numericMax) }
          : this.min !== null
            ? { min: this.min.slice(0, 40), max: this.max!.slice(0, 40) }
            : {}
        : {}),
      kinds: Object.fromEntries(kinds),
    };
    const hashes = idLike(name) || isKey ? [...this.distinct].slice(0, MAX_HASHED).map(hashValue) : [];
    return {
      key: opts.key,
      name,
      ordinal: opts.ordinal,
      sourceType,
      typeOrigin: "inferred",
      logicalType,
      nullable: this.empty > 0 || total === 0,
      isKey,
      confidence,
      confidenceNote: notes.join("; "),
      samples: opts.keepSamples ? this.samples : [],
      stats,
      valueHashes: hashes,
      definition: "",
    };
  }
}

/** Neutral logical type for a declared SQL / schema type. */
export function logicalFromSql(t: string): string {
  const s = t.trim().toLowerCase().replace(/\s+identity.*$/, "").replace(/\s+/g, " ");
  const args = s.match(/\(([^)]*)\)/)?.[1]?.split(",").map((x) => x.trim().replace(/\s+(byte|char)$/, "")) ?? [];
  const n = args[0] && /^\d+$/.test(args[0]) ? Number(args[0]) : null;
  const sc = args[1] && /^\d+$/.test(args[1]) ? Number(args[1]) : 0;
  if (/^(n?varchar2?|n?char|character varying|character|varchar|nvarchar|string|bpchar|nchar varying)\b/.test(s)) {
    if (args[0] === "max" || (n !== null && n > 8000)) return "Text";
    return n ? `String(${n})` : /^(string)$/.test(s) ? "Text" : "String(255)";
  }
  if (/^enum\s*\(/.test(s)) {
    const vals = [...t.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.length);
    return `String(${Math.max(1, ...vals)})`;
  }
  if (/^set\s*\(/.test(s)) return "Text";
  if (/^(text|ntext|clob|nclob|longtext|mediumtext|tinytext|long)\b/.test(s)) return "Text";
  if (/^(bigint|int8|bigserial|serial8)\b/.test(s)) return "BigInt";
  if (/^(int|integer|int4|serial|serial4|mediumint|smallint|int2|tinyint|smallserial|byteint)\b/.test(s)) return "Integer";
  if (/^(number|numeric|decimal|dec)\b/.test(s)) {
    if (n === null) return /^number/.test(s) ? "Decimal(38,10)" : "Decimal(18,2)";
    if (sc === 0 && /^number/.test(s)) return n <= 9 ? "Integer" : n <= 18 || n === 38 ? "BigInt" : `Decimal(${n},0)`;
    return `Decimal(${n},${sc})`;
  }
  if (/^(money|smallmoney)\b/.test(s)) return "Decimal(19,4)";
  if (/^(float|real|double|binary_float|binary_double|float4|float8)\b/.test(s)) return "Float";
  if (/^(bit|bool|boolean)\b/.test(s)) return "Boolean";
  if (/^date$/.test(s)) return "Date";
  if (/^(datetime|datetime2|smalldatetime|timestamp|timestamptz|timestamp_ntz|timestamp_ltz|timestamp_tz|datetimeoffset)\b/.test(s)) return "Timestamp";
  if (/^time\b/.test(s)) return "Time";
  if (/^(uuid|uniqueidentifier)\b/.test(s)) return "UUID";
  if (/^(json|jsonb|variant|object|array)\b/.test(s)) return "JSON";
  if (/^xml\b|^xmltype\b/.test(s)) return "XML";
  if (/^(binary|varbinary|bytea|blob|raw|long raw|image|bfile)\b/.test(s)) return "Binary";
  if (/^interval\b/.test(s)) return "Interval";
  return t.trim();
}

/** A declared field (DDL, schema, dictionary): its type and nullability come from the file. */
export function declaredField(f: {
  key: string;
  name: string;
  ordinal: number;
  type: string;
  logicalType?: string;
  nullable: boolean;
  isKey: boolean;
  definition?: string;
  note?: string;
}): ReadField {
  return {
    key: f.key,
    name: f.name,
    ordinal: f.ordinal,
    sourceType: f.type,
    typeOrigin: "declared",
    logicalType: f.logicalType ?? logicalFromSql(f.type),
    nullable: f.nullable,
    isKey: f.isKey,
    confidence: 1,
    confidenceNote: f.note ?? "Declared in the file",
    samples: [],
    stats: null,
    valueHashes: [],
    definition: f.definition ?? "",
  };
}

/** snake_case-ish table/field name from a file or element name, keeping it readable. */
export function cleanName(s: string): string {
  const t = s
    .replace(/\.[A-Za-z0-9]+$/, "")
    .trim()
    .replace(/[^\p{L}\p{N}_]+/gu, "_")
    .replace(/^_+|_+$/g, "");
  return t || "unnamed";
}

/** Give back the event loop now and then, so a large file does not stall other requests. */
export function yieldNow(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}
