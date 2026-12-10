import sax from "sax";
import { cleanName, declaredField, yieldNow } from "./infer";
import { RecordType, childName, nestedLinks, singular } from "./records";
import { Problems, type ReadResult, type ReadTable } from "./types";

const local = (n: string) => n.replace(/^.*:/, "");
const isNsAttr = (n: string) => n === "xmlns" || n.startsWith("xmlns:") || /^xsi:/.test(n);

type PathInfo = {
  path: string;
  name: string;
  parent: string | null;
  count: number;
  maxRepeat: number;
  hasText: boolean;
  attrs: Set<string>;
  children: string[];
};

type Role = "record" | "container" | "wrapper" | "flatten" | "leaf" | "multileaf";

function saxParse(
  text: string,
  problems: Problems | null,
  handlers: {
    open: (name: string, attrs: Record<string, string>) => void;
    close: (name: string) => void;
    text: (t: string) => void;
  },
  quietAtEnd: boolean,
) {
  const p = sax.parser(true, { trim: false, normalize: false, position: true });
  let ended = false;
  p.onerror = (e) => {
    if (!(quietAtEnd && ended) && problems) problems.add(`line ${p.line + 1}, column ${p.column + 1}`, `Not well-formed XML: ${e.message.split("\n")[0]}`);
    (p as unknown as { error: unknown }).error = null;
    p.resume();
  };
  p.onopentag = (n) => {
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(n.attributes)) attrs[k] = typeof v === "string" ? v : v.value;
    handlers.open(n.name, attrs);
  };
  p.onclosetag = (n) => handlers.close(n);
  p.ontext = (t) => handlers.text(t);
  p.oncdata = (t) => handlers.text(t);
  p.write(text);
  ended = true;
  p.close();
}

/** First pass: the shape of the document, per element path. */
function shape(text: string, problems: Problems, truncated: boolean) {
  const infos = new Map<string, PathInfo>();
  const stack: { path: string; counts: Map<string, number> }[] = [];
  saxParse(
    text,
    problems,
    {
      open(name, attrs) {
        const parent = stack[stack.length - 1] ?? null;
        const path = parent ? `${parent.path}/${local(name)}` : local(name);
        let info = infos.get(path);
        if (!info) {
          info = { path, name: local(name), parent: parent?.path ?? null, count: 0, maxRepeat: 0, hasText: false, attrs: new Set(), children: [] };
          infos.set(path, info);
          if (parent) infos.get(parent.path)!.children.push(path);
        }
        info.count++;
        for (const a of Object.keys(attrs)) if (!isNsAttr(a)) info.attrs.add(local(a));
        if (parent) {
          const n = (parent.counts.get(path) ?? 0) + 1;
          parent.counts.set(path, n);
          if (n > info.maxRepeat) info.maxRepeat = n;
        } else info.maxRepeat = 1;
        stack.push({ path, counts: new Map() });
      },
      close() {
        stack.pop();
      },
      text(t) {
        if (t.trim() && stack.length) infos.get(stack[stack.length - 1]!.path)!.hasText = true;
      },
    },
    truncated,
  );
  return infos;
}

function roles(infos: Map<string, PathInfo>): Map<string, Role> {
  const out = new Map<string, Role>();
  const complex = (i: PathInfo) => i.children.length > 0 || i.attrs.size > 0;
  for (const i of infos.values()) {
    if (!i.parent) {
      const leafKids = i.children.some((c) => !complex(infos.get(c)!) && infos.get(c)!.maxRepeat <= 1);
      out.set(i.path, leafKids || i.attrs.size ? "record" : "container");
      continue;
    }
    const parentRole = out.get(i.parent);
    if (complex(i)) {
      if (i.maxRepeat > 1 || parentRole === "container") out.set(i.path, "record");
      else if (!i.attrs.size && !i.hasText && i.children.length === 1 && infos.get(i.children[0]!)!.maxRepeat > 1 && complex(infos.get(i.children[0]!)!))
        out.set(i.path, "wrapper");
      else out.set(i.path, "flatten");
    } else out.set(i.path, i.maxRepeat > 1 ? "multileaf" : "leaf");
  }
  return out;
}

