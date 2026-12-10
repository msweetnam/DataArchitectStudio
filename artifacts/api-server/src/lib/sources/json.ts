import { cleanName, declaredField, yieldNow } from "./infer";
import { RecordType, childName, nestedLinks, singular } from "./records";
import { Problems, type ReadLink, type ReadResult, type ReadTable, type ReadField } from "./types";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObj = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);

function lineAt(text: string, pos: number) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < pos && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else col++;
  }
  return { line, col };
}

/** Split a top-level JSON array into its element texts, so one bad element does not lose the others. */
function* arrayElements(text: string): Generator<{ text: string; start: number; complete: boolean }> {
  let i = text.indexOf("[") + 1;
  let depth = 0;
  let start = -1;
  let inStr = false;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      if (start < 0) start = i;
      continue;
    }
    if (/\s/.test(c)) continue;
    if (start < 0 && c !== "," && c !== "]") start = i;
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (depth === 0) {
        if (start >= 0) yield { text: text.slice(start, i), start, complete: true };
        return;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      if (start >= 0) yield { text: text.slice(start, i), start, complete: true };
      start = -1;
    }
  }
  if (start >= 0) yield { text: text.slice(start), start, complete: false };
}

function looksLikeSchema(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (typeof v["$schema"] === "string" && /json-schema/i.test(v["$schema"])) return true;
  return (v["type"] === "object" && isObj(v["properties"])) || (v["type"] === "array" && isObj(v["items"]));
}

class Collector {
  types: RecordType[] = [];
  private byKey = new Map<string, RecordType>();
  constructor(private problems: Problems) {}
  type(key: string, name: string, parent: RecordType | null, path: string) {
    let t = this.byKey.get(key);
    if (!t) {
      let n = name;
      let i = 2;
      while (this.types.some((x) => x.name.toLowerCase() === n.toLowerCase())) n = `${name}_${i++}`;
      t = new RecordType(key, n, parent, path);
      this.byKey.set(key, t);
      this.types.push(t);
    }
    return t;
  }
  record(obj: Record<string, Json>, rt: RecordType) {
    const profile = rt.begin();
    this.walk(obj, rt, "", profile);
  }
  private walk(obj: Record<string, Json>, rt: RecordType, prefix: string, profile: boolean) {
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v)) {
        const path = `${rt.path}.${prefix}${k}`;
        const child = this.type(`${rt.key}.${prefix}${k}`.toLowerCase(), childName(rt.name, `${prefix}${k}`), rt, path);
        for (const item of v) {
          if (isObj(item)) this.record(item, child);
          else if (Array.isArray(item)) {
            child.begin();
            this.problems.add(path, "An array directly inside an array was not read");
          } else {
            const p = child.begin();
            if (p) child.field("value")?.add(item);
          }
        }
      } else if (isObj(v)) {
        // a single nested object is part of its parent record: its fields are flattened with a prefix
        this.walk(v, rt, `${prefix}${k}_`, profile);
      } else if (profile) rt.field(`${prefix}${k}`)?.add(v);
    }
  }
}

