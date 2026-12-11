import JSZip from "jszip";
import sax from "sax";
import { Problems } from "../sources/types";
import type { DemandReadResult, FieldRef, RawItem } from "./types";

// ---------- a small XML tree ----------

export type XNode = { name: string; attrs: Record<string, string>; children: XNode[] };

export function parseXmlTree(text: string): XNode {
  const root: XNode = { name: "#root", attrs: {}, children: [] };
  const stack: XNode[] = [root];
  const p = sax.parser(true, { trim: false });
  p.onopentag = (t) => {
    const n: XNode = { name: t.name, attrs: t.attributes as Record<string, string>, children: [] };
    stack[stack.length - 1]!.children.push(n);
    stack.push(n);
  };
  p.onclosetag = () => void stack.pop();
  p.ontext = (t) => {
    if (!t.trim()) return;
    stack[stack.length - 1]!.children.push({ name: "#text", attrs: { value: t }, children: [] });
  };
  p.onerror = () => {
    p.error = null as unknown as Error;
    p.resume();
  };
  p.write(text).close();
  return root;
}
const all = (n: XNode, name: string): XNode[] => {
  const out: XNode[] = [];
  const go = (x: XNode) => {
    for (const c of x.children) {
      if (c.name === name) out.push(c);
      go(c);
    }
  };
  go(n);
  return out;
};
const child = (n: XNode, name: string) => n.children.find((c) => c.name === name);
const textOf = (n: XNode | undefined): string => (n ? n.children.map((c) => (c.name === "#text" ? c.attrs["value"] : textOf(c))).join("") : "");
const unbracket = (s: string) => s.replace(/^\[|\]$/g, "");

const LEVEL_PREFIX: Record<string, string> = { yr: "year", qr: "quarter", mn: "month", tmn: "month", wk: "week", tdy: "day", dy: "day", md: "day", twk: "week", tqr: "quarter", tyr: "year" };
const TABLEAU_AGG: Record<string, string> = { sum: "sum", avg: "avg", cnt: "count", ctd: "count_distinct", min: "min", max: "max", med: "median" };
const DERIVATION_AGG: Record<string, string> = { Sum: "sum", Avg: "avg", Count: "count", CountD: "count_distinct", Min: "min", Max: "max", Median: "median" };

// ---------- Tableau ----------

