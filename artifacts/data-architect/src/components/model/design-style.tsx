import type { DesignView } from "@workspace/api-client-react";

export type DesignStyleId = DesignView["style"];

/** Short name of a design style for badges. */
export function styleShort(style: string | null | undefined) {
  return style === "oltp" ? "OLTP" : style === "star" ? "Star schema" : null;
}

/** A small badge naming a logical model's design style. */
export function StyleBadge({ style, className = "" }: { style: string | null | undefined; className?: string }) {
  const s = styleShort(style);
  if (!s) return null;
  return (
    <span className={`font-mono text-[9.5px] uppercase tracking-wider border rounded-[2px] px-1 ${style === "oltp" ? "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40" : "text-primary border-primary/40"} ${className}`} data-testid="badge-design-style">
      {s}
    </span>
  );
}

/** Pick the design style (and with it the architect) for a new design or a redesign. */
export function StylePicker({ styles, value, onChange }: { styles: DesignView["styles"]; value: DesignStyleId; onChange: (s: DesignStyleId) => void }) {
  return (
    <fieldset className="block" data-testid="picker-design-style">
      <legend className="eyebrow mb-1">Design style</legend>
      <div className="grid gap-1.5">
        {styles.map((s) => (
          <label key={s.id} className={`flex gap-2 items-start border rounded-sm px-2.5 py-2 cursor-pointer ${value === s.id ? "border-primary bg-primary/5" : "hover:bg-secondary/50"}`} data-testid={`option-style-${s.id}`}>
            <input type="radio" name="design-style" className="mt-0.5 accent-[hsl(var(--primary))]" checked={value === s.id} onChange={() => onChange(s.id)} />
            <span>
              <span className="font-medium text-[12.5px]">{s.label}</span>
              {s.id === "star" && <span className="text-muted-foreground text-[11px]"> · default</span>}
              <span className="block text-[11.5px] text-muted-foreground">{s.description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
