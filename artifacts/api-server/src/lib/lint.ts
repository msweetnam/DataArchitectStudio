import { and, eq, inArray } from "drizzle-orm";
import { db, findingsTable, domainsTable, designsTable, type DiagramRow, type FindingRow } from "@workspace/db";
import { styleIssues } from "./lintStyles";
import { loadDiagramGraph } from "./modelStore";
import { isPgReserved, isRedshiftReserved, isAthenaReserved, s3Options, toAthenaType, toEmrType, GLUE_NAME_CHARS, toSparkType, toRedshiftType, redshiftOptions, partitionColumns, PG_NAME_BYTES, TSQL_NAME_CHARS, REDSHIFT_NAME_BYTES, type Graph } from "./generators";
import type { DomainRow } from "@workspace/db";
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
/** Types Redshift lacks or changes silently; the generated script translates them, but the model should say what runs. */
const REDSHIFT_FOREIGN = /^(text|ntext|uuid|uniqueidentifier|jsonb?|xml|bytea|blob|image|money|smallmoney|(big)?serial|nvarchar|nchar|datetime2?|smalldatetime|datetimeoffset|tinyint|string)\b|generated\s+(always|by default)\s+as\s+identity|\[\]$/i;
/** Platforms whose keys are informational only (declared for documentation and planners, never enforced). */
const PLATFORM_NAME: Record<string, string> = { fabric: "Fabric", redshift: "Redshift", athena: "Athena", emr: "EMR" };
function informationalKeys(family: string | null): boolean {
  return !!family && family in PLATFORM_NAME;
}
/** S3 data lake families (tables in S3, registered in the Glue catalog). */
export function isS3Lake(family: string | null): boolean {
  return family === "athena" || family === "emr";
}
const LAKE_NATIVE = /^(string|varchar\s*\(\d+\)|char\s*\(\d+\)|int|integer|bigint|smallint|tinyint|decimal\s*\(\s*\d+\s*(,\s*\d+\s*)?\)|double|float|boolean|date|timestamp|binary|array\s*<.*>|map\s*<.*>|struct\s*<.*>)$/i;
const WAREHOUSE_UNSUPPORTED = /^(nvarchar|nchar|datetime$|datetime\b(?!2)|smalldatetime|datetimeoffset|money|smallmoney|text|ntext|image|xml|sql_variant|tinyint|geography|geometry|hierarchyid)/i;

export async function computeIssues(d: DiagramRow, family: string | null): Promise<Issue[]> {
  const g = await loadDiagramGraph(d.id);
  const domains = new Map((await db.select().from(domainsTable).where(eq(domainsTable.modelId, d.modelId))).map((x) => [x.id, x]));
  const issues = graphIssues(g, { physical: d.kind === "physical", family, outputFormat: d.outputFormat ?? null, domains });
  if (d.architecture === "medallion") issues.push(...(await medallionIssues(d.id, g.entities, g.attributes)));
  // a logical model designed in a style is reviewed by that style's rules (star schema or normalized)
  if (d.kind === "logical") {
    const [design] = await db.select({ style: designsTable.style, designedAt: designsTable.designedAt }).from(designsTable).where(eq(designsTable.diagramId, d.id));
    if (design?.designedAt) issues.push(...styleIssues(g, design.style));
  }
  return issues;
}

export type LintContext = { physical: boolean; family: string | null; outputFormat: string | null; domains?: Map<number, DomainRow> };

