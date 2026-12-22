import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowRight, Check, ChevronRight, Cpu, Database, FilePlus2, GitBranch, Layers3, LayoutGrid, Plus, Search, Settings2, ShieldCheck, X } from "lucide-react";
import "./DraftingLedger.css";

type Model = { id: number; name: string; description: string; entities: number; diagrams: number; targets: string[]; updated: string };
const seed: Model[] = [
  { id: 1, name: "TestOneDomain", description: "Another test to see what can be done with large domains", entities: 94, diagrams: 0, targets: [], updated: "3 hours ago" },
  { id: 2, name: "Insurance Test", description: "A test model build", entities: 554, diagrams: 1, targets: ["Azure OneLake"], updated: "4 hours ago" },
  { id: 3, name: "test2, just the sources", description: "Just use the source files rather than the demand", entities: 0, diagrams: 0, targets: [], updated: "11 days ago" },
  { id: 4, name: "test", description: "Exploring a lakehouse design", entities: 8, diagrams: 1, targets: ["Azure OneLake"], updated: "11 days ago" },
  { id: 5, name: "Sources demo", description: "Six source files of different kinds: CSV, Excel, and more", entities: 11, diagrams: 1, targets: ["PostgreSQL"], updated: "12 days ago" },
  { id: 6, name: "Retail sources and demand (sample)", description: "A CRM export and ERP schema both hold customer data", entities: 6, diagrams: 1, targets: ["PostgreSQL"], updated: "12 days ago" },
  { id: 7, name: "Sales demand demo", description: "Sales and cost ledgers as sources, with analyst demand", entities: 6, diagrams: 1, targets: ["PostgreSQL"], updated: "12 days ago" },
  { id: 8, name: "Retail Orders (sample)", description: "A small order-management system: its schema and relationships", entities: 6, diagrams: 3, targets: ["Azure OneLake", "PostgreSQL"], updated: "12 days ago" },
];
const events = [
  { table: "dim_loss_segment", target: "fact_weekly_qtd_earned_premium_snapshot", type: "non-identifying, zero-or-more" },
  { table: "dim_date", target: "fact_weekly_qtd_earned_premium_snapshot", type: "non-identifying, zero-or-more" },
  { table: "dim_loss_segment", target: "fact_weekly_qtd_loss_snapshot", type: "non-identifying, zero-or-more" },
  { table: "dim_date", target: "fact_weekly_qtd_loss_snapshot", type: "non-identifying, zero-or-more" },
];
const architects = [
  { name: "PostgreSQL", description: "Relational schemas, constraints, and explicit relationships", count: 4 },
  { name: "Azure OneLake", description: "Microsoft Fabric · Lakehouse and analytical designs", count: 4 },
  { name: "Amazon Redshift", description: "Warehouse-native physical design", count: 0 },
  { name: "Amazon Athena", description: "S3 + Glue · Query-ready lake structures", count: 0 },
  { name: "Amazon EMR", description: "Spark on S3 + Glue · Distributed processing", count: 0 },
];

