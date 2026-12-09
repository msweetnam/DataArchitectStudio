import type { ReactNode } from "react";
import { formatDistanceToNowStrict } from "date-fns";

export function ago(iso?: string | null) {
  if (!iso) return "";
  try {
    return formatDistanceToNowStrict(new Date(iso), { addSuffix: true });
  } catch {
    return "";
  }
}

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("`"))
      out.push(
        <code key={`${key}-${i++}`} className="font-mono text-[11.5px] px-1 rounded-sm bg-secondary">
          {t.slice(1, -1)}
        </code>,
      );
    else out.push(<strong key={`${key}-${i++}`} className="font-semibold">{t.slice(2, -2)}</strong>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text, className = "" }: { text: string; className?: string }) {
  const parts = text.split(/```[a-zA-Z]*\n?/);
  return (
    <div className={`space-y-1.5 leading-relaxed ${className}`}>
      {parts.map((part, pi) =>
        pi % 2 === 1 ? (
          <pre key={pi} className="font-mono text-[11.5px] bg-secondary/80 border rounded-sm p-2 overflow-x-auto scroll-thin">
            <Highlight code={part.trimEnd()} />
          </pre>
        ) : (
          part
            .split(/\n{2,}/)
            .filter((b) => b.trim())
            .map((block, bi) => {
              const lines = block.split("\n");
              if (lines.every((l) => /^\s*([-*]|\d+\.)\s/.test(l)))
                return (
                  <ul key={`${pi}-${bi}`} className="pl-4 list-disc marker:text-primary space-y-0.5">
                    {lines.map((l, li) => (
                      <li key={li}>{inline(l.replace(/^\s*([-*]|\d+\.)\s/, ""), `${pi}-${bi}-${li}`)}</li>
                    ))}
                  </ul>
                );
              if (/^#{1,4}\s/.test(block))
                return (
                  <div key={`${pi}-${bi}`} className="font-cond font-semibold text-[13px]">
                    {inline(block.replace(/^#+\s/, ""), `${pi}-${bi}`)}
                  </div>
                );
              return (
                <p key={`${pi}-${bi}`} className="whitespace-pre-wrap">
                  {inline(block, `${pi}-${bi}`)}
                </p>
              );
            })
        ),
      )}
    </div>
  );
}

const KW =
  "select|from|where|create|table|or|replace|view|schema|if|not|exists|primary|key|foreign|references|constraint|unique|null|default|index|on|alter|add|drop|using|partition|by|cluster|comment|is|as|and|insert|into|values|with|tblproperties|options|location|delta|generated|always|identity|check|cascade|set|import|def|return|for|in|true|false|none|lit|cast";
const TYPES =
  "int|integer|bigint|smallint|serial|bigserial|varchar|char|text|numeric|decimal|date|timestamp|timestamptz|boolean|bool|uuid|jsonb|json|float|double|real|string|long|binary|time|interval|bytea|tinyint";
const RE = new RegExp(
  `(--[^\\n]*|#[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|('(?:[^']|'')*'|"(?:[^"\\\\]|\\\\.)*")|\\b(${TYPES})\\b|\\b(${KW})\\b|\\b(\\d+(?:\\.\\d+)?)\\b`,
  "gi",
);

export function Highlight({ code }: { code: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  RE.lastIndex = 0;
  while ((m = RE.exec(code))) {
    if (m.index > last) out.push(code.slice(last, m.index));
    const cls = m[1] ? "tok-com" : m[2] ? "tok-str" : m[3] ? "tok-type" : m[4] ? "tok-kw" : "tok-num";
    out.push(
      <span key={i++} className={cls}>
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push(code.slice(last));
  return <>{out}</>;
}
