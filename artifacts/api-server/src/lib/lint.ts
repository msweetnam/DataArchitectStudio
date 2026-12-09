import { and, eq, inArray } from "drizzle-orm";
import { db, findingsTable, domainsTable, type DiagramRow, type FindingRow } from "@workspace/db";
import { loadDiagramGraph } from "./modelStore";
import { isPgReserved, toSparkType } from "./generators";
import { layerOf, listTransformations } from "./medallion";

type Issue = {
  entityId: number | null;
  attributeId: number | null;
  severity: "info" | "warning" | "critical";
  ruleId: string;
  message: string;
  suggestion: string | null;
};

const MONEY = /(amount|price|cost|total|balance|salary|fee|revenue|tax|discount|payment|charge)/i;
const FLOATY = /^(real|float|float4|float8|double|double precision)\b/i;
const WAREHOUSE_UNSUPPORTED = /^(nvarchar|nchar|datetime$|datetime\b(?!2)|smalldatetime|datetimeoffset|money|smallmoney|text|ntext|image|xml|sql_variant|tinyint|geography|geometry|hierarchyid)/i;

export async function computeIssues(d: DiagramRow, family: string | null): Promise<Issue[]> {
  const { entities, attributes, relationships, constraints } = await loadDiagramGraph(d.id);
  const domains = new Map((await db.select().from(domainsTable).where(eq(domainsTable.modelId, d.modelId))).map((x) => [x.id, x]));
  const issues: Issue[] = [];
  const attrsById = new Map(attributes.map((a) => [a.id, a]));
  const physical = d.kind === "physical";
  const lakehouse = d.outputFormat?.startsWith("fabric-lakehouse") ?? false;
  const warehouse = d.outputFormat === "fabric-warehouse-tsql";

  for (const e of entities) {
    const cols = attributes.filter((a) => a.entityId === e.id);
    if (!cols.some((a) => a.isPrimaryKey) && e.role !== "staging") {
      issues.push({
        entityId: e.id,
        attributeId: null,
        severity: physical && family === "fabric" ? "info" : "warning",
        ruleId: "no-primary-key",
        message: `${e.name} has no primary key.`,
        suggestion:
          family === "fabric"
            ? "Declare the key (informational in Fabric) so semantic models and pipelines know the grain."
            : "Add a primary key or a surrogate identity column.",
      });
    }
    const seen = new Map<string, number>();
    for (const a of cols) {
      const k = a.name.toLowerCase();
      if (seen.has(k)) {
        issues.push({
          entityId: e.id,
          attributeId: a.id,
          severity: "critical",
          ruleId: "duplicate-column",
          message: `${e.name} has two columns named ${a.name}.`,
          suggestion: "Rename or remove one of them.",
        });
      }
      seen.set(k, a.id);

      const dom = a.domainId ? domains.get(a.domainId) : undefined;
      if (dom && !physical && dom.dataType.trim().toLowerCase() !== a.dataType.trim().toLowerCase()) {
        issues.push({
          entityId: e.id,
          attributeId: a.id,
          severity: "warning",
          ruleId: "domain-drift",
          message: `${e.name}.${a.name} is bound to domain ${dom.name} (${dom.dataType}) but is ${a.dataType}.`,
          suggestion: `Change it back to ${dom.dataType} or unbind it from the domain.`,
        });
      }

      if (MONEY.test(a.name) && FLOATY.test(a.dataType.trim())) {
        issues.push({
          entityId: e.id,
          attributeId: a.id,
          severity: "warning",
          ruleId: "money-as-float",
          message: `${e.name}.${a.name} looks monetary but uses ${a.dataType}, which loses precision.`,
          suggestion: family === "fabric" ? "Use DECIMAL(19,4)." : "Use numeric(19,4).",
        });
      }
      if (!physical) continue;

      if (family === "postgres") {
        const t = a.dataType.trim().toLowerCase();
        if (/^(big)?serial\b/.test(t)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "info", ruleId: "pg-serial",
            message: `${e.name}.${a.name} uses ${a.dataType}.`,
            suggestion: "Prefer bigint generated always as identity.",
          });
        }
        if (/^timestamp(\s*\(\d\))?(\s+without time zone)?$/.test(t)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "info", ruleId: "pg-timestamp-no-tz",
            message: `${e.name}.${a.name} is timestamp without time zone.`,
            suggestion: "Use timestamptz for points in time.",
          });
        }
        if (/^money\b/.test(t)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "pg-money-type",
            message: `${e.name}.${a.name} uses the money type, which depends on lc_monetary.`,
            suggestion: "Use numeric(19,4).",
          });
        }
        if (/^char\s*\(/.test(t) || t === "char") {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "info", ruleId: "pg-char",
            message: `${e.name}.${a.name} uses char(n), which blank-pads values.`,
            suggestion: "Use varchar(n) or text.",
          });
        }
        if (!/^[a-z_][a-z0-9_]*$/.test(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "pg-naming",
            message: `${e.name}.${a.name} is not lowercase snake_case and will require quoting.`,
            suggestion: `Rename to ${a.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase()}.`,
          });
        }
        if (isPgReserved(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "pg-reserved",
            message: `${e.name}.${a.name} is a reserved word in PostgreSQL.`,
            suggestion: "Rename it to avoid quoting.",
          });
        }
      }

      if (family === "fabric") {
        if (warehouse && WAREHOUSE_UNSUPPORTED.test(a.dataType.trim())) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "critical", ruleId: "fabric-wh-unsupported-type",
            message: `${e.name}.${a.name} uses ${a.dataType}, which Fabric Warehouse does not support.`,
            suggestion: "Use varchar, datetime2(6), decimal, smallint or varbinary instead.",
          });
        }
        if (lakehouse) {
          const mapped = toSparkType(a.dataType);
          if (mapped.toUpperCase() === a.dataType.toUpperCase() && !/^(STRING|INT|BIGINT|SMALLINT|DECIMAL|DOUBLE|FLOAT|BOOLEAN|DATE|TIMESTAMP|BINARY|TIMESTAMP_NTZ|BYTE|LONG)/i.test(a.dataType)) {
            issues.push({
              entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "fabric-lh-unknown-type",
              message: `${e.name}.${a.name} type ${a.dataType} is not a Delta/Spark type.`,
              suggestion: "Use a Spark SQL type such as STRING, BIGINT, DECIMAL(p,s), TIMESTAMP.",
            });
          }
        }
        if (/[^A-Za-z0-9_]/.test(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "fabric-naming",
            message: `${e.name}.${a.name} contains spaces or special characters.`,
            suggestion: "Use snake_case; special characters need Delta column mapping, which not all Fabric engines support.",
          });
        }
      }
    }
  }

  // Alternate keys, indexes and checks.
  for (const e of entities) {
    const cons = constraints.filter((c) => c.entityId === e.id);
    if (!cons.length) continue;
    const pkKey = attributes
      .filter((a) => a.entityId === e.id && a.isPrimaryKey)
      .map((a) => a.id)
      .sort((x, y) => x - y)
      .join(",");
    const sig = (ids: number[]) => [...ids].sort((x, y) => x - y).join(",");
    const aks = cons.filter((c) => c.kind === "ak");
    const ies = cons.filter((c) => c.kind === "ie");
    const checks = cons.filter((c) => c.kind === "check");
    const dupPk = aks.filter((c) => pkKey && sig(c.attributeIds ?? []) === pkKey);
    if (dupPk.length) {
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "ak-duplicates-pk",
        message: `${e.name}: alternate key ${dupPk.map((c) => c.name).join(", ")} has the same columns as the primary key.`,
        suggestion: "Remove the redundant alternate key.",
      });
    }
    const seenIdx = new Map<string, string>();
    const dups: string[] = [];
    for (const c of [...aks, ...ies]) {
      // Exact same ordered column list = duplicate index.
      const k = (c.attributeIds ?? []).join(",");
      if (seenIdx.has(k)) dups.push(`${c.name} = ${seenIdx.get(k)}`);
      else seenIdx.set(k, c.name);
    }
    if (dups.length) {
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "duplicate-index",
        message: `${e.name} has duplicate keys/indexes: ${dups.join("; ")}.`,
        suggestion: "Drop the duplicate; it costs writes and storage for no benefit.",
      });
    }
    const redundant = ies.filter((c) => pkKey && (c.attributeIds ?? []).join(",") === pkKey);
    if (redundant.length) {
      issues.push({
        entityId: e.id, attributeId: null, severity: "info", ruleId: "index-duplicates-pk",
        message: `${e.name}: index ${redundant.map((c) => c.name).join(", ")} repeats the primary key.`,
        suggestion: "The primary key is already indexed; remove the extra index.",
      });
    }
    if (physical && family === "fabric") {
      if (ies.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: "fabric-no-indexes",
          message: `${e.name} has ${ies.length} index(es), which Fabric ${warehouse ? "Warehouse" : "Lakehouse"} cannot create.`,
          suggestion: warehouse
            ? "Remove them; Fabric Warehouse relies on automatic statistics."
            : "Use Z-ORDER or liquid clustering on these columns instead.",
        });
      }
    }
  }
  if (physical && family === "fabric" && warehouse) {
    for (const e of entities) {
      const names = [
        ...constraints.filter((c) => c.entityId === e.id && c.kind === "check").map((c) => c.name),
        ...attributes.filter((a) => a.entityId === e.id && (a.checkExpression || a.allowedValues?.length)).map((a) => a.name),
      ];
      if (names.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "fabric-wh-no-check",
          message: `${e.name} has check constraints (${names.join(", ")}), which Fabric Warehouse does not support.`,
          suggestion: "Enforce these rules in the load pipeline or as data quality tests.",
        });
      }
    }
  }

  for (const r of relationships) {
    for (const p of r.columnPairs ?? []) {
      const pa = attrsById.get(p.parentAttributeId);
      const ca = attrsById.get(p.childAttributeId);
      if (!pa || !ca) continue;
      const norm = (t: string) => t.toLowerCase().replace(/\s+generated.*$/, "").replace(/\s+/g, "").replace(/^serial$/, "integer").replace(/^bigserial$/, "bigint");
      if (norm(pa.dataType) !== norm(ca.dataType)) {
        issues.push({
          entityId: ca.entityId,
          attributeId: ca.id,
          severity: "warning",
          ruleId: "fk-type-mismatch",
          message: `Foreign key ${ca.name} (${ca.dataType}) does not match its parent key ${pa.name} (${pa.dataType}).`,
          suggestion: `Change ${ca.name} to ${pa.dataType.replace(/\s+generated.*$/i, "")}.`,
        });
      }
    }
  }
  if (d.architecture === "medallion") issues.push(...(await medallionIssues(d.id, entities, attributes)));
  return issues;
}

