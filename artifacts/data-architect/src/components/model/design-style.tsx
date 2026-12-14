import type { DesignView } from "@workspace/api-client-react";

export type DesignStyleId = DesignView["style"];

const SHORT: Record<string, string> = { star: "Star schema", oltp: "OLTP", lakehouse: "Lakehouse", datalake: "Data lake", timeseries: "Time series", document: "Document", keyvalue: "Key-value" };
const ARCHITECT: Record<string, string> = { star: "Kimball architect", oltp: "OLTP architect", lakehouse: "Lakehouse architect", datalake: "Data lake architect", timeseries: "Time series architect", document: "Document architect", keyvalue: "Key-value architect" };
const COLOR: Record<string, string> = {
  star: "text-primary border-primary/40",
  oltp: "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40",
  lakehouse: "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/40",
  datalake: "text-muted-foreground border-border",
  timeseries: "text-[hsl(var(--teal))] border-[hsl(var(--teal))]/40",
  document: "text-primary border-primary/40",
  keyvalue: "text-[hsl(var(--amber))] border-[hsl(var(--amber))]/40",
};

/** Short name of a design style for badges. */
export function styleShort(style: string | null | undefined) {
  return (style && SHORT[style]) || null;
}

/** The architect that designs a style. */
export function styleArchitect(style: string | null | undefined) {
  return (style && ARCHITECT[style]) || "Kimball architect";
}

/** An example of guidance for the architect of a style. */
export function styleGuidanceExample(style: string | null | undefined) {
  if (style === "oltp") return "e.g. customers can have several addresses; keep order status as a reference table";
  if (style === "lakehouse") return "e.g. keep customer history (SCD2) in cleaned; finance needs a daily revenue table";
  if (style === "datalake") return "e.g. web orders arrive as JSON every hour; data science reads curated orders by month";
  if (style === "timeseries") return "e.g. meters report every 15 minutes; keep raw readings 90 days; the dashboard shows daily totals per site";
  if (style === "document") return "e.g. the order screen shows an order with its lines and shipping address; products are shared";
  if (style === "keyvalue") return "e.g. get a customer's orders newest first; look up an order by id; list open orders by status";
  return "e.g. focus on sales and returns; keep customer history (SCD2)";
}

/** A small badge naming a logical model's design style. */
export function StyleBadge({ style, className = "" }: { style: string | null | undefined; className?: string }) {
  const s = styleShort(style);
  if (!s) return null;
  return (
    <span className={`font-mono text-[9.5px] uppercase tracking-wider border rounded-[2px] px-1 ${COLOR[style ?? ""] ?? COLOR.star} ${className}`} data-testid="badge-design-style">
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
