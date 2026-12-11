import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Plus, Trash2, Pencil, Save, X } from "lucide-react";
import {
  useGetTarget,
  getGetTargetQueryKey,
  useUpdateTarget,
  useCreatePractice,
  useUpdatePractice,
  useDeletePractice,
  getListTargetsQueryKey,
} from "@workspace/api-client-react";
import type { Practice, TypeMapping } from "@workspace/api-client-react";
import { PageHeader, Btn } from "@/components/shell";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Markdown } from "@/lib/text";
import { useToast } from "@/hooks/use-toast";

type Draft = { id?: number; title: string; category: string; content: string; enabled: boolean };

export default function TargetDetail() {
  const { targetId = "" } = useParams();
  const qc = useQueryClient();
  const { toast } = useToast();
  const target = useGetTarget(targetId, { query: { enabled: !!targetId, queryKey: getGetTargetQueryKey(targetId) } });
  const update = useUpdateTarget();
  const createP = useCreatePractice();
  const updateP = useUpdatePractice();
  const deleteP = useDeletePractice();
  const [persona, setPersona] = useState("");
  const [naming, setNaming] = useState("");
  const [description, setDescription] = useState("");
  const [maps, setMaps] = useState<TypeMapping[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [cat, setCat] = useState<string>("all");
  const init = useRef<string | null>(null);
  const t = target.data;

  useEffect(() => {
    if (t && init.current !== t.id) {
      init.current = t.id;
      setPersona(t.persona);
      setNaming(t.namingConventions);
      setDescription(t.description);
      setMaps(t.typeMappings);
    }
  }, [t]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: getGetTargetQueryKey(targetId) });
    qc.invalidateQueries({ queryKey: getListTargetsQueryKey() });
  };

  if (target.isLoading) return <div className="p-6 space-y-3"><Skeleton className="h-10 w-72" /><Skeleton className="h-64" /></div>;
  if (!t) return <div className="p-6">Target not found. <button className="text-primary underline" onClick={() => target.refetch()}>Retry</button></div>;

  const logical = t.family === "logical";
  const dirty = persona !== t.persona || naming !== t.namingConventions || description !== t.description || JSON.stringify(maps) !== JSON.stringify(t.typeMappings);
  const save = () =>
    update.mutate(
      { targetId, data: { persona, namingConventions: naming, description, typeMappings: maps.filter((m) => m.logicalType.trim()) } },
      { onSuccess: () => { refresh(); toast({ title: "Knowledge pack saved" }); } },
    );
  const cats = Array.from(new Set(t.practices.map((p) => p.category)));
  const practices = t.practices.filter((p) => cat === "all" || p.category === cat).sort((a, b) => a.ordinal - b.ordinal);

  const savePractice = () => {
    if (!draft) return;
    const done = { onSuccess: () => { refresh(); setDraft(null); } };
    if (draft.id) updateP.mutate({ practiceId: draft.id, data: { title: draft.title, category: draft.category, content: draft.content, enabled: draft.enabled } }, done);
    else createP.mutate({ targetId, data: { title: draft.title, category: draft.category, content: draft.content, enabled: draft.enabled } }, done);
  };

  return (
    <div className="h-full overflow-y-auto scroll-thin">
      <PageHeader eyebrow={logical ? "Logical architect" : `Target architect · ${t.family}`} title={t.name}>
        <Link href="/targets" className="inline-flex items-center text-[12px] text-muted-foreground hover:text-foreground mr-2"><ChevronLeft className="w-3.5 h-3.5" /> All architects</Link>
        <Btn variant="primary" className="h-8" disabled={!dirty || update.isPending} onClick={save} data-testid="button-save-target"><Save className="w-3.5 h-3.5" /> {update.isPending ? "Saving" : dirty ? "Save changes" : "Saved"}</Btn>
      </PageHeader>
      <div className="grid xl:grid-cols-2 gap-6 p-6">
        <div className="space-y-5">
          <label className="block"><span className="eyebrow">Description</span><Input className="mt-1 h-8" value={description} onChange={(e) => setDescription(e.target.value)} data-testid="input-target-description" /></label>
          <label className="block"><span className="eyebrow">Persona · system prompt</span><Textarea className="mt-1 font-mono text-[12px] min-h-[180px] bg-card" value={persona} onChange={(e) => setPersona(e.target.value)} data-testid="input-persona" /></label>
          <label className="block"><span className="eyebrow">Naming conventions · markdown</span><Textarea className="mt-1 font-mono text-[12px] min-h-[180px] bg-card" value={naming} onChange={(e) => setNaming(e.target.value)} data-testid="input-naming" /></label>
          {logical && <div className="text-[12px] text-muted-foreground border-l-2 border-primary/50 pl-2">This architect designs every model's logical model from its sources and demand. The platform architects then implement that design for their platform.</div>}
          {!logical && <div>
            <div className="flex items-center justify-between mb-1"><span className="eyebrow">Type mapping</span><Btn onClick={() => setMaps([...maps, { logicalType: "", physicalType: "", notes: "" }])} data-testid="button-add-mapping"><Plus className="w-3 h-3" /> Row</Btn></div>
            <div className="border rounded-sm bg-card">
              <div className="grid grid-cols-[1fr_1fr_1.4fr_28px] border-b eyebrow px-2 py-1 gap-2"><span>Logical</span><span>Physical</span><span>Notes</span><span /></div>
              {maps.map((m, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_1.4fr_28px] gap-2 px-2 py-0.5 border-b last:border-0 items-center">
                  {(["logicalType", "physicalType", "notes"] as const).map((k) => (
                    <input key={k} data-testid={`input-mapping-${k}-${i}`} value={m[k] ?? ""} onChange={(e) => setMaps(maps.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)))} className={`bg-transparent h-7 outline-none focus:bg-secondary px-1 rounded-sm ${k !== "notes" ? "font-mono text-[12px]" : "text-[12px]"}`} />
                  ))}
                  <button onClick={() => setMaps(maps.filter((_, j) => j !== i))} className="text-muted-foreground hover:text-destructive" data-testid={`button-remove-mapping-${i}`}><X className="w-3.5 h-3.5" /></button>
                </div>
              ))}
              {maps.length === 0 && <div className="p-3 text-muted-foreground text-[12px]">No mappings; the architect will use judgement.</div>}
            </div>
          </div>}
        </div>
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="eyebrow">Best practices · {t.enabledPracticeCount}/{t.practiceCount} enabled</span>
            <Btn variant="outline" onClick={() => setDraft({ title: "", category: cat === "all" ? "naming" : cat, content: "", enabled: true })} data-testid="button-add-practice"><Plus className="w-3 h-3" /> Practice</Btn>
          </div>
          <div className="flex flex-wrap gap-1 mb-2">
            {["all", ...cats].map((c) => <button key={c} onClick={() => setCat(c)} className={`font-mono text-[10.5px] px-1.5 py-0.5 rounded-[2px] border ${cat === c ? "bg-foreground text-background border-foreground" : "hover:bg-secondary"}`}>{c}</button>)}
          </div>
          <div className="space-y-1.5">
            {practices.map((p: Practice) => (
              <div key={p.id} className={`border rounded-sm bg-card p-3 ${p.enabled ? "" : "opacity-55"}`} data-testid={`card-practice-${p.id}`}>
                <div className="flex items-start gap-2">
                  <span className="font-mono text-[9.5px] uppercase tracking-wider text-primary mt-0.5 w-20 shrink-0">{p.category}</span>
                  <span className="font-medium flex-1">{p.title}</span>
                  <Switch checked={p.enabled} onCheckedChange={(v) => updateP.mutate({ practiceId: p.id, data: { enabled: v } }, { onSuccess: refresh })} data-testid={`switch-practice-${p.id}`} />
                  <button className="text-muted-foreground hover:text-foreground" onClick={() => setDraft({ id: p.id, title: p.title, category: p.category, content: p.content, enabled: p.enabled })} data-testid={`button-edit-practice-${p.id}`}><Pencil className="w-3.5 h-3.5" /></button>
                  <button className="text-muted-foreground hover:text-destructive" onClick={() => { if (confirm(`Delete "${p.title}"?`)) deleteP.mutate({ practiceId: p.id }, { onSuccess: refresh }); }} data-testid={`button-delete-practice-${p.id}`}><Trash2 className="w-3.5 h-3.5" /></button>
                </div>
                <Markdown text={p.content} className="text-[12px] text-muted-foreground mt-1.5 pl-[88px]" />
              </div>
            ))}
            {practices.length === 0 && <div className="border border-dashed rounded-sm p-6 text-center text-muted-foreground text-[12px]">No practices in this category.</div>}
          </div>
        </div>
      </div>
      <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle className="font-cond">{draft?.id ? "Edit practice" : "New practice"}</DialogTitle></DialogHeader>
          {draft && (
            <div className="space-y-2">
              <Input className="h-8" placeholder="Title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} data-testid="input-practice-title" />
              <Input className="h-8 font-mono" placeholder="Category (naming, types, keys, kimball, performance...)" list="practice-cats" value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} data-testid="input-practice-category" />
              <datalist id="practice-cats">{["naming", "types", "keys", "kimball", "performance", "partitioning", ...cats].map((c) => <option key={c} value={c} />)}</datalist>
              <Textarea className="font-mono text-[12px] min-h-[200px]" placeholder="Markdown guidance the architect follows" value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} data-testid="input-practice-content" />
              <label className="flex items-center gap-2 text-[12px]"><Switch checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} /> Enabled</label>
            </div>
          )}
          <DialogFooter>
            <Btn variant="outline" onClick={() => setDraft(null)}>Cancel</Btn>
            <Btn variant="primary" disabled={!draft?.title.trim() || !draft?.content.trim() || createP.isPending || updateP.isPending} onClick={savePractice} data-testid="button-save-practice">Save practice</Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
