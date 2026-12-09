import { and, eq, inArray } from "drizzle-orm";
import { db, findingsTable, type DiagramRow, type FindingRow } from "@workspace/db";
import { loadDiagramGraph } from "./modelStore";
import { isPgReserved, toSparkType } from "./generators";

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
  const { entities, attributes, relationships } = await loadDiagramGraph(d.id);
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
