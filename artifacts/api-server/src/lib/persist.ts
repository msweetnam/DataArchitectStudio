import { db, entitiesTable, attributesTable, relationshipsTable, type ColumnPairRow } from "@workspace/db";

export type GraphTableSpec = {
  name: string;
  schemaName: string | null;
  definition: string;
  role?: string;
  options?: Record<string, string>;
  sourceEntityId?: number | null;
  columns: {
    name: string;
    dataType: string;
    nullable: boolean;
    isPrimaryKey: boolean;
    isUnique: boolean;
    defaultValue: string | null;
    definition: string;
    sourceAttributeId?: number | null;
  }[];
};

export type GraphRelSpec = {
  name: string | null;
  parentTable: string;
  childTable: string;
  parentColumns: string[];
  childColumns: string[];
  identifying?: boolean;
  cardinality?: string;
  parentOptional?: boolean;
};

const ENTITY_W = 280;
const COL_GAP = 90;
const ROW_GAP = 60;

function entityHeight(t: GraphTableSpec) {
  return 44 + Math.max(1, t.columns.length) * 22;
}

/** Layered layout: parents to the left, children to the right. */
export function autoLayout(tables: GraphTableSpec[], rels: GraphRelSpec[]): { x: number; y: number }[] {
  const idx = new Map<string, number>();
  tables.forEach((t, i) => {
    idx.set(keyOf(t).toLowerCase(), i);
    if (!idx.has(t.name.toLowerCase())) idx.set(t.name.toLowerCase(), i);
  });
  const parentsOf: number[][] = tables.map(() => []);
  for (const r of rels) {
    const p = idx.get(r.parentTable.toLowerCase());
    const c = idx.get(r.childTable.toLowerCase());
    if (p === undefined || c === undefined || p === c) continue;
    parentsOf[c]!.push(p);
  }
  const level: number[] = tables.map(() => -1);
  const visiting = new Set<number>();
  const depth = (i: number): number => {
    if (level[i]! >= 0) return level[i]!;
    if (visiting.has(i)) return 0;
    visiting.add(i);
    let d = 0;
    for (const p of parentsOf[i]!) d = Math.max(d, depth(p) + 1);
    visiting.delete(i);
    level[i] = d;
    return d;
  };
  tables.forEach((_, i) => depth(i));

  // Isolated tables (no relationships) go into a separate trailing column group
  const connected = new Set<number>();
  for (const r of rels) {
    const p = idx.get(r.parentTable.toLowerCase());
    const c = idx.get(r.childTable.toLowerCase());
    if (p !== undefined) connected.add(p);
    if (c !== undefined) connected.add(c);
  }
  const maxLevel = Math.max(0, ...level);
  const columns = new Map<number, number[]>();
  tables.forEach((_, i) => {
    const l = connected.has(i) || tables.length < 4 ? level[i]! : maxLevel + 1;
    if (!columns.has(l)) columns.set(l, []);
    columns.get(l)!.push(i);
  });

  const MAX_COL_HEIGHT = 1400;
  const pos: { x: number; y: number }[] = tables.map(() => ({ x: 0, y: 0 }));
  let x = 60;
  for (const l of [...columns.keys()].sort((a, b) => a - b)) {
    let y = 60;
    for (const i of columns.get(l)!) {
      const h = entityHeight(tables[i]!);
      if (y > 60 && y + h > MAX_COL_HEIGHT) {
        x += ENTITY_W + COL_GAP;
        y = 60;
      }
      pos[i] = { x, y };
      y += h + ROW_GAP;
    }
    x += ENTITY_W + COL_GAP;
  }
  return pos;
}

function keyOf(t: { name: string; schemaName: string | null }) {
  return t.schemaName ? `${t.schemaName}.${t.name}` : t.name;
}

