import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Check } from "lucide-react";
import {
  useListArchitectMessages,
  getListArchitectMessagesQueryKey,
  useSendArchitectMessage,
  useListDiagramDecisions,
  getListDiagramDecisionsQueryKey,
  getListTransformationsQueryKey,
} from "@workspace/api-client-react";
import type { Entity } from "@workspace/api-client-react";
import { Markdown, ago } from "@/lib/text";
import { useWb, apiError, isNetworkError } from "./ctx";

function Thinking({ label }: { label: string }) {
  const [s, setS] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setS((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <div
      className="flex items-center gap-2 text-[11.5px] text-muted-foreground px-1"
      data-testid="status-architect-thinking"
    >
      <span className="flex gap-0.5">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="w-1 h-1 bg-primary rounded-full pulse-dot"
            style={{ animationDelay: `${i * 0.2}s` }}
          />
        ))}
      </span>
      {label} <span className="font-mono tabular-nums">{s}s</span>
    </div>
  );
}

export function ArchitectPanel({
  visible,
  reveal,
  entities,
  reviewing,
  onApplied,
}: {
  visible: boolean;
  reveal: () => void;
  entities: Entity[];
  reviewing: boolean;
  onApplied: () => void;
}) {
  const {
    diagramId,
    selection,
    select,
    askArchitect,
    setArchitectBusy,
    selectedIds,
    focusEntity,
  } = useWb();
  const qc = useQueryClient();
  const msgs = useListArchitectMessages(diagramId, {
    query: { queryKey: getListArchitectMessagesQueryKey(diagramId) },
  });
  const send = useSendArchitectMessage();
  const [text, setText] = useState("");
  const [pendingText, setPendingText] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const focusId =
    selection?.type === "entity"
      ? selection.id
      : selection?.type === "attribute"
        ? selection.entityId
        : null;
  // A lasso / multi-selection becomes the chat's focus; otherwise the single selected table.
  const focusIds =
    selectedIds.length > 1 ? selectedIds : focusId ? [focusId] : [];
  const focusEnts = focusIds
    .map((id) => entities.find((e) => e.id === id))
    .filter((e): e is Entity => !!e);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [msgs.data?.length, pendingText, reviewing, visible]);

  useEffect(
    () => setArchitectBusy(send.isPending),
    [send.isPending, setArchitectBusy],
  );

  /** Send an instruction and return the change summaries the architect applied. */
  const ask = async (
    c: string,
    focusEntityIds: number[],
  ): Promise<string[]> => {
    reveal();
    setPendingText(c);
    try {
      const once = () =>
        send.mutateAsync({
          diagramId,
          data: {
            content: c,
            focusEntityId:
              focusEntityIds.length === 1 ? focusEntityIds[0]! : null,
            focusEntityIds,
          },
        });
      // A dropped connection (e.g. the server restarting) gets one retry after a short wait.
      const r = await once().catch(async (e) => {
        if (!isNetworkError(e)) throw e;
        await new Promise((res) => setTimeout(res, 4000));
        return once();
      });
      // a request the architect could not finish applied nothing; the conversation shows why
      if (r.error) return [];
      return r.messages
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.actions);
    } finally {
      setPendingText(null);
      qc.invalidateQueries({
        queryKey: getListArchitectMessagesQueryKey(diagramId),
      });
      qc.invalidateQueries({
        queryKey: getListDiagramDecisionsQueryKey(diagramId),
      });
      qc.invalidateQueries({
        queryKey: getListTransformationsQueryKey(diagramId),
      });
      onApplied();
    }
  };
  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    askArchitect.current = (c, f) => askRef.current(c, f);
    return () => {
      askArchitect.current = null;
    };
  }, [askArchitect]);

  const submit = () => {
    const c = text.trim();
    if (!c || send.isPending) return;
    setText("");
    ask(c, focusIds).catch(() => {});
  };

  return (
    <div className="h-full flex flex-col bg-card/40">
      <div className="flex-1 overflow-y-auto scroll-thin px-2.5 py-2 space-y-2.5 text-[12.5px]">
        {msgs.isLoading && (
          <div className="space-y-2">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-10 bg-secondary animate-pulse rounded-sm"
              />
            ))}
          </div>
        )}
        {msgs.isError && (
          <button
            className="text-primary underline text-[12px]"
            onClick={() => msgs.refetch()}
          >
            Could not load chat. Retry
          </button>
        )}
        {msgs.data?.length === 0 && !pendingText && (
          <div className="text-muted-foreground text-[12px] py-6 text-center leading-relaxed">
            The architect is watching this diagram.
            <br />
            Ask why a type was chosen, or ask it to restructure something.
          </div>
        )}
        {msgs.data?.map((m) =>
          m.role === "event" ? (
            <div
              key={m.id}
              className="flex items-center gap-2 text-[10.5px] font-mono text-muted-foreground"
              data-testid={`msg-event-${m.id}`}
            >
              <span className="h-px flex-1 bg-border" />
              <span className="max-w-[80%] text-center">{m.content}</span>
              <span className="h-px flex-1 bg-border" />
            </div>
          ) : m.role === "user" ? (
            <div
              key={m.id}
              className="ml-6 bg-foreground text-background rounded-sm px-2.5 py-1.5"
              data-testid={`msg-user-${m.id}`}
            >
              <Markdown text={m.content} />
            </div>
          ) : (
            <div
              key={m.id}
              className="border-l-2 border-primary pl-2.5"
              data-testid={`msg-assistant-${m.id}`}
            >
              <Markdown text={m.content} />
              {m.actions.length > 0 && (
                <div className="mt-1.5 border rounded-sm bg-card divide-y">
                  {m.actions.map((a, i) => (
                    <div
                      key={i}
                      className="flex gap-1.5 px-2 py-1 text-[11px] font-mono"
                    >
                      <Check className="w-3 h-3 text-[hsl(var(--teal))] mt-0.5 shrink-0" />
                      {a}
                    </div>
                  ))}
                </div>
              )}
              <div className="text-[10px] text-muted-foreground mt-0.5">
                {ago(m.createdAt)}
              </div>
            </div>
          ),
        )}
        {pendingText && (
          <div className="ml-6 bg-foreground/80 text-background rounded-sm px-2.5 py-1.5 whitespace-pre-wrap">
            {pendingText}
          </div>
        )}
        {send.isPending && <Thinking label="Architect is thinking" />}
        {reviewing && !send.isPending && (
          <Thinking label="Reviewing your edits" />
        )}
        {send.isError && (
          <div className="text-destructive text-[11.5px]">
            {isNetworkError(send.error)
              ? apiError(send.error)
              : "The architect did not answer. Check AI settings and try again."}
          </div>
        )}
        <div ref={endRef} />
      </div>
      <div className="border-t p-2 max-h-[70%] overflow-auto shrink-0">
        {focusEnts.length > 0 && (
          <div
            className="text-[10.5px] font-mono text-muted-foreground mb-1 flex items-center gap-1 flex-wrap"
            data-testid="chat-focus"
            title={
              focusEnts.length > 1
                ? "The architect treats these selected tables as the subject of your message"
                : undefined
            }
          >
            {focusEnts.length > 1
              ? `focus · ${focusEnts.length} tables:`
              : "context:"}
            {focusEnts.slice(0, 6).map((e) => (
              <button
                key={e.id}
                className="text-primary hover:underline"
                onClick={() =>
                  focusEnts.length > 1
                    ? focusEntity(e.id)
                    : select({ type: "entity", id: e.id })
                }
              >
                {e.name}
              </button>
            ))}
            {focusEnts.length > 6 && <span>+{focusEnts.length - 6} more</span>}
          </div>
        )}
        <div className="flex items-end gap-1.5 border bg-card rounded-sm focus-within:border-foreground">
          <textarea
            data-testid="input-chat"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={2}
            placeholder="Ask or instruct the architect"
            className="flex-1 min-w-0 bg-transparent resize-none outline-none px-2 py-1.5 text-[12.5px] max-h-32"
          />
          <button
            onClick={submit}
            disabled={!text.trim() || send.isPending}
            className="m-1 w-6 h-6 grid place-items-center rounded-sm bg-primary text-primary-foreground disabled:opacity-30"
            data-testid="button-send-chat"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function Decisions({ visible }: { visible: boolean }) {
  const { diagramId, select } = useWb();
  const decisions = useListDiagramDecisions(diagramId, {
    query: {
      queryKey: getListDiagramDecisionsQueryKey(diagramId),
      enabled: visible,
    },
  });
  return (
    <div className="h-full overflow-y-auto scroll-thin p-2.5 space-y-3 text-[12px]">
      {decisions.isLoading && (
        <div className="h-20 bg-secondary animate-pulse rounded-sm" />
      )}
      {decisions.data?.length === 0 && (
        <div className="text-muted-foreground text-center py-6">
          No recorded decisions yet. They appear when the architect designs or
          changes the model.
        </div>
      )}
      {decisions.data?.map((d) => (
        <div
          key={d.id}
          className="border-b pb-2.5"
          data-testid={`decision-${d.id}`}
        >
          <button
            className="font-mono text-[10.5px] text-primary hover:underline"
            onClick={() =>
              d.entityId &&
              select(
                d.attributeId
                  ? {
                      type: "attribute",
                      id: d.attributeId,
                      entityId: d.entityId,
                    }
                  : { type: "entity", id: d.entityId },
              )
            }
          >
            {d.objectName}
          </button>
          <div className="font-semibold font-cond text-[13px]">{d.title}</div>
          <Markdown text={d.rationale} className="text-muted-foreground" />
          {d.practiceRef && (
            <div className="mt-1 text-[10.5px] font-mono inline-block border px-1 rounded-[2px]">
              practice: {d.practiceRef}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
