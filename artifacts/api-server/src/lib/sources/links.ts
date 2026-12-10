import { singular } from "./records";

/** What the suggester needs to know about a table. */
export type LinkTable = {
  id: number;
  name: string;
  fileId: number;
  primary: number[]; // field ids of the primary key
  fields: LinkField[];
};
export type LinkField = { id: number; name: string; logicalType: string; isKey: boolean; valueHashes: string[] };

export type LinkSuggestion = {
  childTableId: number;
  parentTableId: number;
  childFieldIds: number[];
  parentFieldIds: number[];
  score: number;
  evidence: string[];
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function typeGroup(logical: string): string {
  const l = logical.toLowerCase();
  if (/^(integer|bigint|smallint)/.test(l) || /^decimal\(\d+,0\)/.test(l)) return "integer";
  if (/^(decimal|float)/.test(l)) return "number";
  if (/^(string|text|char)/.test(l)) return "text";
  if (/^uuid/.test(l)) return "uuid";
  if (/^(date|timestamp)/.test(l)) return "date";
  return l;
}

/** The entity a field name refers to: customer_id → customer, CustomerID → customer, cust_no → cust. */
function referent(fieldName: string): string | null {
  const m = fieldName.match(/^(.+?)[_ ]?(id|key|code|no|num|number|ref)$/i);
  if (!m || !m[1]) return null;
  return norm(m[1]);
}

/**
 * Suggest links between source tables from field names (orders.customer_id → customers.id), whether the types agree,
 * and how many child values appear among the parent's values (when sample values are kept).
 */
export function suggestLinks(tables: LinkTable[]): LinkSuggestion[] {
  const out: LinkSuggestion[] = [];
  for (const child of tables) {
    for (const f of child.fields) {
      const ref = referent(f.name);
      for (const parent of tables) {
        if (parent.id === child.id || parent.primary.length !== 1) continue;
        const pk = parent.fields.find((x) => x.id === parent.primary[0]);
        if (!pk) continue;
        // a table's own key is not a reference to another table with the same key name
        if (child.primary.length === 1 && child.primary[0] === f.id && norm(f.name) === norm(pk.name)) continue;
        const pName = norm(singular(parent.name));
        const pNamePlural = norm(parent.name);
        const evidence: string[] = [];
        let score = 0;
        if (norm(f.name) === norm(pk.name) && norm(pk.name) !== "id") {
          score = 0.55;
          evidence.push(`${child.name}.${f.name} has the same name as the key ${parent.name}.${pk.name}`);
        } else if (ref && (ref === pName || ref === pNamePlural) && (/^(id|key|code|no|num|number|uuid|guid)$/.test(norm(pk.name)) || norm(pk.name).startsWith(pName))) {
          score = 0.5;
          evidence.push(`${child.name}.${f.name} is named after ${parent.name}, whose key is ${pk.name}`);
        } else continue;

        const tg = typeGroup(f.logicalType);
        const pg = typeGroup(pk.logicalType);
        if (tg !== pg) continue; // the values could not match
        score += 0.15;
        evidence.push(`Both are ${pk.logicalType === f.logicalType ? pk.logicalType : `${tg} types (${f.logicalType}, ${pk.logicalType})`}`);

        if (f.valueHashes.length && pk.valueHashes.length) {
          const parentSet = new Set(pk.valueHashes);
          const hits = f.valueHashes.filter((h) => parentSet.has(h)).length;
          const share = hits / f.valueHashes.length;
          if (hits === 0 && f.valueHashes.length >= 3) continue; // names agree but none of the values do
          score += 0.3 * share;
          evidence.push(`${hits} of ${f.valueHashes.length} distinct values read in ${child.name}.${f.name} appear in ${parent.name}.${pk.name}`);
        } else evidence.push("No sample values to compare, so this rests on the names alone");
        if (child.fileId !== parent.fileId) evidence.push("The tables come from different source files");
        out.push({
          childTableId: child.id,
          parentTableId: parent.id,
          childFieldIds: [f.id],
          parentFieldIds: [pk.id],
          score: Math.round(Math.min(1, score) * 100) / 100,
          evidence,
        });
      }
    }
  }
  // one suggestion per child field: the best-scoring parent
  const best = new Map<number, LinkSuggestion>();
  for (const s of out) {
    const k = s.childFieldIds[0]!;
    const cur = best.get(k);
    if (!cur || s.score > cur.score) best.set(k, s);
  }
  return [...best.values()];
}