export async function persistGraph(
  diagramId: number,
  tables: GraphTableSpec[],
  rels: GraphRelSpec[],
): Promise<{ entityCount: number; relationshipCount: number; warnings: string[] }> {
  const warnings: string[] = [];
  const positions = autoLayout(tables, rels);
  const entityByKey = new Map<string, number>();
  const attrByEntity = new Map<
    number,
    { id: number; name: string; isPrimaryKey: boolean; nullable: boolean; dataType: string; definition: string }[]
  >();

  for (const [i, t] of tables.entries()) {
    const [e] = await db
      .insert(entitiesTable)
      .values({
        diagramId,
        name: t.name,
        schemaName: t.schemaName,
        definition: t.definition,
        role: t.role ?? "entity",
        options: t.options ?? {},
        sourceEntityId: t.sourceEntityId ?? null,
        x: positions[i]!.x,
        y: positions[i]!.y,
      })
      .returning();
    entityByKey.set(keyOf(t).toLowerCase(), e!.id);
    if (!entityByKey.has(t.name.toLowerCase())) entityByKey.set(t.name.toLowerCase(), e!.id);
    const inserted = t.columns.length
      ? await db
          .insert(attributesTable)
          .values(
            t.columns.map((c, j) => ({
              entityId: e!.id,
              name: c.name,
              dataType: c.dataType,
              nullable: c.isPrimaryKey ? false : c.nullable,
              isPrimaryKey: c.isPrimaryKey,
              isUnique: c.isUnique,
              defaultValue: c.defaultValue,
              definition: c.definition,
              ordinal: j,
              sourceAttributeId: c.sourceAttributeId ?? null,
            })),
          )
          .returning()
      : [];
    attrByEntity.set(e!.id, inserted);
  }

  let relationshipCount = 0;
  for (const r of rels) {
    const parentId = entityByKey.get(r.parentTable.toLowerCase());
    const childId = entityByKey.get(r.childTable.toLowerCase());
    if (!parentId || !childId) {
      warnings.push(`Relationship ${r.parentTable} -> ${r.childTable} skipped: table not found`);
      continue;
    }
    const pAttrs = attrByEntity.get(parentId) ?? [];
    const cAttrs = attrByEntity.get(childId) ?? [];
    const parentCols = r.parentColumns.length ? r.parentColumns : pAttrs.filter((a) => a.isPrimaryKey).map((a) => a.name);
    const childCols = r.childColumns.length ? r.childColumns : parentCols;
    const pairs: ColumnPairRow[] = [];
    for (let k = 0; k < Math.min(parentCols.length, childCols.length); k++) {
      const pa = pAttrs.find((a) => a.name.toLowerCase() === parentCols[k]!.toLowerCase());
      const ca = cAttrs.find((a) => a.name.toLowerCase() === childCols[k]!.toLowerCase());
      if (pa && ca) pairs.push({ parentAttributeId: pa.id, childAttributeId: ca.id });
      else warnings.push(`Relationship ${r.parentTable} -> ${r.childTable}: column ${pa ? childCols[k] : parentCols[k]} not found`);
    }
    const childPk = new Set(cAttrs.filter((a) => a.isPrimaryKey).map((a) => a.id));
    const identifying = r.identifying ?? (pairs.length > 0 && pairs.every((p) => childPk.has(p.childAttributeId)));
    const parentName = r.parentTable.split(".").pop()!;
    const childName = r.childTable.split(".").pop()!;
    await db.insert(relationshipsTable).values({
      diagramId,
      name: r.name ?? `${parentName}_${childName}`,
      parentEntityId: parentId,
      childEntityId: childId,
      identifying,
      cardinality: r.cardinality ?? "zero-or-more",
      parentOptional:
        r.parentOptional ??
        (pairs.length > 0 && pairs.every((p) => cAttrs.find((a) => a.id === p.childAttributeId)?.nullable)),
      columnPairs: pairs,
    });
    relationshipCount++;
  }
  return { entityCount: tables.length, relationshipCount, warnings };
}