/** Read a Tableau workbook (.twb XML, or the .twb inside a packaged .twbx). */
export function readTableau(xml: string, fileName: string): DemandReadResult {
  const problems = new Problems();
  const items: RawItem[] = [];
  const root = parseXmlTree(xml);
  const datasources = all(root, "datasource").filter((d) => d.attrs["name"] && d.attrs["name"] !== "Parameters" && (child(d, "connection") || all(d, "column").length));
  // per datasource: column local name → base field; caption → local name
  type Ds = { fields: Map<string, FieldRef & { caption: string }>; calcs: Map<string, { caption: string; formula: string; role: string }> };
  const dsMap = new Map<string, Ds>();
  for (const ds of datasources) {
    const fields = new Map<string, FieldRef & { caption: string }>();
    const relations = all(ds, "relation").filter((r) => r.attrs["type"] === "table");
    const tableOf = new Map<string, { schema: string | null; table: string }>();
    for (const r of relations) {
      const parts = (r.attrs["table"] ?? "").split("].[").map(unbracket);
      tableOf.set(r.attrs["name"] ?? "", { schema: parts.length > 1 ? parts[0]! : null, table: parts[parts.length - 1]! || (r.attrs["name"] ?? "") });
    }
    for (const m of all(ds, "metadata-record").filter((m) => m.attrs["class"] === "column")) {
      const local = unbracket(textOf(child(m, "local-name")));
      const remote = textOf(child(m, "remote-name"));
      const parent = unbracket(textOf(child(m, "parent-name")));
      const t = tableOf.get(parent) ?? { schema: null, table: parent || null };
      if (local) fields.set(local, { schema: t.schema, table: t.table, column: remote || local, usage: "select", caption: local });
    }
    const calcs = new Map<string, { caption: string; formula: string; role: string }>();
    for (const c of ds.children.filter((x) => x.name === "column")) {
      const name = unbracket(c.attrs["name"] ?? "");
      const calc = child(c, "calculation");
      if (calc?.attrs["formula"]) calcs.set(name, { caption: c.attrs["caption"] ?? name, formula: calc.attrs["formula"], role: c.attrs["role"] ?? "" });
      else if (c.attrs["caption"] && fields.has(name)) fields.get(name)!.caption = c.attrs["caption"];
    }
    dsMap.set(ds.attrs["name"]!, { fields, calcs });
    // joins
    for (const cl of all(ds, "clause").filter((c) => c.attrs["type"] === "join")) {
      for (const e of all(cl, "expression").filter((e) => e.attrs["op"] === "=")) {
        const sides = e.children.filter((x) => x.name === "expression").map((x) => x.attrs["op"] ?? "");
        if (sides.length !== 2) continue;
        const refs = sides.map((s) => {
          const [t, c] = s.split("].[").map(unbracket);
          const base = tableOf.get(t ?? "") ?? { schema: null, table: t ?? null };
          return { schema: base.schema, table: base.table, column: c ?? "", usage: "join" as const };
        });
        if (refs.every((r) => r.column)) items.push({ kind: "join", name: `${refs[0]!.table}.${refs[0]!.column} = ${refs[1]!.table}.${refs[1]!.column}`, fields: refs, place: `data source ${ds.attrs["caption"] ?? ds.attrs["name"]}`, text: sides.join(" = ") });
      }
    }
  }
  const formulaFields = (ds: Ds, formula: string, depth = 0): FieldRef[] => {
    const out: FieldRef[] = [];
    for (const m of formula.matchAll(/\[([^\]]+)\]/g)) {
      const n = m[1]!;
      const f = ds.fields.get(n) ?? [...ds.fields.values()].find((x) => x.caption === n || x.column === n);
      if (f) out.push({ schema: f.schema, table: f.table, column: f.column, usage: /\b(SUM|AVG)\s*\(\s*\[/i.test(formula) ? "aggregate-number" : "number" });
      else if (ds.calcs.has(n) && depth < 4) out.push(...formulaFields(ds, ds.calcs.get(n)!.formula, depth + 1));
    }
    return out;
  };
  const used = new Set<string>();
  for (const ws of all(root, "worksheet")) {
    const place = `worksheet ${ws.attrs["name"] ?? ""}`;
    const rowsCols = ["rows", "cols"].map((n) => textOf(all(ws, n)[0])).join(" ");
    const slices = all(ws, "slices").flatMap((s) => s.children.filter((c) => c.name === "column").map((c) => textOf(c)));
    for (const dep of all(ws, "datasource-dependencies")) {
      const ds = dsMap.get(dep.attrs["datasource"] ?? "");
      if (!ds) continue;
      for (const ci of dep.children.filter((c) => c.name === "column-instance")) {
        const col = unbracket(ci.attrs["column"] ?? "");
        const inst = unbracket(ci.attrs["name"] ?? "");
        const deriv = ci.attrs["derivation"] ?? "None";
        const prefix = inst.split(":")[0] ?? "";
        const onShelf = rowsCols.includes(`[${inst}]`);
        const isSlice = slices.some((s) => s.includes(`[${inst}]`));
        const base = ds.fields.get(col);
        const calc = ds.calcs.get(col);
        const caption = calc?.caption ?? base?.caption ?? col;
        if (!onShelf && !isSlice) continue;
        used.add(`${dep.attrs["datasource"]}|${col}`);
        const agg = DERIVATION_AGG[deriv] ?? TABLEAU_AGG[prefix];
        if (calc && (calc.role === "measure" || agg)) {
          items.push({ kind: "measure", name: caption, aggregation: agg ?? "calculated", calculation: calc.formula, fields: formulaFields(ds, calc.formula), place, text: calc.formula });
        } else if (agg && base) {
          items.push({ kind: "measure", name: caption, aggregation: agg, calculation: `${agg.toUpperCase()}([${caption}])`, fields: [{ ...base, usage: agg === "count" || agg === "count_distinct" ? "count" : "aggregate-number" }], place, text: `${deriv}([${caption}])` });
        } else if (base || calc) {
          const level = LEVEL_PREFIX[prefix] ?? null;
          const fields = base ? [{ ...base, usage: level ? ("date" as const) : ("group" as const) }] : formulaFields(ds, calc!.formula);
          items.push({ kind: "attribute", name: caption, level, role: isSlice && !onShelf ? "slicer" : "group", fields, place, text: `[${caption}]` });
          if (level && onShelf) items.push({ kind: "grain", name: level, level, fields, place, text: `${deriv}([${caption}])` });
        }
      }
      for (const f of all(ws, "filter")) {
        const ref = f.attrs["column"] ?? "";
        const inst = unbracket(ref.split("].[").pop() ?? "");
        const col = inst.split(":")[1] ?? inst;
        const base = ds.fields.get(col) ?? [...ds.fields.values()].find((x) => x.column === col);
        if (!base) continue;
        const members = all(f, "groupfilter").map((g) => g.attrs["member"]).filter(Boolean) as string[];
        const range = [f.attrs["min"] ?? textOf(child(f, "min")), f.attrs["max"] ?? textOf(child(f, "max"))].filter(Boolean);
        const cond = members.length ? `${base.caption} in (${members.join(", ")})` : range.length ? `${base.caption} between ${range.join(" and ")}` : `${base.caption} (${f.attrs["class"] ?? "filter"})`;
        items.push({ kind: "filter", name: base.caption, role: "filter", detail: cond, fields: [{ ...base, usage: members.length ? "string" : range.length ? "number" : "select" }], place, text: cond });
      }
    }
  }
  if (!all(root, "worksheet").length) problems.add("whole file", "No worksheets were found in the workbook");
  return {
    kind: "bi",
    format: "Tableau workbook",
    readBy: "parsed",
    summary: `${all(root, "worksheet").length} worksheets and ${datasources.length} data sources read from ${fileName}`,
    items,
    problems: problems.list,
    problemCount: problems.count,
    bytesTotal: Buffer.byteLength(xml),
  };
}

// ---------- Power BI ----------

type BimTable = { name: string; columns?: { name: string; sourceColumn?: string; dataType?: string; type?: string; expression?: string }[]; measures?: { name: string; expression: string | string[] }[] };
type Bim = { model?: { tables?: BimTable[]; relationships?: { fromTable: string; fromColumn: string; toTable: string; toColumn: string }[] } };

const DAX_AGG: Record<string, string> = { SUM: "sum", SUMX: "sum", AVERAGE: "avg", AVERAGEX: "avg", COUNT: "count", COUNTROWS: "count", COUNTA: "count", DISTINCTCOUNT: "count_distinct", MIN: "min", MAX: "max", MEDIAN: "median" };

function daxFields(expr: string, tables: BimTable[], measures: Map<string, string>, depth = 0): FieldRef[] {
  const out: FieldRef[] = [];
  for (const m of expr.matchAll(/(?:'([^']+)'|\b([A-Za-z_][\w]*))\s*\[([^\]]+)\]/g)) {
    const table = m[1] ?? m[2]!;
    const col = m[3]!;
    const t = tables.find((x) => x.name.toLowerCase() === table.toLowerCase());
    const c = t?.columns?.find((x) => x.name.toLowerCase() === col.toLowerCase());
    out.push({ schema: null, table, column: c?.sourceColumn ?? col, usage: /\b(SUM|SUMX|AVERAGE|AVERAGEX)\s*\(/i.test(expr) ? "aggregate-number" : "number" });
  }
  // a measure that refers to other measures: [Total Sales]
  for (const m of expr.matchAll(/(?<![\w'\]])\[([^\]]+)\]/g)) {
    const inner = measures.get(m[1]!.toLowerCase());
    if (inner && depth < 4) out.push(...daxFields(inner, tables, measures, depth + 1));
  }
  return out;
}

function readBim(bim: Bim, items: RawItem[], place: string) {
  const tables = bim.model?.tables ?? [];
  const measures = new Map<string, string>();
  for (const t of tables) for (const m of t.measures ?? []) measures.set(m.name.toLowerCase(), Array.isArray(m.expression) ? m.expression.join("\n") : m.expression);
  for (const t of tables) {
    for (const m of t.measures ?? []) {
      const expr = Array.isArray(m.expression) ? m.expression.join("\n") : m.expression;
      const fn = expr.trim().match(/^([A-Z]+)\s*\(/i)?.[1]?.toUpperCase() ?? "";
      const simple = /^[A-Z]+\s*\(\s*('[^']+'|\w+)\s*\[[^\]]+\]\s*\)$/i.test(expr.trim());
      items.push({ kind: "measure", name: m.name, aggregation: simple ? (DAX_AGG[fn] ?? "calculated") : "calculated", calculation: expr, fields: daxFields(expr, tables, measures), place: `${place}, table ${t.name}`, text: expr });
    }
  }
  for (const r of bim.model?.relationships ?? []) {
    const col = (t: string, c: string) => tables.find((x) => x.name === t)?.columns?.find((x) => x.name === c)?.sourceColumn ?? c;
    items.push({
      kind: "join",
      name: `${r.fromTable}.${r.fromColumn} = ${r.toTable}.${r.toColumn}`,
      fields: [
        { schema: null, table: r.fromTable, column: col(r.fromTable, r.fromColumn), usage: "join" },
        { schema: null, table: r.toTable, column: col(r.toTable, r.toColumn), usage: "join" },
      ],
      place: `${place}, relationships`,
      text: `'${r.fromTable}'[${r.fromColumn}] → '${r.toTable}'[${r.toColumn}]`,
    });
  }
  return tables;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const PBI_AGG: Record<number, string> = { 0: "sum", 1: "avg", 2: "count", 3: "min", 4: "max", 5: "count_distinct", 6: "median" };

function readLayout(layout: J, items: RawItem[], tables: BimTable[]) {
  const colOf = (e: J, from: Map<string, string>): FieldRef | null => {
    const c = e?.Column ?? e?.Measure ?? e?.HierarchyLevel;
    if (!c) return null;
    const src = c.Expression?.SourceRef;
    const table = src?.Entity ?? from.get(src?.Source) ?? null;
    const t = tables.find((x) => x.name === table);
    const prop = c.Property ?? c.Level ?? "";
    return { schema: null, table, column: t?.columns?.find((x) => x.name === prop)?.sourceColumn ?? prop, usage: "group" };
  };
  const filterItems = (filters: J[], place: string, from0?: Map<string, string>) => {
    for (const f of filters ?? []) {
      const from = new Map<string, string>(from0 ?? []);
      for (const x of f.filter?.From ?? []) from.set(x.Name, x.Entity);
      const ref = colOf(f.expression, from);
      if (!ref || !f.filter) continue;
      const vals = JSON.stringify(f.filter.Where ?? []).match(/"Value":"([^"]+)"/g)?.map((v) => v.slice(9, -1).replace(/^'|'$/g, "")) ?? [];
      const cond = vals.length ? `${ref.column} in (${vals.join(", ")})` : `${ref.column} (filter)`;
      items.push({ kind: "filter", name: ref.column, role: "filter", detail: cond, fields: [{ ...ref, usage: "string" }], place, text: cond });
    }
  };
  const parse = (s: unknown) => {
    try {
      return typeof s === "string" ? JSON.parse(s) : s;
    } catch {
      return null;
    }
  };
  filterItems(parse(layout.filters) ?? [], "report filters");
  for (const sec of layout.sections ?? []) {
    const page = `page ${sec.displayName ?? sec.name ?? ""}`;
    filterItems(parse(sec.filters) ?? [], `${page} filters`);
    for (const vc of sec.visualContainers ?? []) {
      const cfg = parse(vc.config);
      const sv = cfg?.singleVisual;
      if (!sv) continue;
      const place = `${page}, ${sv.visualType ?? "visual"}`;
      const q = sv.prototypeQuery;
      const from = new Map<string, string>((q?.From ?? []).map((x: J) => [x.Name, x.Entity]));
      for (const s of q?.Select ?? []) {
        if (s.Aggregation) {
          const ref = colOf(s.Aggregation.Expression, from);
          if (!ref) continue;
          const agg = PBI_AGG[s.Aggregation.Function as number] ?? "calculated";
          items.push({ kind: "measure", name: s.NativeReferenceName ?? s.Name ?? ref.column, aggregation: agg, calculation: `${agg.toUpperCase()}(${ref.table}[${ref.column}])`, fields: [{ ...ref, usage: agg.startsWith("count") ? "count" : "aggregate-number" }], place, text: s.Name ?? "" });
        } else if (s.Measure) {
          // measures are read from the data model; here only note that the visual uses it
          const ref = colOf(s, from);
          if (ref && !tables.length) items.push({ kind: "measure", name: ref.column, aggregation: "calculated", calculation: `[${ref.column}]`, fields: [], place, text: s.Name ?? "" });
        } else {
          const ref = colOf(s, from);
          if (!ref) continue;
          const level = s.HierarchyLevel ? (String(s.HierarchyLevel.Level).toLowerCase().match(/year|quarter|month|week|day/)?.[0] ?? null) : null;
          items.push({ kind: "attribute", name: ref.column, level, role: sv.visualType === "slicer" ? "slicer" : "group", fields: [{ ...ref, usage: level ? "date" : "group" }], place, text: s.Name ?? "" });
          if (level && sv.visualType !== "slicer") items.push({ kind: "grain", name: level, level, fields: [{ ...ref, usage: "date" }], place, text: s.Name ?? "" });
        }
      }
      filterItems(parse(vc.filters) ?? [], `${place} filters`, from);
    }
  }
}

const utf16 = (b: Buffer) => (b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString("utf16le") : b[1] === 0 ? b.toString("utf16le") : b.toString("utf8")).replace(/^\uFEFF/, "");

/** Read a Power BI file: .pbit (template: data model + report layout), .pbix (report layout only), or a .bim model. */
export async function readPowerBi(buf: Buffer, fileName: string): Promise<DemandReadResult> {
  const problems = new Problems();
  const items: RawItem[] = [];
  let format = "Power BI";
  let tables: BimTable[] = [];
  if (/\.bim$/i.test(fileName) || buf[0] === 0x7b) {
    format = "Power BI / Analysis Services model (.bim)";
    try {
      tables = readBim(JSON.parse(utf16(buf)) as Bim, items, "model");
    } catch (e) {
      problems.add("whole file", `The model could not be read: ${(e as Error).message}`);
    }
  } else {
    const zip = await JSZip.loadAsync(buf).catch(() => null);
    if (!zip) {
      problems.add("whole file", "The file is not a Power BI file the app can open");
    } else {
      const schema = zip.file("DataModelSchema");
      if (schema) {
        format = "Power BI template (.pbit)";
        try {
          tables = readBim(JSON.parse(utf16(await schema.async("nodebuffer"))) as Bim, items, "data model");
        } catch (e) {
          problems.add("DataModelSchema", `The data model could not be read: ${(e as Error).message}`);
        }
      } else if (zip.file("DataModel")) {
        format = "Power BI report (.pbix)";
        problems.add("DataModel", "The data model inside a .pbix is compressed, so measure formulas and relationships cannot be read. Save it as a template (.pbit) to include them.");
      }
      const layout = zip.file("Report/Layout");
      if (layout) {
        try {
          readLayout(JSON.parse(utf16(await layout.async("nodebuffer"))), items, tables);
        } catch (e) {
          problems.add("Report/Layout", `The report pages could not be read: ${(e as Error).message}`);
        }
      } else problems.add("Report/Layout", "No report pages were found");
    }
  }
  return { kind: "bi", format, readBy: "parsed", summary: `${items.length} items read from ${fileName}`, items, problems: problems.list, problemCount: problems.count, bytesTotal: buf.length };
}

/** Open a packaged Tableau workbook (.twbx) and return the .twb inside. */
export async function twbFromTwbx(buf: Buffer): Promise<string | null> {
  const zip = await JSZip.loadAsync(buf).catch(() => null);
  const f = zip && Object.values(zip.files).find((f) => /\.twb$/i.test(f.name));
  return f ? f.async("string") : null;
}
