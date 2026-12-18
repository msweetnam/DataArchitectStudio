import type { DesignView, Entity } from "@workspace/api-client-react";
import type { LayoutRel, LayoutProcess } from "./layout";
import { isFact } from "./star-layout";

export type Process = LayoutProcess & {
  key: string;
  members: Set<number>;
  dimensions: number;
  demand: number;
};

/** Index only the open scope. Never follow a shared dimension to another fact or a feeder layer. */
export function processesFor(design: DesignView | undefined, shown: Entity[], physical: boolean, rels: LayoutRel[] = []): Process[] {
  if (!design?.busMatrix.rows.length) return [];
  const byId = new Map<number, Entity>();
  const lineage = new Map<number, Entity[]>();
  const logical = (e: Entity) => (physical ? e.sourceEntityId : e.id);
  for (const e of shown) {
    if (physical && ["bronze", "silver"].includes(String(e.options.layer))) continue;
    byId.set(e.id, e);
    const id = logical(e);
    if (id != null) {
      const copies = lineage.get(id) ?? [];
      copies.push(e);
      lineage.set(id, copies);
    }
  }
  const groups = new Map<string, Process>();
  const facts = new Set<number>();
  for (const row of design.busMatrix.rows) {
    const matches = lineage.get(row.factEntityId)?.filter((e) => !physical || isFact(e));
    if (!matches?.length) continue;
    const key = row.process.trim().toLowerCase() || `#${row.factEntityId}`;
    const group: Process = groups.get(key) ?? {
      key,
      name: row.process.trim() || row.fact,
      factIds: [],
      members: new Set(),
      dimensions: 0,
      demand: 0,
    };
    for (const e of matches) {
      group.factIds.push(e.id);
      group.members.add(e.id);
      facts.add(e.id);
    }
    for (const id of row.dimensionEntityIds) {
      for (const e of lineage.get(id) ?? []) if (!isFact(e)) group.members.add(e.id);
    }
    groups.set(key, group);
  }
  const links = new Map<number, number[]>();
  function link(from: number, to: number) {
    const e = byId.get(to);
    if (!e || facts.has(to) || isFact(e) || e.role === "staging") return;
    const ids = links.get(from) ?? [];
    ids.push(to);
    links.set(from, ids);
  }
  for (const r of rels) {
    link(r.childEntityId, r.parentEntityId);
    // Bridges can reference a fact or dimension instead of being referenced by it.
    const child = byId.get(r.childEntityId);
    if (child && (child.role === "bridge" || child.role === "associative" || /^bridge_/i.test(child.name)))
      link(r.parentEntityId, child.id);
  }
  const served = new Map<number, Set<number>>();
  for (const item of design.coverage)
    if (item.status === "served") {
      for (const { entityId } of item.servedBy) {
        const items = served.get(entityId) ?? new Set<number>();
        items.add(item.itemId);
        served.set(entityId, items);
      }
    }
  for (const group of groups.values()) {
    const items = new Set<number>();
    // Set iteration visits newly added outriggers once, including chains and cycles.
    for (const id of group.members) {
      const e = byId.get(id)!;
      if (e.role === "dimension" || /^dim_/i.test(e.name)) group.dimensions++;
      const source = logical(e);
      if (source != null) served.get(source)?.forEach((i) => items.add(i));
      links.get(id)?.forEach((other) => group.members.add(other));
    }
    group.demand = items.size;
  }
  return [...groups.values()];
}
