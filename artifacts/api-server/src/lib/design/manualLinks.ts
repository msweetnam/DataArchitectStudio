import { eq } from "drizzle-orm";
import { db, designProposalsTable, entitiesTable } from "@workspace/db";
import { notManual, updateEntity } from "../modelStore";
import { Resolver, type DesignInputs } from "./data";
import { protectManual } from "./manual";
import { recordUpdate } from "./updates";

/** Attach a confirmed link to the matching join, or supply the missing join between two sources.
 * Do not overwrite an alternative join, an undone update or a locked user edit. */
export async function applyManualLinks(
  inp: DesignInputs,
  diagramId: number,
) {
  const links = inp.links.filter(
    (l) =>
      l.origin === "user" &&
      l.status === "confirmed" &&
      [...l.childFieldIds, ...l.parentFieldIds].every(
        (id) => inp.idx.fields.get(id)?.active,
      ),
  );
  if (!links.length) return 0;
  const undone = await db
    .select({
      title: designProposalsTable.title,
      status: designProposalsTable.status,
    })
    .from(designProposalsTable)
    .where(eq(designProposalsTable.modelId, inp.modelId));
  const resolver = new Resolver(inp);
  let count = 0;
  for (const link of links) {
    const title = `Use source link L${link.id}`;
    if (undone.some((p) => p.status === "undone" && p.title === title))
      continue;
    const tables = await db
      .select()
      .from(entitiesTable)
      .where(eq(entitiesTable.diagramId, diagramId));
    const changes = [];
    for (const table of tables) {
      const lineage = table.lineage;
      if (
        !lineage ||
        ![link.childTableId, link.parentTableId].every((id) =>
          lineage.sourceTableIds.includes(id),
        )
      )
        continue;
      const joins = [...lineage.joins];
      if (joins.some((j) => j.linkId === link.id)) continue;
      const match = joins.findIndex(
        (j) =>
          resolver.linkFor(j.leftFieldIds, j.rightFieldIds, null) === link.id,
      );
      if (match >= 0) joins[match] = { ...joins[match]!, linkId: link.id };
      else {
        const between = joins.some((j) => {
          const ids = [...j.leftFieldIds, ...j.rightFieldIds].map(
            (fid) => inp.idx.fields.get(fid)?.sourceTableId,
          );
          return (
            ids.includes(link.childTableId) && ids.includes(link.parentTableId)
          );
        });
        if (between) continue;
        joins.push({
          leftFieldIds: link.childFieldIds,
          rightFieldIds: link.parentFieldIds,
          linkId: link.id,
          kind: "inner",
          note: "Added by you on Sources",
        });
      }
      const result = await notManual(() =>
        updateEntity(table.id, { lineage: { ...lineage, joins } }, "architect"),
      );
      if (result?.change) changes.push(result.change);
    }
    if (!changes.length) continue;
    const info = {
      title,
      reason: "These logical tables use both sources of the link you added.",
    };
    const protection = await protectManual(
      inp.modelId,
      diagramId,
      changes,
      info,
    );
    if (
      await recordUpdate(inp.modelId, diagramId, info, changes, [], protection)
    )
      count++;
  }
  return count;
}