/** Rule-based findings for a diagram graph (everything except the medallion checks, which need transformations). */
export function graphIssues(g: Graph, ctx: LintContext): Issue[] {
  const { entities, attributes, relationships } = g;
  const constraints = g.constraints ?? [];
  const { physical, family } = ctx;
  const domains = ctx.domains ?? new Map<number, DomainRow>();
  const issues: Issue[] = [];
  const attrsById = new Map(attributes.map((a) => [a.id, a]));
  const lakehouse = ctx.outputFormat?.startsWith("fabric-lakehouse") ?? false;
  const warehouse = ctx.outputFormat === "fabric-warehouse-tsql";

  for (const e of entities) {
    const cols = attributes.filter((a) => a.entityId === e.id);
    if (!cols.some((a) => a.isPrimaryKey) && e.role !== "staging") {
      issues.push({
        entityId: e.id,
        attributeId: null,
        severity: physical && informationalKeys(family) ? "info" : "warning",
        ruleId: "no-primary-key",
        message: `${e.name} has no primary key.`,
        suggestion:
          informationalKeys(family)
            ? `Declare the key (informational in ${PLATFORM_NAME[family!]}) so semantic models and pipelines know the grain.`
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
          suggestion: informationalKeys(family) ? "Use DECIMAL(19,4)." : "Use numeric(19,4).",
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

      if (family === "redshift") {
        const t = a.dataType.trim();
        if (REDSHIFT_FOREIGN.test(t)) {
          const to = toRedshiftType(t);
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "redshift-type",
            message: /^text\b/i.test(t)
              ? `${e.name}.${a.name} is ${t}; Redshift turns TEXT into VARCHAR(256), which cuts longer values.`
              : `${e.name}.${a.name} uses ${t}, which is not a Redshift type.`,
            suggestion: `Use ${to}${/^text\b/i.test(t) ? " or a VARCHAR sized to the data" : ""}.`,
          });
        }
        if (isRedshiftReserved(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "redshift-reserved",
            message: `${e.name}.${a.name} is a reserved word in Redshift.`,
            suggestion: "Rename it to avoid quoting.",
          });
        }
        if (!/^[a-z_][a-z0-9_]*$/.test(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "redshift-naming",
            message: `${e.name}.${a.name} is not lowercase snake_case; Redshift folds names to lowercase unless quoted.`,
            suggestion: `Rename to ${a.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase()}.`,
          });
        }
      }

      if (isS3Lake(family)) {
        const t = a.dataType.trim();
        if (!LAKE_NATIVE.test(t)) {
          const to = family === "athena" ? toAthenaType(t, s3Options(e, []).format === "iceberg") : toEmrType(t);
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "lake-type",
            message: `${e.name}.${a.name} uses ${t}, which is not a ${family === "athena" ? "Athena" : "Spark"} type.`,
            suggestion: `Use ${to}; the generated script translates it that way.`,
          });
        }
        if (!/^[a-z_][a-z0-9_]*$/.test(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "lake-naming",
            message: `${e.name}.${a.name} is not lowercase snake_case; the Glue catalog stores names in lowercase.`,
            suggestion: `Rename to ${a.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase()}.`,
          });
        }
        if (family === "athena" && isAthenaReserved(a.name)) {
          issues.push({
            entityId: e.id, attributeId: a.id, severity: "info", ruleId: "athena-reserved",
            message: `${e.name}.${a.name} is a reserved word in Athena; it needs backticks in DDL and double quotes in queries.`,
            suggestion: `Rename it, e.g. ${a.name}_value or ${e.name}_${a.name}.`,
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
  if (physical && family === "redshift") {
    for (const e of entities) {
      const cols = attributes.filter((a) => a.entityId === e.id);
      const ies = constraints.filter((c) => c.entityId === e.id && c.kind === "ie");
      if (ies.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: "redshift-no-indexes",
          message: `${e.name} has ${ies.length} index(es); Redshift has no indexes.`,
          suggestion: "Use a sort key (sortKey option) or a distribution key (distKey option) on these columns instead.",
        });
      }
      const checks = [
        ...constraints.filter((c) => c.entityId === e.id && c.kind === "check").map((c) => c.name),
        ...cols.filter((a) => a.checkExpression || a.allowedValues?.length).map((a) => a.name),
      ];
      if (checks.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "redshift-no-check",
          message: `${e.name} has check constraints (${checks.join(", ")}), which Redshift does not support.`,
          suggestion: "Enforce these rules in the load or as data quality tests.",
        });
      }
      const ro = redshiftOptions(e.options, cols.map((a) => a.name));
      const problems = ro.notes.filter((n) => !n.startsWith("sort key taken from partitionBy"));
      if (problems.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "redshift-options",
          message: `${e.name}: ${problems.join("; ")}.`,
          suggestion: "Fix the Redshift options in Properties; the generated script falls back to the defaults (DISTSTYLE AUTO, no sort key, ENCODE AUTO) for options it cannot use.",
        });
      }
      if (ro.distKey) {
        const dk = cols.find((a) => a.name === ro.distKey);
        if (dk?.nullable) {
          issues.push({
            entityId: e.id, attributeId: dk.id, severity: "info", ruleId: "redshift-distkey-nullable",
            message: `${e.name} is distributed on ${dk.name}, which allows NULL; all NULL rows land on one slice.`,
            suggestion: `Make ${dk.name} NOT NULL (with an Unknown member) or pick another distribution key.`,
          });
        }
      }
    }
  }
  if (physical && isS3Lake(family)) {
    for (const e of entities) {
      const cols = attributes.filter((a) => a.entityId === e.id);
      const ies = constraints.filter((c) => c.entityId === e.id && c.kind === "ie");
      if (ies.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: "lake-no-indexes",
          message: `${e.name} has ${ies.length} index(es); S3 tables have no indexes.`,
          suggestion: "Partition (partitionBy), sort or bucket on these columns instead.",
        });
      }
      const checks = [
        ...constraints.filter((c) => c.entityId === e.id && c.kind === "check").map((c) => c.name),
        ...cols.filter((a) => a.checkExpression || a.allowedValues?.length).map((a) => a.name),
      ];
      if (checks.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "info", ruleId: "lake-no-check",
          message: `${e.name} has check constraints (${checks.join(", ")}), which ${family === "athena" ? "Athena" : "Spark on S3"} does not enforce.`,
          suggestion: "Enforce these rules in the load or as data quality tests; the scripts list them as comments.",
        });
      }
      const so = s3Options(e, cols.map((a) => a.name));
      if (so.notes.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "lake-options",
          message: `${e.name}: ${so.notes.join("; ")}.`,
          suggestion: "Fix the table format, partitioning or location in Properties; the generated scripts leave out options they cannot use.",
        });
      }
      if (!/^[a-z_][a-z0-9_]*$/.test(e.name) || (e.schemaName && !/^[a-z_][a-z0-9_]*$/.test(e.schemaName))) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "lake-naming",
          message: `Table ${e.schemaName ? `${e.schemaName}.` : ""}${e.name} is not lowercase snake_case; the Glue catalog stores names in lowercase.`,
          suggestion: `Rename to ${snake(e.name)}.`,
        });
      }
      if ([...e.name].length > GLUE_NAME_CHARS) {
        issues.push({ entityId: e.id, attributeId: null, severity: "warning", ruleId: "identifier-too-long", message: `Table name ${e.name} is longer than ${GLUE_NAME_CHARS} characters, the Glue catalog limit.`, suggestion: "Shorten it." });
      }
      const partCols = new Set(so.partitions.map((p) => p.column));
      const pk = cols.filter((a) => a.isPrimaryKey);
      if (pk.length && pk.some((a) => partCols.has(a.name)) && so.partitions.some((p) => !p.transform) && pk.every((a) => partCols.has(a.name))) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "lake-partition-by-key",
          message: `${e.name} is partitioned by its primary key, which makes one partition per row.`,
          suggestion: "Partition by a date or another low-cardinality column, or bucket the key (Iceberg bucket transform).",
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
      const norm = (t: string) => t.toLowerCase().replace(/\s+generated.*$/, "").replace(/\s+identity\s*(\([^)]*\))?.*$/, "").replace(/\s+/g, "").replace(/^serial$/, "integer").replace(/^bigserial$/, "bigint");
      if (norm(pa.dataType) !== norm(ca.dataType)) {
        issues.push({
          entityId: ca.entityId,
          attributeId: ca.id,
          severity: "warning",
          ruleId: "fk-type-mismatch",
          message: `Foreign key ${ca.name} (${ca.dataType}) does not match its parent key ${pa.name} (${pa.dataType}).`,
          suggestion: `Change ${ca.name} to ${pa.dataType.replace(/\s+generated.*$/i, "").replace(/\s+identity\s*(\([^)]*\))?.*$/i, "")}.`,
        });
      }
    }
  }
  issues.push(...structureIssues(g, ctx));
  return issues;
}

