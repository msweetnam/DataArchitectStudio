import { useState } from "react";
import { Trash2, Plus, X, AlertTriangle, Link2, Unlink } from "lucide-react";
import type { Entity, Relationship, Cardinality, EntityRole } from "@workspace/api-client-react";
import { useWb } from "./ctx";
import { Switch } from "@/components/ui/switch";
import { KeysSection, SubmodelMembership } from "./keys";
import { parseList } from "./domains";
import { EntitySourcesSection, AttributeSourcesSection } from "@/components/design/lineage";
import { ManualChangesSection } from "./manual-marks";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid grid-cols-[86px_1fr] items-center gap-2 min-h-[26px]">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <div className="min-w-0">{children}</div>
    </label>
  );
}

function Commit({ value, onCommit, mono, multiline, list, testId, placeholder }: { value: string; onCommit: (v: string) => void; mono?: boolean; multiline?: boolean; list?: string; testId: string; placeholder?: string }) {
  const [v, setV] = useState(value);
  const cls = `w-full bg-card border rounded-[2px] px-1.5 text-[12px] outline-none focus:border-primary ${mono ? "font-mono" : ""}`;
  const commit = () => { if (v !== value) onCommit(v); };
  if (multiline) return <textarea data-testid={testId} value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onBlur={commit} rows={3} className={`${cls} py-1 resize-y`} />;
  return (
    <input data-testid={testId} value={v} list={list} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setV(value); }} className={`${cls} h-6`} />
  );
}

const ROLES: EntityRole[] = ["entity", "fact", "dimension", "bridge", "reference", "staging", "associative"];
const CARDS: Cardinality[] = ["zero-or-more", "one-or-more", "zero-or-one", "exactly-one"];

function Seg<T extends string>({ value, options, onChange, testId }: { value: T; options: T[]; onChange: (v: T) => void; testId: string }) {
  return (
    <div className="flex flex-wrap gap-px bg-border p-px rounded-[2px]">
      {options.map((o) => (
        <button key={o} type="button" data-testid={`${testId}-${o}`} onClick={() => onChange(o)} className={`flex-1 px-1 h-5 text-[10.5px] font-mono ${value === o ? "bg-foreground text-background" : "bg-card hover:bg-secondary"}`}>{o}</button>
      ))}
    </div>
  );
}

/** Table options the Redshift generator reads; shown as their own section on Redshift diagrams. */
const REDSHIFT_KEYS = ["distStyle", "distKey", "sortKey", "sortStyle", "encode"];
const DIST_STYLES = ["AUTO", "EVEN", "KEY", "ALL"];