/** Medallion consistency: every table is loaded by a transformation whose mappings match its columns. */
async function medallionIssues(
  diagramId: number,
  entities: Awaited<ReturnType<typeof loadDiagramGraph>>["entities"],
  attributes: Awaited<ReturnType<typeof loadDiagramGraph>>["attributes"],
): Promise<Issue[]> {
  const issues: Issue[] = [];
  const transforms = await listTransformations(diagramId);
  const wordIn = (name: string, text: string) =>
    new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[^A-Za-z0-9_]/g, "\\$&")}([^A-Za-z0-9_]|$)`, "i").test(text);
  for (const e of entities) {
    const layer = layerOf(e);
    if (!layer) continue;
    const cols = attributes.filter((a) => a.entityId === e.id);
    const loaders = transforms.filter((t) => t.targetEntityId === e.id);
    if (!loaders.length) {
      issues.push({
        entityId: e.id, attributeId: null, severity: "warning", ruleId: "medallion-no-transformation",
        message: `${layer}.${e.name} has no transformation that loads it.`,
        suggestion: layer === "bronze" ? "Add an ingest transformation from the source system." : `Add a transformation that builds it from the ${layer === "silver" ? "bronze" : "silver"} layer.`,
      });
    } else {
      const mapped = new Set(loaders.flatMap((t) => t.columnMappings.map((m) => m.column.toLowerCase())));
      if (mapped.size) {
        for (const a of cols) {
          if (mapped.has(a.name.toLowerCase())) continue;
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "medallion-unmapped-column",
            message: `${layer}.${e.name}.${a.name} is not populated by "${loaders[0]!.name}".`,
            suggestion: `Add a column mapping for ${a.name}, and add the column upstream if the source layer does not have it yet.`,
          });
        }
        const names = new Set(cols.map((a) => a.name.toLowerCase()));
        const stale = [...new Set(loaders.flatMap((t) => t.columnMappings.map((m) => m.column)))].filter((c) => !names.has(c.toLowerCase()));
        if (stale.length) {
          issues.push({
            entityId: e.id, attributeId: null, severity: "warning", ruleId: "medallion-stale-mapping",
            message: `"${loaders[0]!.name}" maps ${stale.join(", ")}, which ${stale.length === 1 ? "is" : "are"} not on ${layer}.${e.name}.`,
            suggestion: "Rename or remove the mapping, or add the column if it was dropped by mistake. Check downstream transformations that read it.",
          });
        }
      }
    }
    // Bronze business columns should reach silver unless they are dropped on purpose.
    if (layer === "bronze") {
      const downstream = transforms.filter((t) => t.sourceEntityIds.includes(e.id));
      if (!downstream.length) continue;
      const text = downstream.map((t) => `${t.logic}\n${t.columnMappings.map((m) => m.expression).join("\n")}`).join("\n");
      for (const a of cols) {
        if (a.name.startsWith("_") || wordIn(a.name, text)) continue;
        issues.push({
          entityId: e.id, attributeId: a.id, severity: "info", ruleId: "medallion-not-carried",
          message: `bronze.${e.name}.${a.name} is not used by ${downstream.map((t) => `"${t.name}"`).join(", ")}, so it never reaches silver or gold.`,
          suggestion: "Carry it into the silver table (and gold where it belongs), or note in the transformation logic why it is dropped.",
        });
      }
    }
  }
  return issues;
}

/** Recompute lint findings for a diagram. Dismissed findings with the same rule/object stay dismissed. */
export async function runLint(d: DiagramRow, family: string | null): Promise<FindingRow[]> {
  const issues = await computeIssues(d, family);
  const existing = await db
    .select()
    .from(findingsTable)
    .where(and(eq(findingsTable.diagramId, d.id), eq(findingsTable.source, "lint")));
  const key = (x: { ruleId: string | null; entityId: number | null; attributeId: number | null }) =>
    `${x.ruleId}|${x.entityId ?? ""}|${x.attributeId ?? ""}`;
  const existingByKey = new Map(existing.map((f) => [key(f), f]));
  const issueKeys = new Set(issues.map(key));

  const toDelete = existing.filter((f) => !issueKeys.has(key(f)) && f.status !== "dismissed").map((f) => f.id);
  if (toDelete.length) await db.delete(findingsTable).where(inArray(findingsTable.id, toDelete));

  const created: FindingRow[] = [];
  for (const i of issues) {
    const ex = existingByKey.get(key(i));
    if (ex) {
      if (ex.status !== "dismissed" && ex.message !== i.message) {
        await db.update(findingsTable).set({ message: i.message, suggestion: i.suggestion, status: "open" }).where(eq(findingsTable.id, ex.id));
      }
      continue;
    }
    const [row] = await db
      .insert(findingsTable)
      .values({ diagramId: d.id, source: "lint", status: "open", ...i })
      .returning();
    created.push(row!);
  }
  return created;
}
