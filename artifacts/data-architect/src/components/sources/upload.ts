import { getAddSourceUrl, getRereadSourceUrl } from "@workspace/api-client-react";
import type { SourceAddResult, SourceRereadResult } from "@workspace/api-client-react";

/** The server reads at most this much of a delimited file to work out its structure; the browser sends only that. */
const DELIMITED_SEND = 64 * 1024 * 1024;
const DELIMITED = /\.(csv|tsv|txt|psv|dat|tab)$/i;

export const ACCEPT = ".csv,.tsv,.txt,.psv,.dat,.tab,.xlsx,.xlsm,.xls,.sql,.ddl,.json,.jsonl,.ndjson,.xml,.xsd";

async function send<T>(url: string, file: File): Promise<T> {
  const body = DELIMITED.test(file.name) && file.size > DELIMITED_SEND ? file.slice(0, DELIMITED_SEND) : file;
  const qs = new URLSearchParams({ fileName: file.name, totalBytes: String(file.size) });
  const res = await fetch(`${url}?${qs}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `${file.name} could not be read (HTTP ${res.status})`);
  return data as T;
}

export const uploadSource = (modelId: number, file: File) => send<SourceAddResult>(getAddSourceUrl(modelId), file);
export const rereadSourceFile = (sourceId: number, file: File) => send<SourceRereadResult>(getRereadSourceUrl(sourceId), file);

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export const KIND_LABEL: Record<string, string> = { csv: "Delimited", excel: "Workbook", ddl: "DDL", json: "JSON", xml: "XML" };
