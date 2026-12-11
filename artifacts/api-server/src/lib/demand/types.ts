import type { SourceProblem } from "@workspace/db";

/** How a demand file uses a field; drives the type of a field built from demand. */
export type FieldUsage = "aggregate-number" | "count" | "date" | "string" | "number" | "join" | "group" | "select";

/** A field as a demand file names it. */
export type FieldRef = {
  schema: string | null;
  table: string | null;
  column: string;
  usage: FieldUsage;
};

export type DemandKind = "measure" | "attribute" | "filter" | "grain" | "join" | "kpi";

/** One thing a demand file asks for, as read from the file. */
export type RawItem = {
  kind: DemandKind;
  name: string;
  /** measure: sum | avg | count | count_distinct | min | max | calculated */
  aggregation?: string | null;
  calculation?: string;
  /** grain level, or the date part an attribute is taken at */
  level?: string | null;
  /** attribute: group | filter | slicer | column; filter: the condition */
  role?: string | null;
  detail?: string;
  /** For a join: exactly two, left then right. */
  fields: FieldRef[];
  place: string;
  text: string;
};

export type DemandFileKind = "sql" | "report" | "bi" | "document";

export type DemandReadResult = {
  kind: DemandFileKind;
  format: string | null;
  readBy: "parsed" | "ai";
  summary: string;
  items: RawItem[];
  problems: SourceProblem[];
  problemCount: number;
  bytesTotal: number;
};

/** Largest demand file the app reads. */
export const DEMAND_LIMIT = 40 * 1024 * 1024;

export const GRAIN_LEVELS = ["year", "quarter", "month", "week", "day", "hour"] as const;