const snake = (n: string) => n.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase();

/** Table names, key targets, identifier length, FK nullability, partitioning and Warehouse precision. */
function structureIssues(g: Graph, ctx: LintContext): Issue[] {
  const { entities, attributes, relationships } = g;
  const constraints = g.constraints ?? [];
  const issues: Issue[] = [];
  const { physical, family } = ctx;
  const postgres = physical && family === "postgres";
  const warehouse = physical && ctx.outputFormat === "fabric-warehouse-tsql";
  const redshift = physical && family === "redshift";
  const attrsById = new Map(attributes.map((a) => [a.id, a]));
  const entsById = new Map(entities.map((e) => [e.id, e]));
  const colsOf = (id: number) => attributes.filter((a) => a.entityId === id);
  const noun = physical ? "table" : "entity";
  const label = (e: { name: string; schemaName: string | null }) => (e.schemaName ? `${e.schemaName}.${e.name}` : e.name);

  // Two tables with the same name in the same schema.
  const seenTables = new Map<string, number>();
  for (const e of entities) {
    const k = `${(e.schemaName ?? "").toLowerCase()}.${e.name.toLowerCase()}`;
    if (seenTables.has(k)) {
      issues.push({
        entityId: e.id, attributeId: null, severity: "critical", ruleId: "duplicate-table",
        message: `Two ${noun === "table" ? "tables" : "entities"} are named ${label(e)}${e.schemaName ? "" : " (no schema)"}.`,
        suggestion: `Rename one of them or move it to another schema; the second CREATE TABLE fails.`,
      });
    } else seenTables.set(k, e.id);
  }

  // Table names: snake_case and reserved words (columns are checked above).
  if (postgres) {
    for (const e of entities) {
      if (!/^[a-z_][a-z0-9_]*$/.test(e.name)) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "pg-naming",
          message: `Table ${e.name} is not lowercase snake_case and will require quoting.`,
          suggestion: `Rename to ${snake(e.name)}.`,
        });
      }
      if (isPgReserved(e.name)) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "pg-reserved",
          message: `Table ${e.name} is a reserved word in PostgreSQL.`,
          suggestion: `Rename it, e.g. ${e.name}s or ${e.name}_record, to avoid quoting.`,
        });
      }
    }
  }

  if (redshift) {
    for (const e of entities) {
      if (!/^[a-z_][a-z0-9_]*$/.test(e.name)) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "redshift-naming",
          message: `Table ${e.name} is not lowercase snake_case; Redshift folds names to lowercase unless quoted.`,
          suggestion: `Rename to ${snake(e.name)}.`,
        });
      }
      if (isRedshiftReserved(e.name)) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "warning", ruleId: "redshift-reserved",
          message: `Table ${e.name} is a reserved word in Redshift.`,
          suggestion: `Rename it, e.g. ${e.name}s or ${e.name}_record, to avoid quoting.`,
        });
      }
    }
  }

  // Identifiers longer than the platform limit.
  if (postgres || warehouse || redshift) {
    const tooLong = (n: string) => (postgres ? Buffer.byteLength(n, "utf8") > PG_NAME_BYTES : redshift ? Buffer.byteLength(n, "utf8") > REDSHIFT_NAME_BYTES : [...n].length > TSQL_NAME_CHARS);
    const limit = postgres ? `${PG_NAME_BYTES} bytes in PostgreSQL` : redshift ? `${REDSHIFT_NAME_BYTES} bytes in Redshift` : `${TSQL_NAME_CHARS} characters in Fabric Warehouse`;
    const fix = postgres ? "PostgreSQL silently truncates it, which can make two names collide." : redshift ? "Redshift rejects it." : "The CREATE statement fails.";
    for (const e of entities) {
      if (tooLong(e.name))
        issues.push({ entityId: e.id, attributeId: null, severity: "warning", ruleId: "identifier-too-long", message: `Table name ${e.name} is longer than ${limit}.`, suggestion: `Shorten it. ${fix}` });
      for (const a of colsOf(e.id))
        if (tooLong(a.name))
          issues.push({ entityId: e.id, attributeId: a.id, severity: "warning", ruleId: "identifier-too-long", message: `Column ${e.name}.${a.name} is longer than ${limit}.`, suggestion: `Shorten it. ${fix}` });
      const longCons = constraints.filter((c) => c.entityId === e.id && tooLong(c.name)).map((c) => c.name);
      if (longCons.length)
        issues.push({ entityId: e.id, attributeId: null, severity: "warning", ruleId: "constraint-name-too-long", message: `${e.name}: key/index name ${longCons.join(", ")} is longer than ${limit}.`, suggestion: "Shorten it. The generated script shortens it with a hash suffix otherwise." });
    }
  }

  // Foreign keys must reference the parent's primary key or a unique key; FK nullability must match the relationship.
  const sig = (ids: number[]) => [...new Set(ids)].sort((x, y) => x - y).join(",");
  for (const r of relationships) {
    const p = entsById.get(r.parentEntityId);
    const c = entsById.get(r.childEntityId);
    const pairs = (r.columnPairs ?? []).filter((x) => attrsById.has(x.parentAttributeId) && attrsById.has(x.childAttributeId));
    if (!p || !c || !pairs.length) continue;
    const parentCols = colsOf(p.id);
    const keys = [
      sig(parentCols.filter((a) => a.isPrimaryKey).map((a) => a.id)),
      ...parentCols.filter((a) => a.isUnique).map((a) => String(a.id)),
      ...constraints.filter((k) => k.entityId === p.id && k.kind === "ak").map((k) => sig(k.attributeIds ?? [])),
    ].filter(Boolean);
    const ref = sig(pairs.map((x) => x.parentAttributeId));
    if (!keys.includes(ref)) {
      const pc = pairs.map((x) => attrsById.get(x.parentAttributeId)!.name).join(", ");
      const cc = pairs.map((x) => attrsById.get(x.childAttributeId)!.name).join(", ");
      issues.push({
        entityId: c.id, attributeId: pairs.length === 1 ? pairs[0]!.childAttributeId : null,
        severity: informationalKeys(family) || !physical ? "warning" : "critical", ruleId: "fk-target-not-key",
        message: `Foreign key ${c.name} (${cc}) references ${p.name} (${pc}), which is neither its primary key nor a unique key.`,
        suggestion: informationalKeys(family)
          ? `Point it at the primary key of ${p.name}, or declare (${pc}) as an alternate key so the relationship's grain is clear.`
          : `Point it at the primary key of ${p.name}, or add an alternate key on ${p.name} (${pc}); PostgreSQL rejects the foreign key otherwise.`,
      });
    }
    for (const x of pairs) {
      const ca = attrsById.get(x.childAttributeId)!;
      if (r.parentOptional && !ca.nullable && !ca.isPrimaryKey) {
        issues.push({
          entityId: c.id, attributeId: ca.id, severity: "warning", ruleId: "fk-nullability",
          message: `${c.name}.${ca.name} is NOT NULL, but the relationship to ${p.name} says the parent is optional.`,
          suggestion: `Make ${ca.name} nullable, or make the relationship mandatory.`,
        });
      } else if (!r.parentOptional && ca.nullable) {
        issues.push({
          entityId: c.id, attributeId: ca.id, severity: "warning", ruleId: "fk-nullability",
          message: `${c.name}.${ca.name} allows NULL, but the relationship to ${p.name} says every ${c.name} row has a parent.`,
          suggestion: `Make ${ca.name} NOT NULL (with an unknown-member row if needed), or mark the parent as optional.`,
        });
      }
    }
  }

  // PostgreSQL partitioning: the partition column must exist and be part of the primary key and every unique key.
  if (postgres) {
    for (const e of entities) {
      const raw = e.options?.["partitionBy"];
      if (!raw?.trim()) continue;
      const cols = colsOf(e.id);
      const byName = new Map(cols.map((a) => [a.name.toLowerCase(), a]));
      const partNames = partitionColumns(raw);
      const missing = partNames.filter((n) => !byName.has(n.toLowerCase()));
      if (missing.length || !partNames.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "critical", ruleId: "pg-partition-column-missing",
          message: missing.length ? `${e.name} is partitioned by ${missing.join(", ")}, which ${missing.length === 1 ? "is not a column" : "are not columns"} of the table.` : `${e.name} has a partitionBy option (${raw}) that names no column.`,
          suggestion: "Partition by an existing date or key column, or remove partitionBy.",
        });
        continue;
      }
      const partIds = partNames.map((n) => byName.get(n.toLowerCase())!.id);
      const has = (ids: number[]) => partIds.every((id) => ids.includes(id));
      const pk = cols.filter((a) => a.isPrimaryKey).map((a) => a.id);
      if (pk.length && !has(pk)) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "critical", ruleId: "pg-partition-pk",
          message: `${e.name} is partitioned by ${partNames.join(", ")}, but its primary key (${cols.filter((a) => a.isPrimaryKey).map((a) => a.name).join(", ")}) does not include ${partNames.length === 1 ? "it" : "them"}. PostgreSQL will not create the table.`,
          suggestion: `Add ${partNames.join(", ")} to the primary key.`,
        });
      }
      const badUnique = [
        ...cols.filter((a) => a.isUnique && !a.isPrimaryKey && !has([a.id])).map((a) => `unique ${a.name}`),
        ...constraints.filter((k) => k.entityId === e.id && k.kind === "ak" && !has(k.attributeIds ?? [])).map((k) => `key ${k.name}`),
      ];
      if (badUnique.length) {
        issues.push({
          entityId: e.id, attributeId: null, severity: "critical", ruleId: "pg-partition-unique",
          message: `${e.name} is partitioned by ${partNames.join(", ")}, but ${badUnique.join(", ")} ${badUnique.length === 1 ? "does" : "do"} not include it. PostgreSQL will not create the table.`,
          suggestion: `Add ${partNames.join(", ")} to ${badUnique.length === 1 ? "that key" : "those keys"}, or drop the uniqueness.`,
        });
      }
    }
  }

  // Fabric Warehouse: datetime2 precision is at most 6.
  if (warehouse) {
    for (const a of attributes) {
      const m = a.dataType.trim().match(/^datetime2\s*\(\s*(\d+)\s*\)/i);
      if (m && Number(m[1]) > 6) {
        const e = entsById.get(a.entityId);
        issues.push({
          entityId: a.entityId, attributeId: a.id, severity: "critical", ruleId: "fabric-wh-datetime2-precision",
          message: `${e?.name}.${a.name} is ${a.dataType}; Fabric Warehouse supports datetime2 precision up to 6.`,
          suggestion: "Use datetime2(6).",
        });
      }
    }
  }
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