function RedshiftOptions({ e, opts, setOpt }: { e: Entity; opts: Record<string, string>; setOpt: (next: Record<string, string>) => void }) {
  const set = (patch: Record<string, string>) => {
    const n = { ...opts };
    for (const [key, val] of Object.entries(patch)) {
      if (val.trim()) n[key] = val.trim();
      else delete n[key];
    }
    setOpt(n);
  };
  const style = (opts["distStyle"] ?? "").toUpperCase() || (opts["distKey"] ? "KEY" : "AUTO");
  const sortStyle = (opts["sortStyle"] ?? "").toLowerCase() === "interleaved" ? "interleaved" : "compound";
  const sel = "w-full h-6 bg-card border rounded-[2px] text-[12px] px-1 font-mono";
  return (
    <div className="pt-2 space-y-1" data-testid="section-redshift-options">
      <div className="eyebrow mb-1">Redshift distribution &amp; sort</div>
      <Field label="Dist style">
        <select data-testid="select-redshift-diststyle" value={style} className={sel} onChange={(x) => set(x.target.value === "KEY" ? { distStyle: "KEY" } : { distStyle: x.target.value, distKey: "" })}>
          {DIST_STYLES.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </Field>
      <Field label="Dist key">
        <select data-testid="select-redshift-distkey" value={opts["distKey"] ?? ""} className={sel} onChange={(x) => set(x.target.value ? { distStyle: "KEY", distKey: x.target.value } : { distKey: "", distStyle: style === "KEY" ? "AUTO" : style })}>
          <option value="">(none)</option>
          {opts["distKey"] && !e.attributes.some((a) => a.name === opts["distKey"]) && <option value={opts["distKey"]}>{opts["distKey"]} (not a column)</option>}
          {e.attributes.map((a) => <option key={a.id} value={a.name}>{a.name}</option>)}
        </select>
      </Field>
      <Field label="Sort key"><Commit key={`sk${e.id}${opts["sortKey"] ?? ""}`} value={opts["sortKey"] ?? ""} mono list={`rs-cols-${e.id}`} testId="input-redshift-sortkey" placeholder="col1, col2 or AUTO" onCommit={(x) => set({ sortKey: x })} /></Field>
      <datalist id={`rs-cols-${e.id}`}>{["AUTO", ...e.attributes.map((a) => a.name)].map((n) => <option key={n} value={n} />)}</datalist>
      <Field label="Sort style"><Seg value={sortStyle} options={["compound", "interleaved"]} testId="seg-redshift-sortstyle" onChange={(v) => set({ sortStyle: v === "interleaved" ? "interleaved" : "" })} /></Field>
      <Field label="Encoding"><Commit key={`enc${e.id}${opts["encode"] ?? ""}`} value={opts["encode"] ?? ""} mono testId="input-redshift-encode" placeholder="AUTO, or col=zstd, col2=az64" onCommit={(x) => set({ encode: x.trim().toUpperCase() === "AUTO" ? "" : x })} /></Field>
    </div>
  );
}

/** Table options the Athena and EMR generators read; shown as their own section on S3 data lake diagrams. */
const S3_KEYS = ["tableFormat", "partitionBy", "location", "compression"];
const S3_FORMATS = ["iceberg", "parquet", "orc"];
const S3_COMPRESSIONS = ["", "snappy", "zstd", "gzip"];

function S3Options({ e, opts, setOpt, family }: { e: Entity; opts: Record<string, string>; setOpt: (next: Record<string, string>) => void; family: string }) {
  const set = (patch: Record<string, string>) => {
    const n = { ...opts };
    for (const [key, val] of Object.entries(patch)) {
      if (val.trim()) n[key] = val.trim();
      else delete n[key];
    }
    setOpt(n);
  };
  const format = (opts["tableFormat"] ?? "").toLowerCase() || "iceberg";
  const iceberg = format === "iceberg";
  const sel = "w-full h-6 bg-card border rounded-[2px] text-[12px] px-1 font-mono";
  const db = (e.schemaName || "default").toLowerCase();
  const day = family === "athena" ? "day" : "days";
  const dateCols = e.attributes.filter((a) => /date|time/i.test(a.dataType)).map((a) => a.name);
  const suggestions = [
    ...e.attributes.map((a) => a.name),
    ...(iceberg ? [...dateCols.map((c) => `${day}(${c})`), ...dateCols.map((c) => `${family === "athena" ? "month" : "months"}(${c})`), ...e.attributes.filter((a) => a.isPrimaryKey).map((a) => `bucket(16, ${a.name})`)] : []),
  ];
  return (
    <div className="pt-2 space-y-1" data-testid="section-s3-options">
      <div className="eyebrow mb-1">S3 table (Glue catalog)</div>
      <Field label="Format"><Seg value={S3_FORMATS.includes(format) ? format : "iceberg"} options={S3_FORMATS} testId="seg-s3-format" onChange={(v) => set({ tableFormat: v })} /></Field>
      <Field label="Partition by"><Commit key={`pb${e.id}${opts["partitionBy"] ?? ""}`} value={opts["partitionBy"] ?? ""} mono list={`s3-part-${e.id}`} testId="input-s3-partitionby" placeholder={iceberg ? `col, ${day}(col), bucket(16, col)` : "col1, col2"} onCommit={(x) => set({ partitionBy: x })} /></Field>
      <datalist id={`s3-part-${e.id}`}>{suggestions.map((n) => <option key={n} value={n} />)}</datalist>
      <Field label="Location"><Commit key={`loc${e.id}${opts["location"] ?? ""}`} value={opts["location"] ?? ""} mono testId="input-s3-location" placeholder={`s3://your-data-lake-bucket/${db}/${e.name.toLowerCase()}/`} onCommit={(x) => set({ location: x })} /></Field>
      <Field label="Compression">
        <select data-testid="select-s3-compression" value={opts["compression"] ?? ""} className={sel} onChange={(x) => set({ compression: x.target.value })}>
          {S3_COMPRESSIONS.map((c) => <option key={c} value={c}>{c || "(default)"}</option>)}
        </select>
      </Field>
      <p className="text-[10.5px] text-muted-foreground leading-snug">
        {iceberg ? "Iceberg partitions can use transforms (year, month, day, hour, bucket, truncate)." : "Parquet and ORC partitions are folders: plain columns only."} Leave the location empty to use the bucket placeholder in the script.
      </p>
    </div>
  );
}

function EntityProps({ e }: { e: Entity }) {
  const { ops, confirm, select, findingsByEntity, isPhysical, modelId, targetFamily } = useWb();
  const [k, setK] = useState("");
  const [v, setV] = useState("");
  const opts = e.options ?? {};
  const setOpt = (next: Record<string, string>) => ops.updateEntity(e.id, { options: next });
  const redshift = isPhysical && targetFamily === "redshift";
  const s3 = isPhysical && (targetFamily === "athena" || targetFamily === "emr");
  const listed = Object.entries(opts).filter(([key]) => !(redshift && REDSHIFT_KEYS.includes(key)) && !(s3 && S3_KEYS.includes(key)));
  const fs = findingsByEntity.get(e.id) ?? [];
  return (
    <div className="space-y-1">
      <Field label="Name"><Commit key={`n${e.id}${e.name}`} value={e.name} testId="input-prop-entity-name" mono onCommit={(x) => x.trim() && ops.updateEntity(e.id, { name: x.trim() })} /></Field>
      <Field label="Schema"><Commit key={`s${e.id}${e.schemaName}`} value={e.schemaName ?? ""} testId="input-prop-entity-schema" mono placeholder={isPhysical ? "public" : "-"} onCommit={(x) => ops.updateEntity(e.id, { schemaName: x || null })} /></Field>
      <Field label="Role"><select data-testid="select-prop-entity-role" value={e.role} onChange={(x) => ops.updateEntity(e.id, { role: x.target.value as EntityRole })} className="w-full h-6 bg-card border rounded-[2px] text-[12px] px-1">{ROLES.map((r) => <option key={r} value={r}>{r}</option>)}</select></Field>
      <Field label="Definition"><Commit key={`d${e.id}${e.definition}`} value={e.definition} multiline testId="input-prop-entity-definition" onCommit={(x) => ops.updateEntity(e.id, { definition: x })} /></Field>
      <div className="pt-2">
        <div className="eyebrow mb-1">Physical options</div>
        <div className="border rounded-[2px] bg-card">
          {listed.map(([key, val]) => (
            <div key={key} className="grid grid-cols-[1fr_1.3fr_18px] gap-1 items-center px-1 border-b last:border-0 h-6">
              <span className="font-mono text-[11px] truncate">{key}</span>
              <Commit key={`o${key}${val}`} value={val} mono testId={`input-prop-option-${key}`} onCommit={(x) => setOpt({ ...opts, [key]: x })} />
              <button onClick={() => { const n = { ...opts }; delete n[key]; setOpt(n); }} className="text-muted-foreground hover:text-destructive" data-testid={`button-remove-option-${key}`}><X className="w-3 h-3" /></button>
            </div>
          ))}
          <form className="grid grid-cols-[1fr_1.3fr_18px] gap-1 items-center px-1 h-7" onSubmit={(x) => { x.preventDefault(); if (k.trim()) { setOpt({ ...opts, [k.trim()]: v }); setK(""); setV(""); } }}>
            <input value={k} onChange={(x) => setK(x.target.value)} placeholder="partitionBy" list="opt-keys" className="h-5 bg-transparent font-mono text-[11px] outline-none" data-testid="input-new-option-key" />
            <input value={v} onChange={(x) => setV(x.target.value)} placeholder="value" className="h-5 bg-transparent font-mono text-[11px] outline-none" data-testid="input-new-option-value" />
            <button type="submit" className="text-muted-foreground hover:text-primary" data-testid="button-add-option"><Plus className="w-3 h-3" /></button>
          </form>
          <datalist id="opt-keys">{(redshift || s3 ? ["scdType"] : ["partitionBy", "clusterBy", "distribution", "tablespace", "scdType", "fillfactor", "zorderBy", "storage"]).map((o) => <option key={o} value={o} />)}</datalist>
        </div>
      </div>
      {redshift && <RedshiftOptions e={e} opts={opts} setOpt={setOpt} />}
      {s3 && <S3Options e={e} opts={opts} setOpt={setOpt} family={targetFamily!} />}
      {!isPhysical && <ManualChangesSection entityId={e.id} label={e.name} />}
      {!isPhysical && <EntitySourcesSection modelId={modelId} entityId={e.id} />}
      <KeysSection e={e} />
      <SubmodelMembership e={e} />
      {fs.length > 0 && <div className="pt-2 space-y-1">{fs.map((f) => <div key={f.id} className="flex gap-1.5 text-[11.5px]"><AlertTriangle className="w-3 h-3 mt-0.5 text-primary shrink-0" />{f.message}</div>)}</div>}
      <div className="flex gap-1 pt-3">
        <button className="flex-1 h-6 border rounded-[2px] text-[11.5px] hover:bg-secondary flex items-center justify-center gap-1" data-testid="button-prop-add-attr" onClick={() => ops.createAttribute(e.id, { name: `new_column_${e.attributes.length + 1}`, dataType: isPhysical ? "varchar(100)" : "String(100)", nullable: true, ordinal: e.attributes.length + 1 }, (id) => select({ type: "attribute", id, entityId: e.id }))}><Plus className="w-3 h-3" /> Attribute</button>
        <button className="h-6 px-2 border border-destructive/40 text-destructive rounded-[2px] hover:bg-destructive hover:text-destructive-foreground" data-testid="button-prop-delete-entity" onClick={() => confirm(`Delete ${e.name}?`, () => ops.deleteEntity(e.id, () => select(null)))}><Trash2 className="w-3 h-3" /></button>
      </div>
    </div>
  );
}

function AttrProps({ e, id }: { e: Entity; id: number }) {
  const { ops, confirm, select, typeSuggestions, findingsByAttr, domains, isPhysical, openDomain, modelId } = useWb();
  const a = e.attributes.find((x) => x.id === id);
  if (!a) return <div className="text-muted-foreground">Attribute no longer exists.</div>;
  const fs = findingsByAttr.get(a.id) ?? [];
  const dom = a.domainId ? domains.find((d) => d.id === a.domainId) : undefined;
  // Fields a bound domain controls are read-only here; physical columns keep their own type.
  const bound = !!dom;
  const typeLocked = bound && !isPhysical;
  const toggles: [string, boolean, (v: boolean) => void, boolean][] = [
    ["Primary key", a.isPrimaryKey, (v) => ops.updateAttribute(a.id, { isPrimaryKey: v, ...(v ? { nullable: false } : {}) }), false],
    ["Nullable", a.nullable, (v) => ops.updateAttribute(a.id, { nullable: v }), bound],
    ["Unique", a.isUnique, (v) => ops.updateAttribute(a.id, { isUnique: v }), false],
  ];
  const ro = "w-full h-6 px-1.5 flex items-center bg-secondary/50 border border-dashed rounded-[2px] font-mono text-[12px] text-muted-foreground truncate";
  return (
    <div className="space-y-1">
      <div className="font-mono text-[10.5px] text-muted-foreground pb-1">{e.name}.{a.name}{a.isForeignKey && <span className="ml-1 text-[hsl(var(--teal))]">FK (migrated)</span>}</div>
      <Field label="Name"><Commit key={`n${a.id}${a.name}`} value={a.name} mono testId="input-prop-attr-name" onCommit={(x) => x.trim() && ops.updateAttribute(a.id, { name: x.trim() })} /></Field>
      <Field label="Domain">
        <div className="flex gap-1 items-center">
          <select data-testid="select-prop-attr-domain" value={a.domainId ?? ""} onChange={(x) => {
            const v = x.target.value;
            if (v === "__new") openDomain("new");
            else ops.updateAttribute(a.id, { domainId: v ? Number(v) : null });
          }} className="flex-1 min-w-0 h-6 bg-card border rounded-[2px] text-[12px] px-1">
            <option value="">(none)</option>
            {domains.map((d) => <option key={d.id} value={d.id}>{d.name} · {d.dataType}</option>)}
            <option value="__new">New domain…</option>
          </select>
          {dom && <button title={`Edit domain ${dom.name}`} onClick={() => openDomain(dom.id)} className="text-muted-foreground hover:text-primary" data-testid="button-edit-attr-domain"><Link2 className="w-3.5 h-3.5" /></button>}
          {dom && <button title="Unbind from domain (keeps current values)" onClick={() => ops.updateAttribute(a.id, { domainId: null })} className="text-muted-foreground hover:text-destructive" data-testid="button-unbind-domain"><Unlink className="w-3.5 h-3.5" /></button>}
        </div>
      </Field>
      <Field label="Data type">{typeLocked ? <div className={ro} title={`Set by domain ${dom!.name}`} data-testid="text-prop-attr-type">{a.dataType}</div> : <Commit key={`t${a.id}${a.dataType}`} value={a.dataType} mono list="type-sugg" testId="input-prop-attr-type" onCommit={(x) => x.trim() && ops.updateAttribute(a.id, { dataType: x.trim() })} />}</Field>
      <datalist id="type-sugg">{typeSuggestions.map((t) => <option key={t} value={t} />)}</datalist>
      {toggles.map(([l, val, fn, locked]) => (
        <Field key={l} label={l}><Switch checked={val} disabled={locked} onCheckedChange={fn} data-testid={`switch-prop-${l.toLowerCase().replace(" ", "-")}`} className="scale-75 origin-left" /></Field>
      ))}
      <Field label="Default">{bound ? <div className={ro}>{a.defaultValue ?? "none"}</div> : <Commit key={`d${a.id}${a.defaultValue}`} value={a.defaultValue ?? ""} mono testId="input-prop-attr-default" placeholder="none" onCommit={(x) => ops.updateAttribute(a.id, { defaultValue: x || null })} />}</Field>
      <Field label="Allowed">{bound ? <div className={ro}>{a.allowedValues.join(", ") || "any"}</div> : <Commit key={`v${a.id}${a.allowedValues.join(",")}`} value={a.allowedValues.join(", ")} mono testId="input-prop-attr-allowed" placeholder="any (comma separated list)" onCommit={(x) => ops.updateAttribute(a.id, { allowedValues: parseList(x) })} />}</Field>
      <Field label="Check">{bound ? <div className={ro}>{a.checkExpression ?? "none"}</div> : <Commit key={`c${a.id}${a.checkExpression}`} value={a.checkExpression ?? ""} mono testId="input-prop-attr-check" placeholder={`${a.name} > 0`} onCommit={(x) => ops.updateAttribute(a.id, { checkExpression: x.trim() || null })} />}</Field>
      <Field label="Definition"><Commit key={`def${a.id}${a.definition}`} value={a.definition} multiline testId="input-prop-attr-definition" onCommit={(x) => ops.updateAttribute(a.id, { definition: x })} /></Field>
      {!isPhysical && <ManualChangesSection entityId={e.id} attributeId={a.id} label={`${e.name}.${a.name}`} />}
      <AttributeSourcesSection modelId={modelId} attributeId={a.id} isPhysical={isPhysical} />
      {bound && <p className="text-[10.5px] text-muted-foreground leading-snug">Nullability, default, allowed values and check{isPhysical ? "" : ", and data type"} come from domain <span className="font-mono">{dom!.name}</span>. Edit the domain or unbind to change them.</p>}
      {fs.length > 0 && <div className="pt-2 space-y-1">{fs.map((f) => <div key={f.id} className="flex gap-1.5 text-[11.5px]"><AlertTriangle className="w-3 h-3 mt-0.5 text-primary shrink-0" /><span>{f.message}{f.suggestion && <span className="block text-muted-foreground">{f.suggestion}</span>}</span></div>)}</div>}
      <div className="flex gap-1 pt-3">
        <button className="flex-1 h-6 border rounded-[2px] text-[11.5px] hover:bg-secondary" onClick={() => select({ type: "entity", id: e.id })}>Back to {e.name}</button>
        <button className="h-6 px-2 border border-destructive/40 text-destructive rounded-[2px] hover:bg-destructive hover:text-destructive-foreground" data-testid="button-prop-delete-attr" onClick={() => confirm(`Delete ${e.name}.${a.name}?`, () => ops.deleteAttribute(a.id, () => select({ type: "entity", id: e.id })))}><Trash2 className="w-3 h-3" /></button>
      </div>
    </div>
  );
}

function RelProps({ r, entities }: { r: Relationship; entities: Entity[] }) {
  const { ops, confirm, select } = useWb();
  const p = entities.find((e) => e.id === r.parentEntityId);
  const c = entities.find((e) => e.id === r.childEntityId);
  const attrName = (ent: Entity | undefined, id: number) => ent?.attributes.find((a) => a.id === id)?.name ?? `#${id}`;
  return (
    <div className="space-y-1">
      <div className="font-mono text-[11px] pb-1"><span className="text-primary">{p?.name}</span> <span className="text-muted-foreground">parent to child</span> <span className="text-primary">{c?.name}</span></div>
      <Field label="Name"><Commit key={`n${r.id}${r.name}`} value={r.name} mono testId="input-prop-rel-name" onCommit={(x) => ops.updateRelationship(r.id, { name: x })} /></Field>
      <Field label="Type"><Seg value={r.identifying ? "identifying" : "non-identifying"} options={["identifying", "non-identifying"]} testId="seg-rel-type" onChange={(v) => ops.updateRelationship(r.id, { identifying: v === "identifying" })} /></Field>
      <Field label="Cardinality"><Seg value={r.cardinality} options={CARDS} testId="seg-rel-card" onChange={(v) => ops.updateRelationship(r.id, { cardinality: v })} /></Field>
      <Field label="Parent optional"><Switch checked={r.parentOptional} onCheckedChange={(v) => ops.updateRelationship(r.id, { parentOptional: v })} className="scale-75 origin-left" data-testid="switch-rel-parent-optional" /></Field>
      <div className="pt-2">
        <div className="eyebrow mb-1">Key migration</div>
        <div className="border rounded-[2px] bg-card font-mono text-[11px]">
          {r.columnPairs.map((cp, i) => <div key={i} className="px-1.5 h-5 flex items-center border-b last:border-0">{attrName(p, cp.parentAttributeId)} <span className="mx-1 text-muted-foreground">to</span> {attrName(c, cp.childAttributeId)}</div>)}
          {r.columnPairs.length === 0 && <div className="px-1.5 h-5 text-muted-foreground">No column pairs</div>}
        </div>
      </div>
      <button className="mt-3 h-6 px-2 border border-destructive/40 text-destructive rounded-[2px] hover:bg-destructive hover:text-destructive-foreground text-[11.5px] flex items-center gap-1" data-testid="button-prop-delete-rel" onClick={() => confirm(`Delete relationship ${p?.name} to ${c?.name}?`, () => ops.deleteRelationship(r.id, () => select(null)))}><Trash2 className="w-3 h-3" /> Delete relationship</button>
    </div>
  );
}

export function Properties({ entities, relationships }: { entities: Entity[]; relationships: Relationship[] }) {
  const { selection } = useWb();
  let body: React.ReactNode = (
    <div className="text-muted-foreground text-[12px] leading-relaxed">
      Select an entity, attribute or relationship.
      <div className="mt-3 font-mono text-[10.5px] space-y-0.5">
        {[["N", "new entity"], ["R", "new relationship"], ["L", "repeat last layout"], ["F", "fit to screen"], ["Del", "delete selection"], ["Ctrl Z", "undo"], ["Shift drag", "box select"]].map(([k, d]) => (
          <div key={k}><kbd className="inline-block min-w-[52px] border rounded-[2px] px-1 bg-card text-foreground">{k}</kbd> {d}</div>
        ))}
      </div>
    </div>
  );
  let title = "Properties";
  if (selection?.type === "entity") {
    const e = entities.find((x) => x.id === selection.id);
    if (e) { title = "Entity"; body = <EntityProps key={e.id} e={e} />; }
  } else if (selection?.type === "attribute") {
    const e = entities.find((x) => x.id === selection.entityId);
    if (e) { title = "Attribute"; body = <AttrProps key={selection.id} e={e} id={selection.id} />; }
  } else if (selection?.type === "relationship") {
    const r = relationships.find((x) => x.id === selection.id);
    if (r) { title = "Relationship"; body = <RelProps key={r.id} r={r} entities={entities} />; }
  }
  return (
    <div className="h-full flex flex-col">
      <div className="h-7 px-2 border-b flex items-center"><span className="eyebrow">{title}</span></div>
      <div className="flex-1 overflow-y-auto scroll-thin p-2">{body}</div>
    </div>
  );
}
