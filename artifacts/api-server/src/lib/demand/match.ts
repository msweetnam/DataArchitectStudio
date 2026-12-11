/** Name matching between what demand files say and what sources hold. */

/** snake_case, lower case, no quotes or brackets: "Sales Amount" / "SalesAmount" / "[sales_amount]" → "sales_amount". */
export function snake(s: string): string {
  return s
    .replace(/[`"[\]]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function singular(w: string): string {
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + "y";
  if (/(ss|us|is)$/.test(w)) return w;
  if (/(xes|ches|shes|sses)$/.test(w)) return w.slice(0, -2);
  if (/s$/.test(w) && w.length > 3) return w.slice(0, -1);
  return w;
}

/** Canonical form for "differs a little": case, separators and a plural on the last word do not count. */
export function canon(s: string): string {
  const parts = snake(s).split("_").filter(Boolean);
  if (!parts.length) return "";
  parts[parts.length - 1] = singular(parts[parts.length - 1]!);
  return parts.join("");
}

/** Plain lower-case form: only quoting and case do not count. */
export const plain = (s: string) => s.replace(/[`"[\]]/g, "").trim().toLowerCase();

/** Say how two names differ, for the note on a close match. */
export function differences(asNamed: { schema: string | null; table: string | null; column: string }, found: { schema: string | null; table: string; column: string }): string[] {
  const out: string[] = [];
  if (asNamed.schema && plain(asNamed.schema) !== plain(found.schema ?? "")) out.push(found.schema ? `schema ${asNamed.schema} vs ${found.schema}` : `schema prefix ${asNamed.schema} not in the source`);
  const word = (a: string, b: string, what: string) => {
    if (plain(a) === plain(b)) return;
    if (snake(a) === snake(b)) out.push(`${what} ${a} vs ${b} (case or separators)`);
    else if (canon(a) === canon(b)) out.push(`${what} ${a} vs ${b} (plural or spacing)`);
    else out.push(`${what} ${a} vs ${b}`);
  };
  if (asNamed.table) word(asNamed.table, found.table, "table");
  word(asNamed.column, found.column, "field");
  return out;
}

export const label = (r: { schema?: string | null; table: string | null; column: string }) => [r.schema, r.table, r.column].filter(Boolean).join(".");