export async function readXmlText(text: string, fileName: string, keepSamples: boolean, bytesRead: number, bytesTotal: number): Promise<ReadResult> {
  const problems = new Problems();
  const truncated = bytesRead < bytesTotal;
  const head = text.slice(0, 4000);
  const base = { kind: "xml" as const, bytesRead, bytesTotal };
  if (/<([\w-]+:)?schema[\s>]/.test(head) && /XMLSchema/.test(head)) {
    const tables = readXsd(text, problems);
    return { ...base, format: "XSD", structure: "stated", tables, links: nestedLinks(tables, "schema"), problems: problems.list, problemCount: problems.count, rowsRead: 0 };
  }
  const infos = shape(text, problems, truncated);
  await yieldNow();
  const role = roles(infos);
  const types = new Map<string, RecordType>();
  const usedNames = new Set<string>();
  const nameFor = (n: string) => {
    let x = n;
    let i = 2;
    while (usedNames.has(x.toLowerCase())) x = `${n}_${i++}`;
    usedNames.add(x.toLowerCase());
    return x;
  };

  type Frame = { path: string; role: Role; rt: RecordType | null; prefix: string; text: string; profile: boolean };
  const stack: Frame[] = [];
  let records = 0;
  const noProblems = null; // the first pass already reported every parse problem
  saxParse(
    text,
    noProblems,
    {
      open(name, attrs) {
        const parent = stack[stack.length - 1] ?? null;
        const path = parent ? `${parent.path}/${local(name)}` : local(name);
        const r = role.get(path) ?? "leaf";
        let rt = parent?.rt ?? null;
        let prefix = parent?.prefix ?? "";
        let profile = parent?.profile ?? true;
        if (r === "record" || r === "multileaf") {
          let t = types.get(path);
          if (!t) {
            const nm = rt ? childName(rt.name, local(name)) : cleanName(local(name));
            t = new RecordType(path.toLowerCase(), nameFor(nm), rt, path);
            types.set(path, t);
          }
          rt = t;
          prefix = "";
          profile = t.begin();
          records++;
        } else if (r === "flatten") prefix = `${prefix}${local(name)}_`;
        if (rt && profile) {
          for (const [a, v] of Object.entries(attrs)) {
            if (isNsAttr(a)) continue;
            rt.field(r === "leaf" ? `${prefix}${local(name)}_${local(a)}` : `${prefix}${local(a)}`)?.add(v);
          }
        }
        stack.push({ path, role: r, rt, prefix, text: "", profile });
      },
      close() {
        const f = stack.pop();
        if (!f || !f.rt || !f.profile) return;
        const v = f.text.trim();
        if (f.role === "leaf") f.rt.field(`${f.prefix}${local(f.path.split("/").pop()!)}`)?.add(v);
        else if (f.role === "multileaf") f.rt.field("value")?.add(v);
        else if (f.role === "flatten" && v) f.rt.field(f.prefix.replace(/_$/, ""))?.add(v);
      },
      text(t) {
        const f = stack[stack.length - 1];
        if (f && (f.role === "leaf" || f.role === "multileaf" || f.role === "flatten")) f.text += t;
      },
    },
    true,
  );
  const tables = [...types.values()].map((t) => t.finish(keepSamples));
  return {
    ...base,
    format: "XML",
    structure: "inferred",
    tables,
    links: nestedLinks(tables, "document"),
    problems: problems.list,
    problemCount: problems.count,
    rowsRead: records,
  };
}

// ---------- XSD ----------

type Node = { name: string; attrs: Record<string, string>; children: Node[] };

function dom(text: string, problems: Problems): Node | null {
  const root: Node = { name: "#root", attrs: {}, children: [] };
  const stack: Node[] = [root];
  saxParse(
    text,
    problems,
    {
      open(name, attrs) {
        const n: Node = { name: local(name), attrs, children: [] };
        stack[stack.length - 1]!.children.push(n);
        stack.push(n);
      },
      close() {
        stack.pop();
      },
      text() {},
    },
    false,
  );
  return root.children[0] ?? null;
}

