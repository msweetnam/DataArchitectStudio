import type { SourceKey } from "@workspace/db";
import { FieldProfiler, cleanName } from "./infer";
import { keysFromFields } from "./csv";
import { PROFILE_ROWS, type ReadLink, type ReadTable } from "./types";

export function singular(s: string): string {
  if (/ies$/i.test(s)) return s.slice(0, -3) + "y";
  if (/(ss|us|is)$/i.test(s)) return s;
  if (/(xes|ches|shes|sses)$/i.test(s)) return s.slice(0, -2);
  if (/s$/i.test(s)) return s.slice(0, -1);
  return s;
}

/** Name for a record type nested under another: "lines" under "orders" becomes "order_lines". */
export function childName(parent: string, prop: string): string {
  const p = singular(parent).toLowerCase();
  const c = cleanName(prop);
  return c.toLowerCase().startsWith(p) ? c : `${singular(parent)}_${c}`;
}

/** A record type worked out from nested data (JSON or XML), profiled as records arrive. */
export class RecordType {
  count = 0;
  private fields = new Map<string, FieldProfiler>();
  private order = 0;
  constructor(
    readonly key: string,
    readonly name: string,
    readonly parent: RecordType | null,
    readonly path: string,
  ) {}

  field(name: string): FieldProfiler | null {
    if (this.count > PROFILE_ROWS) return null;
    const k = name.toLowerCase();
    let f = this.fields.get(k);
    if (!f) {
      f = new FieldProfiler(name, this.order++);
      this.fields.set(k, f);
    }
    return f;
  }

  /** Count a record; returns false once past the profiling limit (the record is counted, not profiled). */
  begin(): boolean {
    this.count++;
    return this.count <= PROFILE_ROWS;
  }

  finish(keepSamples: boolean): ReadTable {
    const profiled = Math.min(this.count, PROFILE_ROWS);
    const list = [...this.fields.entries()].sort((a, b) => a[1].firstSeen - b[1].firstSeen);
    const fields = list.map(([k, f], i) => {
      f.addMissing(profiled - f.values - f.empty);
      return f.finish({ keepSamples, ordinal: i, isFirst: i === 0 && k !== "value", key: k, name: f.name });
    });
    return {
      key: this.key,
      name: this.name,
      schemaName: null,
      path: this.path,
      parentKey: this.parent?.key ?? null,
      definition: "",
      structure: "inferred",
      rowCount: this.count,
      fields,
      keys: keysFromFields(fields),
    };
  }
}

/** Nested links from each child record type to its parent, using the parent's key and a same-named child field. */
export function nestedLinks(tables: ReadTable[], what: string): ReadLink[] {
  const byKey = new Map(tables.map((t) => [t.key, t]));
  const links: ReadLink[] = [];
  for (const t of tables) {
    if (!t.parentKey) continue;
    const p = byKey.get(t.parentKey);
    if (!p) continue;
    const pk: SourceKey | undefined = p.keys.find((k) => k.kind === "primary");
    const parentFields = pk?.fields ?? [];
    // the child usually does not repeat the parent's key; when it does (order_id in a line), use it
    const childFields: string[] = [];
    for (const f of parentFields) {
      const names = [f, `${singular(p.name).toLowerCase()}_${f}`, `${singular(p.name).toLowerCase()}${f}`];
      const c = t.fields.find((x) => names.includes(x.key));
      if (c) childFields.push(c.key);
    }
    links.push({
      childTable: t.key,
      parentTable: p.key,
      childFields: childFields.length === parentFields.length ? childFields : [],
      parentFields,
      origin: "nested",
      evidence: `Each ${singular(p.name)} holds its ${t.name} in the ${what}`,
    });
  }
  return links;
}
