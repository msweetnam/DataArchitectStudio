import { readDemandSql } from "./sql";
import { readPowerBi, readTableau, twbFromTwbx } from "./bi";
import { readDemandWithAi } from "./ai-read";
import { DEMAND_LIMIT, type DemandReadResult } from "./types";

const SQL = ["sql", "hql", "pgsql", "tsql"];
const TABLEAU = ["twb", "twbx"];
const POWERBI = ["pbit", "pbix", "bim"];
const AI = ["pdf", "png", "jpg", "jpeg", "gif", "webp", "xlsx", "xlsm", "docx", "pptx", "txt", "md"];

export const DEMAND_EXTENSIONS = [...SQL, ...TABLEAU, ...POWERBI, ...AI];

const ext = (fileName: string) => fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";

export function demandKindSupported(fileName: string): boolean {
  return DEMAND_EXTENSIONS.includes(ext(fileName));
}

/** Files the app reads itself; the rest are read by the AI. */
export function demandNeedsAi(fileName: string): boolean {
  return AI.includes(ext(fileName));
}

export async function collectBytes(chunks: AsyncIterable<Buffer>, limit = DEMAND_LIMIT): Promise<{ buf: Buffer; seen: number }> {
  const parts: Buffer[] = [];
  let kept = 0;
  let seen = 0;
  for await (const c of chunks) {
    seen += c.length;
    if (kept < limit) {
      const take = c.subarray(0, Math.min(c.length, limit - kept));
      parts.push(take);
      kept += take.length;
    }
  }
  return { buf: Buffer.concat(parts), seen };
}

/** Read a demand file of any supported kind. */
export async function readDemand(buf: Buffer, fileName: string, opts: { knownFields: string[]; total?: number; abortSignal?: AbortSignal }): Promise<DemandReadResult> {
  const e = ext(fileName);
  const total = Math.max(opts.total ?? 0, buf.length);
  const tooBig = (r: DemandReadResult) => {
    if (total > buf.length) {
      r.problems.unshift({ place: "whole file", message: `Only the first ${Math.round(buf.length / 1024 / 1024)} MB of the file were read` });
      r.problemCount++;
    }
    r.bytesTotal = total;
    return r;
  };
  if (SQL.includes(e)) return tooBig(readDemandSql(buf.toString("utf8"), fileName));
  if (e === "twb") return tooBig(readTableau(buf.toString("utf8"), fileName));
  if (e === "twbx") {
    const twb = await twbFromTwbx(buf);
    if (!twb) return { kind: "bi", format: "Tableau packaged workbook", readBy: "parsed", summary: "", items: [], problems: [{ place: "whole file", message: "No workbook (.twb) was found inside the package" }], problemCount: 1, bytesTotal: total };
    const r = readTableau(twb, fileName);
    r.format = "Tableau packaged workbook";
    return tooBig(r);
  }
  if (POWERBI.includes(e)) return tooBig(await readPowerBi(buf, fileName));
  return tooBig(await readDemandWithAi(buf, fileName, opts.knownFields, opts.abortSignal));
}