function readXsd(text: string, problems: Problems): ReadTable[] {
  const schema = dom(text, problems);
  if (!schema) return [];
  const kids = (n: Node, name?: string) => n.children.filter((c) => !name || c.name === name);
  const complexTypes = new Map(kids(schema, "complexType").map((c) => [c.attrs["name"] ?? "", c]));
  const simpleTypes = new Map(kids(schema, "simpleType").map((c) => [c.attrs["name"] ?? "", c]));
  const globals = new Map(kids(schema, "element").map((c) => [c.attrs["name"] ?? "", c]));
  const tables: ReadTable[] = [];
  const usedNames = new Set<string>();
  const nameFor = (n: string) => {
    let x = n;
    let i = 2;
    while (usedNames.has(x.toLowerCase())) x = `${n}_${i++}`;
    usedNames.add(x.toLowerCase());
    return x;
  };

  const simple = (typeName: string | undefined, inline: Node | undefined): { declared: string; logical: string; isId: boolean } => {
    let base = typeName ? local(typeName) : "string";
    const facets: Record<string, string> = {};
    let st = inline ?? (typeName ? simpleTypes.get(local(typeName)) : undefined);
    let guard = 0;
    while (st && guard++ < 5) {
      const r = kids(st, "restriction")[0];
      if (!r) break;
      for (const f of r.children) if (f.attrs["value"] !== undefined && !(f.name in facets)) facets[f.name] = f.attrs["value"]!;
      if (kids(r, "enumeration").length) facets["enumMax"] = String(Math.max(...kids(r, "enumeration").map((e) => (e.attrs["value"] ?? "").length)));
      base = local(r.attrs["base"] ?? "string");
      st = simpleTypes.get(base);
    }
    const len = facets["maxLength"] ?? facets["length"] ?? facets["enumMax"];
    const declared = typeName ? local(typeName) : base;
    switch (base) {
      case "int":
      case "integer":
      case "short":
      case "byte":
      case "positiveInteger":
      case "nonNegativeInteger":
      case "unsignedInt":
      case "unsignedShort":
        return { declared, logical: "Integer", isId: false };
      case "long":
      case "unsignedLong":
        return { declared, logical: "BigInt", isId: false };
      case "decimal": {
        const p = facets["totalDigits"];
        const s = facets["fractionDigits"] ?? "0";
        return { declared, logical: p ? `Decimal(${p},${s})` : "Decimal(18,2)", isId: false };
      }
      case "float":
      case "double":
        return { declared, logical: "Float", isId: false };
      case "boolean":
        return { declared, logical: "Boolean", isId: false };
      case "date":
        return { declared, logical: "Date", isId: false };
      case "dateTime":
        return { declared, logical: "Timestamp", isId: false };
      case "time":
        return { declared, logical: "Time", isId: false };
      case "ID":
        return { declared, logical: len ? `String(${len})` : "String(50)", isId: true };
      default:
        return { declared, logical: len ? `String(${len})` : "Text", isId: false };
    }
  };

  /** The element children and attributes of a complex type, following extension bases. */
  const contentOf = (ct: Node, depth = 0): { elements: Node[]; attributes: Node[] } => {
    const elements: Node[] = [];
    const attributes: Node[] = [];
    const visit = (n: Node) => {
      for (const c of n.children) {
        if (c.name === "element") elements.push(c);
        else if (c.name === "attribute") attributes.push(c);
        else if (c.name === "extension" && depth < 5) {
          const b = complexTypes.get(local(c.attrs["base"] ?? ""));
          if (b) {
            const inner = contentOf(b, depth + 1);
            elements.push(...inner.elements);
            attributes.push(...inner.attributes);
          }
          visit(c);
        } else if (["sequence", "all", "choice", "complexContent", "simpleContent", "group"].includes(c.name)) visit(c);
      }
    };
    visit(ct);
    return { elements, attributes };
  };
  const resolveEl = (el: Node): Node => (el.attrs["ref"] ? (globals.get(local(el.attrs["ref"])) ?? el) : el);
  const complexOf = (el: Node): Node | null => kids(el, "complexType")[0] ?? (el.attrs["type"] ? (complexTypes.get(local(el.attrs["type"])) ?? null) : null);
  const repeats = (el: Node) => {
    const m = el.attrs["maxOccurs"];
    return m === "unbounded" || (m !== undefined && Number(m) > 1);
  };
  const optional = (el: Node) => el.attrs["minOccurs"] === "0" || el.attrs["nillable"] === "true";

  const addFields = (t: ReadTable, ct: Node, prefix: string, seen: Set<Node>, parentOptional: boolean) => {
    if (seen.has(ct)) return;
    const nextSeen = new Set(seen).add(ct);
    const { elements, attributes } = contentOf(ct);
    for (const a of attributes) {
      const name = `${prefix}${a.attrs["name"] ?? local(a.attrs["ref"] ?? "attr")}`;
      const s = simple(a.attrs["type"], kids(a, "simpleType")[0]);
      t.fields.push(declaredField({ key: name.toLowerCase(), name, ordinal: t.fields.length, type: s.declared, logicalType: s.logical, nullable: parentOptional || a.attrs["use"] !== "required", isKey: s.isId, note: "Declared in the XSD (attribute)" }));
    }
    for (const raw of elements) {
      const el = resolveEl(raw);
      const nm = el.attrs["name"] ?? "element";
      const ct2 = complexOf(el);
      const rep = repeats(raw);
      if (ct2) {
        if (rep) table(el, ct2, t, nextSeen);
        else {
          const inner = contentOf(ct2);
          if (!inner.attributes.length && inner.elements.length === 1 && repeats(inner.elements[0]!) && complexOf(resolveEl(inner.elements[0]!))) {
            // wrapper element such as <Lines><Line maxOccurs="unbounded"/></Lines>
            const w = resolveEl(inner.elements[0]!);
            table(w, complexOf(w)!, t, nextSeen);
          } else addFields(t, ct2, `${prefix}${nm}_`, nextSeen, parentOptional || optional(raw));
        }
      } else if (rep) {
        const s = simple(el.attrs["type"], kids(el, "simpleType")[0]);
        tables.push({
          key: `${t.key}/${nm}`.toLowerCase(),
          name: nameFor(childName(t.name, nm)),
          schemaName: null,
          path: `${t.path}/${nm}`,
          parentKey: t.key,
          definition: "",
          structure: "stated",
          rowCount: null,
          fields: [declaredField({ key: "value", name: "value", ordinal: 0, type: s.declared, logicalType: s.logical, nullable: false, isKey: false, note: "Declared in the XSD" })],
          keys: [],
        });
      } else {
        const s = simple(el.attrs["type"], kids(el, "simpleType")[0]);
        const name = `${prefix}${nm}`;
        t.fields.push(declaredField({ key: name.toLowerCase(), name, ordinal: t.fields.length, type: s.declared, logicalType: s.logical, nullable: parentOptional || optional(raw), isKey: s.isId, note: "Declared in the XSD" }));
      }
    }
  };

  const table = (el: Node, ct: Node, parent: ReadTable | null, seen: Set<Node>) => {
    const nm = el.attrs["name"] ?? "record";
    const path = parent ? `${parent.path}/${nm}` : nm;
    const t: ReadTable = {
      key: path.toLowerCase(),
      name: nameFor(parent ? childName(parent.name, nm) : cleanName(nm)),
      schemaName: null,
      path,
      parentKey: parent?.key ?? null,
      definition: "",
      structure: "stated",
      rowCount: null,
      fields: [],
      keys: [],
    };
    tables.push(t);
    addFields(t, ct, "", seen, false);
    let key = t.fields.find((f) => f.isKey);
    if (!key) {
      key = t.fields.find((f) => !f.nullable && (f.key === "id" || f.key === `${singular(nm).toLowerCase()}id` || f.key === `${singular(nm).toLowerCase()}_id`));
      if (key) {
        key.isKey = true;
        key.confidence = 0.7;
        key.confidenceNote = "Declared in the XSD; the schema does not name a key, this one is named like one";
      }
    }
    for (const f of t.fields) if (f.isKey && f !== key) f.isKey = false;
    if (key) t.keys.push({ kind: "primary", name: null, fields: [key.key] });
  };

  // the document root: a container when it only wraps repeating records
  for (const el of globals.values()) {
    const ct = complexOf(el);
    if (!ct) continue;
    const referenced = [...globals.values()].some((g) => g !== el && JSON.stringify(dumpRefs(g)).includes(`"${el.attrs["name"]}"`));
    if (referenced) continue;
    const { elements, attributes } = contentOf(ct);
    const isContainer = !attributes.length && elements.length > 0 && elements.every((e) => complexOf(resolveEl(e)));
    if (isContainer) for (const e of elements) table(resolveEl(e), complexOf(resolveEl(e))!, null, new Set());
    else table(el, ct, null, new Set());
  }
  if (!tables.length) problems.add("whole schema", "The schema declares no elements with content");
  return tables;
}

function dumpRefs(n: Node): string[] {
  const out: string[] = [];
  const v = (x: Node) => {
    if (x.attrs["ref"]) out.push(local(x.attrs["ref"]));
    x.children.forEach(v);
  };
  v(n);
  return out;
}