export async function readJsonText(text: string, fileName: string, keepSamples: boolean, bytesRead: number, bytesTotal: number): Promise<ReadResult> {
  const problems = new Problems();
  const base = cleanName(fileName.split(/[\\/]/).pop() ?? fileName);
  const done = (tables: ReadTable[], links: ReadLink[], format: string, structure: "stated" | "inferred", rowsRead: number): ReadResult => ({
    kind: "json",
    format,
    structure,
    tables,
    links,
    problems: problems.list,
    problemCount: problems.count,
    rowsRead,
    bytesRead,
    bytesTotal,
  });
  const truncated = bytesRead < bytesTotal;
  let doc: Json | undefined;
  let ndjson = false;
  if (!truncated) {
    try {
      doc = JSON.parse(text) as Json;
    } catch (err) {
      const pos = Number((err as Error).message.match(/position (\d+)/)?.[1]);
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length > 1 && lines.every((l) => /^\s*[{[]/.test(l))) ndjson = true;
      else if (!/^\s*\[/.test(text)) {
        const where = Number.isFinite(pos) ? lineAt(text, pos) : null;
        problems.add(where ? `line ${where.line}, column ${where.col}` : "whole file", `Not valid JSON: ${(err as Error).message}`);
        return done([], [], "JSON", "inferred", 0);
      }
    }
  }

  if (doc !== undefined && looksLikeSchema(doc)) {
    const { tables, links } = readJsonSchema(doc as Record<string, Json>, base, problems);
    return done(tables, links, "JSON Schema", "stated", 0);
  }

  const c = new Collector(problems);
  let records = 0;
  if (ndjson || (doc === undefined && !/^\s*\[/.test(text))) {
    const rt = c.type(base.toLowerCase(), base, null, base);
    const lines = text.split(/\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!.trim();
      if (!l) continue;
      if (truncated && i === lines.length - 1) break; // cut off at the read limit
      try {
        const v = JSON.parse(l) as Json;
        if (isObj(v)) c.record(v, rt);
        else problems.add(`line ${i + 1}`, "The line is not a JSON object, skipped");
      } catch (err) {
        problems.add(`line ${i + 1}`, `Not valid JSON: ${(err as Error).message}`);
      }
      records++;
      if (records % 5000 === 0) await yieldNow();
    }
    const tables = c.types.map((t) => t.finish(keepSamples));
    return done(tables, nestedLinks(tables, "file"), "JSON lines", "inferred", records);
  }

  const handleRootArray = async (arr: Iterable<Json>, rt: RecordType) => {
    for (const item of arr) {
      if (isObj(item)) c.record(item, rt);
      else {
        const p = rt.begin();
        if (p) rt.field("value")?.add(Array.isArray(item) ? JSON.stringify(item) : item);
      }
      records++;
      if (records % 5000 === 0) await yieldNow();
    }
  };

  if (doc === undefined) {
    // a top-level array that is not valid JSON as a whole (or was cut off): read element by element
    const rt = c.type(base.toLowerCase(), base, null, base);
    const good: Json[] = [];
    for (const el of arrayElements(text)) {
      if (!el.complete) {
        if (!truncated) problems.add(`line ${lineAt(text, el.start).line}`, "The file ends in the middle of this item; it was not read");
        break;
      }
      try {
        good.push(JSON.parse(el.text) as Json);
      } catch (err) {
        problems.add(`line ${lineAt(text, el.start).line}`, `This item is not valid JSON and was skipped: ${(err as Error).message}`);
      }
      if (good.length >= 5000) {
        await handleRootArray(good.splice(0), rt);
      }
    }
    await handleRootArray(good, rt);
  } else if (Array.isArray(doc)) {
    await handleRootArray(doc, c.type(base.toLowerCase(), base, null, base));
  } else if (isObj(doc)) {
    const entries = Object.entries(doc);
    const containers = entries.filter(([, v]) => Array.isArray(v) && v.some(isObj));
    const scalars = entries.filter(([, v]) => !Array.isArray(v) && !isObj(v));
    if (containers.length && !scalars.length) {
      // { "orders": [...], "customers": [...] }: each array is a top-level record type
      for (const [k, v] of entries) {
        if (Array.isArray(v)) await handleRootArray(v, c.type(k.toLowerCase(), cleanName(k), null, k));
        else if (isObj(v)) c.record(v, c.type(k.toLowerCase(), cleanName(k), null, k));
      }
    } else {
      c.record(doc, c.type(base.toLowerCase(), base, null, base));
      records = 1;
    }
  } else {
    problems.add("whole file", "The file holds a single value, not records");
  }
  const tables = c.types.map((t) => t.finish(keepSamples));
  return done(tables, nestedLinks(tables, "file"), "JSON", "inferred", records);
}

// ---------- JSON Schema ----------

function readJsonSchema(root: Record<string, Json>, base: string, problems: Problems): { tables: ReadTable[]; links: ReadLink[] } {
  const defs = { ...(isObj(root["definitions"]) ? root["definitions"] : {}), ...(isObj(root["$defs"]) ? root["$defs"] : {}) } as Record<string, Json>;
  const tables: ReadTable[] = [];
  const resolve = (s: Json, seen: Set<string>): Record<string, Json> | null => {
    if (!isObj(s)) return null;
    const ref = s["$ref"];
    if (typeof ref === "string") {
      const name = ref.split("/").pop()!;
      if (seen.has(name)) return null;
      seen.add(name);
      const d = defs[name];
      if (!d) {
        problems.add(ref, "This reference points at nothing in the schema; it was skipped");
        return null;
      }
      return resolve(d, seen);
    }
    for (const k of ["oneOf", "anyOf", "allOf"]) {
      const list = s[k];
      if (Array.isArray(list)) {
        const nonNull = list.map((x) => resolve(x, seen)).filter((x): x is Record<string, Json> => !!x && x["type"] !== "null");
        if (k === "allOf") return Object.assign({}, ...nonNull, { properties: Object.assign({}, ...nonNull.map((x) => (isObj(x["properties"]) ? x["properties"] : {}))) });
        if (nonNull[0]) return { ...nonNull[0], ...(nonNull.length < list.length ? { "x-nullable": true } : {}) };
      }
    }
    return s;
  };
  const typeOf = (s: Record<string, Json>): { type: string; nullable: boolean } => {
    let t = s["type"];
    let nullable = s["x-nullable"] === true || s["nullable"] === true;
    if (Array.isArray(t)) {
      nullable ||= t.includes("null");
      t = t.find((x) => x !== "null") ?? "string";
    }
    return { type: typeof t === "string" ? t : isObj(s["properties"]) ? "object" : "string", nullable };
  };
  const scalar = (s: Record<string, Json>, type: string): { declared: string; logical: string } => {
    const fmt = typeof s["format"] === "string" ? s["format"] : "";
    if (type === "integer") return { declared: "integer", logical: "Integer" };
    if (type === "number") return { declared: "number", logical: typeof s["multipleOf"] === "number" && s["multipleOf"] === 0.01 ? "Decimal(18,2)" : "Float" };
    if (type === "boolean") return { declared: "boolean", logical: "Boolean" };
    if (fmt === "date") return { declared: "string (date)", logical: "Date" };
    if (fmt === "date-time") return { declared: "string (date-time)", logical: "Timestamp" };
    if (fmt === "time") return { declared: "string (time)", logical: "Time" };
    if (fmt === "uuid") return { declared: "string (uuid)", logical: "UUID" };
    const max = typeof s["maxLength"] === "number" ? s["maxLength"] : null;
    if (Array.isArray(s["enum"])) {
      const len = Math.max(1, ...s["enum"].map((x) => String(x).length));
      return { declared: `string enum`, logical: `String(${max ?? len})` };
    }
    return { declared: max ? `string(${max})` : "string", logical: max ? `String(${max})` : "Text" };
  };

  const table = (s: Record<string, Json>, key: string, name: string, parent: ReadTable | null, path: string): ReadTable => {
    const t: ReadTable = {
      key,
      name,
      schemaName: null,
      path,
      parentKey: parent?.key ?? null,
      definition: typeof s["description"] === "string" ? s["description"] : "",
      structure: "stated",
      rowCount: null,
      fields: [],
      keys: [],
    };
    tables.push(t);
    addProps(t, s, "", new Set());
    const keyField = t.fields.find((f) => f.key === "id") ?? t.fields.find((f) => f.key === `${singular(name).toLowerCase()}_id`);
    if (keyField && !keyField.nullable) {
      keyField.isKey = true;
      keyField.confidence = 0.7;
      keyField.confidenceNote = "Declared in the JSON Schema; the schema does not name a key, this one is named like one";
      t.keys.push({ kind: "primary", name: null, fields: [keyField.key] });
    }
    return t;
  };
  const addProps = (t: ReadTable, s: Record<string, Json>, prefix: string, seen: Set<string>) => {
    const props = isObj(s["properties"]) ? s["properties"] : {};
    const required = Array.isArray(s["required"]) ? s["required"].map(String) : [];
    for (const [k, raw] of Object.entries(props)) {
      const p = resolve(raw, new Set(seen));
      if (!p) continue;
      const { type, nullable } = typeOf(p);
      const name = `${prefix}${k}`;
      if (type === "array") {
        const items = resolve(p["items"] ?? {}, new Set(seen)) ?? {};
        const it = typeOf(items);
        const ckey = `${t.key}.${name}`.toLowerCase();
        if (it.type === "object") table(items, ckey, childName(t.name, name), t, `${t.path}.${name}`);
        else {
          const ct: ReadTable = { key: ckey, name: childName(t.name, name), schemaName: null, path: `${t.path}.${name}`, parentKey: t.key, definition: "", structure: "stated", rowCount: null, fields: [], keys: [] };
          const sc = scalar(items, it.type);
          ct.fields.push(declaredField({ key: "value", name: "value", ordinal: 0, type: sc.declared, logicalType: sc.logical, nullable: false, isKey: false, note: "Declared in the JSON Schema" }));
          tables.push(ct);
        }
      } else if (type === "object") {
        addProps(t, p, `${name}_`, seen);
      } else {
        const sc = scalar(p, type);
        t.fields.push(
          declaredField({
            key: name.toLowerCase(),
            name,
            ordinal: t.fields.length,
            type: sc.declared,
            logicalType: sc.logical,
            nullable: nullable || !required.includes(k),
            isKey: false,
            definition: typeof p["description"] === "string" ? p["description"] : "",
            note: "Declared in the JSON Schema",
          }),
        );
      }
    }
  };

  const r = resolve(root, new Set()) ?? root;
  const title = typeof root["title"] === "string" ? cleanName(root["title"]) : base;
  if (typeOf(r).type === "array") {
    const items = resolve(r["items"] ?? {}, new Set()) ?? {};
    table(items, title.toLowerCase(), title, null, title);
  } else table(r, title.toLowerCase(), title, null, title);
  const unused: ReadField[] = [];
  void unused;
  return { tables, links: nestedLinks(tables, "schema") };
}
