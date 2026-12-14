/**
 * Zones (Data lake: raw / curated) and layers (Lakehouse: raw / cleaned / serving) of lake-style logical designs.
 * A table carries its zone in `options.zone`. Kept free of database imports so lint and the design view can use it.
 */

export type ZoneDef = { id: string; label: string; definition: string };

export const DATALAKE_ZONES: ZoneDef[] = [
  { id: "raw", label: "Raw zone", definition: "Datasets landed as-is from the sources: same fields, loose types, schema applied on read." },
  { id: "curated", label: "Curated zone", definition: "Cleaned, typed and partitioned datasets that consumers read, built from the raw zone." },
];

export const LAKEHOUSE_ZONES: ZoneDef[] = [
  { id: "raw", label: "Raw", definition: "Source data landed as-is, append-only, with ingestion columns." },
  { id: "cleaned", label: "Cleaned", definition: "Typed, deduplicated and conformed tables merged on their merge keys, with the history they keep." },
  { id: "serving", label: "Serving", definition: "Tables shaped for their consumers (reports, analyses, data products) from the demand." },
];

/** The zones of a style (empty for styles without zones). */
export function zonesOf(style: string | null | undefined): ZoneDef[] {
  return style === "datalake" ? DATALAKE_ZONES : style === "lakehouse" ? LAKEHOUSE_ZONES : [];
}

/** Read a zone the way people write it (bronze, landing, gold...) as one of the style's zones; null when unknown. */
export function normalizeZone(style: string | null | undefined, v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!s) return null;
  if (style === "datalake") {
    if (["raw", "landing", "bronze", "ingest", "ingestion"].includes(s)) return "raw";
    if (["curated", "cleaned", "clean", "conformed", "silver", "gold", "serving", "refined", "trusted"].includes(s)) return "curated";
    return null;
  }
  if (style === "lakehouse") {
    if (["raw", "landing", "bronze", "ingest", "ingestion"].includes(s)) return "raw";
    if (["cleaned", "clean", "conformed", "silver", "curated", "refined", "trusted"].includes(s)) return "cleaned";
    if (["serving", "gold", "consumption", "presentation", "mart"].includes(s)) return "serving";
    return null;
  }
  return null;
}

/** Split a comma-separated column list (merge keys, partition columns). Expressions like `month(order_date)` give `order_date`. */
export function columnList(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(s);
      return (m ? m[1]! : s).replace(/["`\[\]]/g, "").split(/\s+/)[0]!;
    });
}