export default function DraftingLedger() {
  const [models, setModels] = useState(seed);
  const [selectedId, setSelectedId] = useState<number | null>(2);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("All models");
  const [sort, setSort] = useState("Recently updated");
  const [modal, setModal] = useState<"new" | "architects" | "settings" | "model" | "activity" | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [target, setTarget] = useState("Not assigned");
  const [provider, setProvider] = useState("OpenAI");
  const [policy, setPolicy] = useState("Preserve manual changes");
  const [toast, setToast] = useState("");
  const selected = models.find(model => model.id === selectedId) || models[0];
  const visible = models.filter(model => `${model.name} ${model.description} ${model.targets.join(" ")}`.toLowerCase().includes(search.toLowerCase()) && (filter === "All models" || (filter === "With physical designs" ? model.diagrams > 0 : model.diagrams === 0))).sort((a, b) => sort === "Name A–Z" ? a.name.localeCompare(b.name) : sort === "Most entities" ? b.entities - a.entities : models.indexOf(a) - models.indexOf(b));
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(""), 4500); return () => window.clearTimeout(timer); }, [toast]);
  useEffect(() => { const close = (event: KeyboardEvent) => { if (event.key === "Escape") setModal(null); }; window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close); }, []);
  const openNew = () => { setName(""); setDescription(""); setTarget("Not assigned"); setModal("new"); };
  const exportModel = () => {
    const contents = JSON.stringify({ name: selected.name, description: selected.description, logicalEntities: selected.entities, physicalDiagrams: selected.diagrams, targets: selected.targets, note: "Isolated layout preview; full schema is available in the live studio." }, null, 2);
    const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = `${selected.name.replace(/[^a-z0-9]/gi, "-").toLowerCase()}-summary.json`; anchor.click(); URL.revokeObjectURL(url);
    setToast("Model summary downloaded.");
  };
  const activityItems = (full = false) => <div className={full ? "dl-full-events" : "dl-events"}>{events.map((event, index) => <div className="dl-event" key={`${event.table}-${event.target}`}><div className="dl-event-meta"><span className="dl-actor">ARCHITECT</span><span>3 hours ago</span></div><button onClick={() => { setSelectedId(2); setModal("model"); }}>Related <strong>{event.table}</strong> to {event.target.replaceAll("_", " ")}{full && <span> ({event.type})</span>}.</button><small className="dl-mono">Logical Model <span style={{ marginLeft: 8, opacity: .6 }}>/{String(index + 1).padStart(2, "0")}</span></small></div>)}</div>;

  return <div className="drafting-ledger">
    <header className="dl-top">
      <div className="dl-brand"><div className="dl-logo" aria-hidden="true"><span /></div><div>DATA ARCHITECT<small>STUDIO / WORKSPACE</small></div></div>
      <nav className="dl-navigation" aria-label="Main navigation">
        <button className="active" onClick={() => { setModal(null); setFilter("All models"); setSearch(""); }}><LayoutGrid size={14} />Workspace</button>
        <button onClick={() => setModal("architects")}><Cpu size={14} />Architects</button>
        <button onClick={() => setModal("settings")}><Settings2 size={14} />AI provider</button>
      </nav>
      <div className="dl-health dl-mono"><i /> LOCAL STUDIO PREVIEW</div><div className="dl-avatar dl-mono" title="Studio workspace">DA</div>
    </header>
    <main className="dl-body">
      <div className="dl-heading"><div><div className="dl-label">Workspace / Overview</div><h1>Models on the drafting table</h1><p>From logical entities to physical designs. Your workspace, at a glance.</p></div><button className="dl-primary" onClick={openNew}><Plus size={15} /> New model</button></div>
      <div className="dl-grid">
        <aside className="dl-overview" aria-label="Workspace summary">
          <div className="dl-overview-title"><span className="dl-label">By the numbers</span><Layers3 size={13} color="#8e938c" /></div>
          <div className="dl-metric featured"><b>{models.reduce((total, model) => total + model.entities, 0)}</b><span className="dl-label">Logical entities</span></div>
          <div className="dl-metric"><b>{models.length.toString().padStart(2, "0")}</b><span className="dl-label">Models</span></div>
          <div className="dl-metric"><b>{models.reduce((total, model) => total + model.diagrams, 0).toString().padStart(2, "0")}</b><span className="dl-label">Physical diagrams</span></div>
          <div className="dl-metric findings"><b>2,952</b><span className="dl-label">Open findings</span></div>
          <div className="dl-metric"><b>05</b><span className="dl-label">Target architects</span></div>
          <div className="dl-platforms"><div className="dl-label">Diagrams by target</div>{architects.map(architect => <div className="dl-platform" key={architect.name}><span>{architect.name}</span><b>{architect.count.toString().padStart(2, "0")}</b></div>)}</div>
        </aside>
        <section aria-label="Model inventory">
          <div className="dl-section-top"><h2>Model index <span className="dl-count dl-mono">{visible.length.toString().padStart(2, "0")}</span></h2><div className="dl-tools"><label className="dl-search"><Search size={13} /><input aria-label="Search models" placeholder="Find a model..." value={search} onChange={event => setSearch(event.target.value)} /></label><select className="dl-sort" aria-label="Sort models" value={sort} onChange={event => setSort(event.target.value)}><option>Recently updated</option><option>Name A–Z</option><option>Most entities</option></select></div></div>
          <div className="dl-tabs">{["All models", "With physical designs", "Logical only"].map(tab => <button key={tab} className={filter === tab ? "active" : ""} onClick={() => setFilter(tab)}>{tab}</button>)}</div>
          <div className="dl-column-head dl-label"><span>No.</span><span>Model / Purpose</span><span>Entities</span><span>Physical</span><span>Targets</span><span className="dl-time-heading">Updated</span><span /></div>
          {visible.map((model, index) => <article className={`dl-row ${selectedId === model.id ? "selected" : ""}`} key={model.id}>
            <button className="dl-row-main" aria-expanded={selectedId === model.id} onClick={() => setSelectedId(selectedId === model.id ? null : model.id)}>
              <span className="dl-row-number dl-mono">{String(index + 1).padStart(2, "0")}</span>
              <span className="dl-model-name"><span className="dl-model-title">{model.name}</span><span className="dl-description">{model.description}</span></span>
              <span className="dl-number">{model.entities}</span><span className="dl-number">{model.diagrams.toString().padStart(2, "0")}</span>
              <span className="dl-targets">{model.targets.length ? model.targets.map(platform => <span className="dl-tag" key={platform}>{platform}</span>) : <span className="dl-unassigned">Not assigned</span>}</span>
              <span className="dl-updated">{model.updated}</span><ChevronRight size={14} className="dl-expand-icon" />
            </button>
            {selectedId === model.id && <div className="dl-expanded"><div className="dl-process"><div className="dl-process-step"><Database size={18} /><div>Logical model<small>{model.entities} entities</small></div></div><ArrowRight size={14} color="#a3aaa4" /><div className="dl-process-step"><GitBranch size={18} /><div>{model.targets[0] || "Choose a target"}<small>{model.diagrams ? `${model.diagrams} physical design${model.diagrams > 1 ? "s" : ""}` : "No physical designs yet"}</small></div></div></div><div className="dl-expanded-actions"><button className="dl-text" onClick={() => { setTarget(model.targets[0] || "PostgreSQL"); setModal("model"); }}>Open model <ArrowRight size={13} /></button><button className="dl-secondary" aria-label={`Export ${model.name} summary`} onClick={exportModel}><ArrowDownToLine size={13} /> Summary</button></div></div>}
          </article>)}
          {visible.length === 0 && <div className="dl-empty"><Search size={24} style={{ margin: "0 auto" }} /><h3>No models in this view.</h3><p>Try another name or clear your filters.</p><button className="dl-secondary" onClick={() => { setSearch(""); setFilter("All models"); }}>Show all models</button></div>}
        </section>
      </div>
      <section className="dl-activity"><div className="dl-activity-intro"><h2>Recent activity</h2><p>Edits from you and your architects.</p><button className="dl-text" onClick={() => setModal("activity")}>View activity <ArrowRight size={12} /></button></div>{activityItems()}</section>
      <footer className="dl-footer dl-mono"><span>DATA ARCHITECT STUDIO <span style={{ margin: "0 12px" }}>/</span> v1.22.0</span><span>WORKSPACE OVERVIEW <span style={{ margin: "0 12px" }}>/</span> MANUAL EDITS STAY YOURS</span></footer>
    </main>
    {modal && <div className="dl-overlay" onClick={() => setModal(null)}><section className="dl-dialog" role="dialog" aria-modal="true" aria-label={modal === "new" ? "New model" : modal === "model" ? selected.name : modal === "architects" ? "Target architects" : modal === "settings" ? "AI provider settings" : "Recent activity"} onClick={event => event.stopPropagation()}>
      <div className="dl-dialog-top"><span className="dl-label">Studio / {modal === "new" ? "New model" : modal === "settings" ? "AI provider" : modal === "model" ? "Model overview" : modal}</span><button className="dl-close" aria-label="Close dialog" onClick={() => setModal(null)}><X size={17} /></button></div>
      {modal === "new" && <form onSubmit={event => { event.preventDefault(); if (!name.trim()) return; const id = Date.now(); setModels(old => [{ id, name: name.trim(), description: description.trim() || "A new logical model", entities: 0, diagrams: 0, targets: target === "Not assigned" ? [] : [target], updated: "Just now" }, ...old]); setSelectedId(id); setSearch(""); setFilter("All models"); setModal(null); setToast("Model created in this local preview."); }}><h2>Make room for a new model.</h2><p>Paste DDL, upload a spreadsheet of entities, or start from a blank logical model.</p><label className="dl-field">Model name<input autoFocus required maxLength={90} value={name} onChange={event => setName(event.target.value)} placeholder="e.g. Customer intelligence" /></label><label className="dl-field">Description<input value={description} onChange={event => setDescription(event.target.value)} placeholder="What will this model describe?" /></label><label className="dl-field">Target architect<select value={target} onChange={event => setTarget(event.target.value)}><option>Not assigned</option>{architects.map(architect => <option key={architect.name}>{architect.name}</option>)}</select></label><p className="dl-notice">Isolated layout preview. Models created here are local to this session; source-file import is available in the main studio.</p><div className="dl-dialog-actions"><button type="button" className="dl-secondary" onClick={() => setModal(null)}>Cancel</button><button className="dl-primary" type="submit"><FilePlus2 size={14} />Create model</button></div></form>}
      {modal === "architects" && <><h2>Target architects</h2><p>Translate a logical model into a platform-specific physical design.</p>{architects.map(architect => <div className="dl-architect-item" key={architect.name}><Cpu size={19} /><div>{architect.name}<small>{architect.description}</small></div><span className="dl-mono" style={{ fontSize: 11 }}>{architect.count} designs</span></div>)}<div className="dl-dialog-actions"><button className="dl-primary" onClick={() => setModal("settings")}>AI provider settings <ArrowRight size={13} /></button></div></>}
      {modal === "settings" && <form onSubmit={event => { event.preventDefault(); setModal(null); setToast("Preview preferences saved. No live provider connection changed."); }}><h2>Your architects, configured.</h2><p>Choose a provider and set how architects handle your edits.</p><label className="dl-field">AI provider<select value={provider} onChange={event => setProvider(event.target.value)}><option>OpenAI</option><option>Anthropic</option><option>Azure OpenAI</option></select></label><label className="dl-field">When the logical model changes<select value={policy} onChange={event => setPolicy(event.target.value)}><option>Preserve manual changes</option><option>Ask before applying changes</option></select></label><p className="dl-notice">This is a local interface preview. Manage credentials and live provider connections in the main studio.</p><div className="dl-dialog-actions"><button type="button" className="dl-secondary" onClick={() => setModal(null)}>Cancel</button><button className="dl-primary" type="submit"><Check size={14} />Save preferences</button></div></form>}
      {modal === "model" && <><h2>{selected.name}</h2><p>{selected.description}</p><div className="dl-detail-stats"><div><b>{selected.entities}</b><span>LOGICAL ENTITIES</span></div><div><b>{selected.diagrams}</b><span>PHYSICAL DIAGRAMS</span></div><div><b>{selected.targets.length}</b><span>TARGETS</span></div></div><label className="dl-field">Target architect<select value={target} onChange={event => setTarget(event.target.value)}>{!architects.some(architect => architect.name === target) && <option>{target}</option>}{architects.map(architect => <option key={architect.name}>{architect.name}</option>)}</select></label><p><ShieldCheck size={13} style={{ display: "inline", verticalAlign: "middle", marginRight: 5 }} />Your manual changes stay yours.</p><p className="dl-notice">Model overview in an isolated layout preview. Full diagrams and review tools remain in the main studio.</p><div className="dl-dialog-actions"><button className="dl-secondary" onClick={exportModel}><ArrowDownToLine size={13} />Export summary</button><button className="dl-primary" onClick={() => { setModels(old => old.map(model => model.id === selected.id ? { ...model, targets: target === "Not assigned" ? [] : [target], updated: "Just now" } : model)); setModal(null); setToast("Target updated in this local preview."); }}>Save target <Check size={13} /></button></div></>}
      {modal === "activity" && <><h2>Recent activity</h2><p>Architect changes to the logical model · Insurance Test</p>{activityItems(true)}</>}
    </section></div>}
    {toast && <div className="dl-toast" role="status"><Check size={15} />{toast}<button aria-label="Dismiss notification" onClick={() => setToast("")}><X size={14} /></button></div>}
  </div>;
}
