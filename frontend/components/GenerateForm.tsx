"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { openLlmSettings } from "@/components/LlmSettingsButton";
import { Button, Card } from "@/components/ui";
import { COLLECTOR, llmPayload, useLlmSettings } from "@/lib/llm-settings";

type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";
type StepId = "queue" | "catalog" | "storefront" | "analysis" | "save";

const STEPS: { id: StepId; label: string }[] = [
  { id: "catalog", label: "Reading the catalog" },
  { id: "storefront", label: "Visiting the storefront" },
  { id: "analysis", label: "Writing the AI brief" },
  { id: "save", label: "Saving" },
];

type Health = { state: "checking" | "online" | "offline"; storage?: string; serverKey?: boolean };
type Phase = "idle" | "running" | "done" | "error" | "unreachable";

function emptySteps(): Record<StepId, { status: StepStatus; message: string }> {
  const out = {} as Record<StepId, { status: StepStatus; message: string }>;
  for (const s of [...STEPS.map((x) => x.id), "queue" as StepId]) out[s] = { status: "pending", message: "" };
  return out;
}

function detailText(d: unknown): string | null {
  if (!d || typeof d !== "object") return null;
  const detail = (d as { detail?: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((x) => (x as { msg?: string }).msg ?? String(x)).join("; ");
  return null;
}

const inputCls =
  "h-10 w-full rounded-lg border border-line-strong bg-surface px-3 text-[15px] outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60";

export default function GenerateForm() {
  const router = useRouter();
  const settings = useLlmSettings();
  const [brand, setBrand] = useState("");
  const [domain, setDomain] = useState("");
  const [writeBrief, setWriteBrief] = useState(true);
  const [phase, setPhase] = useState<Phase>("idle");
  const [steps, setSteps] = useState(emptySteps);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ slug: string; analysis: { status: string; error: string | null } } | null>(
    null,
  );
  const [elapsed, setElapsed] = useState(0);
  const [health, setHealth] = useState<Health>({ state: "checking" });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clientKey = settings.apiKey.trim().length > 0;
  const canWriteBrief = clientKey || !!health.serverKey;

  useEffect(() => {
    let cancelled = false;
    fetch(`${COLLECTOR}/health`, { signal: AbortSignal.timeout(8000) })
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((h) => {
        if (!cancelled) setHealth({ state: "online", storage: h.storage, serverKey: !!h.server_llm_configured });
      })
      .catch(() => !cancelled && setHealth({ state: "offline" }));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      if (timer.current) clearInterval(timer.current);
    },
    [],
  );

  function stopTimer() {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }

  function handleEvent(evt: Record<string, unknown>) {
    if (evt.type === "step") {
      const id = evt.step as StepId;
      setSteps((s) => ({ ...s, [id]: { status: evt.status as StepStatus, message: String(evt.message ?? "") } }));
    } else if (evt.type === "result") {
      const record = evt.record as { slug: string };
      const analysis = evt.analysis as { status: string; error: string | null };
      setResult({ slug: record.slug, analysis });
      setPhase("done");
      stopTimer();
      if (analysis.status !== "failed") {
        router.push(`/brief/${record.slug}`);
        router.refresh();
      }
    } else if (evt.type === "error") {
      setError(String(evt.message ?? "Generation failed"));
      setPhase("error");
      stopTimer();
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    setPhase("running");
    setSteps(emptySteps());
    setElapsed(0);
    const t0 = Date.now();
    stopTimer();
    timer.current = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 500);

    const runAnalysis = writeBrief && canWriteBrief;
    let res: Response;
    try {
      res = await fetch(`${COLLECTOR}/api/briefs/generate/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          brand_name: brand.trim(),
          domain: domain.trim(),
          run_analysis: runAnalysis,
          llm: runAnalysis ? llmPayload(settings) : undefined,
        }),
      });
    } catch {
      stopTimer();
      setPhase("unreachable");
      return;
    }
    if (res.status === 502) {
      stopTimer();
      setPhase("unreachable");
      return;
    }
    if (!res.ok || !res.body) {
      stopTimer();
      const body = await res.json().catch(() => null);
      setError(detailText(body) ?? `Backend returned HTTP ${res.status}`);
      setPhase("error");
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            handleEvent(JSON.parse(line));
          } catch {
            /* ignore malformed line */
          }
        }
      }
    } catch {
      setError("Connection to the backend dropped. The job keeps running server-side; refresh in a minute.");
      setPhase("error");
    } finally {
      stopTimer();
    }
  }

  const busy = phase === "running";
  const showSteps = phase === "running" || phase === "done" || (phase === "error" && steps.catalog.status !== "pending");

  return (
    <Card className="p-5 shadow-sm">
      <form onSubmit={submit} className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Brand</span>
          <input
            required
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
            placeholder="Magic Spoon"
            maxLength={120}
            disabled={busy}
            className={inputCls}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Website</span>
          <input
            required
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="magicspoon.com"
            disabled={busy}
            spellCheck={false}
            className={inputCls}
          />
        </label>
        <Button type="submit" variant="primary" disabled={busy} className="h-10 px-5">
          {busy ? `Working… ${elapsed}s` : "Create brief"}
        </Button>
      </form>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
        <label className={`flex items-center gap-2 ${canWriteBrief ? "text-muted" : "text-subtle"}`}>
          <input
            type="checkbox"
            checked={writeBrief && canWriteBrief}
            disabled={!canWriteBrief || busy}
            onChange={(e) => setWriteBrief(e.target.checked)}
            className="h-4 w-4 accent-[var(--color-accent)]"
          />
          Include AI verdict{clientKey ? ` (${settings.model})` : health.serverKey ? " (server key)" : ""}
          {!canWriteBrief ? (
            <>
              <span>·</span>
              <button type="button" onClick={openLlmSettings} className="font-medium text-accent hover:underline">
                add a free Gemini key
              </button>
            </>
          ) : null}
        </label>
        <BackendStatus health={health} />
      </div>

      {showSteps ? (
        <ol className="mt-4 space-y-2 border-t border-line pt-4">
          {steps.queue.status === "running" ? (
            <StepRow label="Waiting for a free slot" status="running" message={steps.queue.message} />
          ) : null}
          {STEPS.map((s) => (
            <StepRow key={s.id} label={s.label} status={steps[s.id].status} message={steps[s.id].message} />
          ))}
        </ol>
      ) : null}

      {phase === "done" && result?.analysis.status === "failed" ? (
        <p className="mt-3 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
          Data saved, but the AI verdict failed: {result.analysis.error}{" "}
          <Link href={`/brief/${result.slug}`} className="font-medium underline">
            Open the brief
          </Link>
        </p>
      ) : null}
      {phase === "error" && error ? <p className="mt-3 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p> : null}
      {phase === "unreachable" ? <OfflineNotice /> : null}
    </Card>
  );
}

function StepRow({ label, status, message }: { label: string; status: StepStatus; message: string }) {
  const dot =
    status === "done"
      ? "bg-good"
      : status === "failed"
        ? "bg-bad"
        : status === "running"
          ? "bg-accent animate-pulse"
          : status === "skipped"
            ? "bg-line-strong"
            : "bg-line";
  return (
    <li className="flex items-baseline gap-3 text-sm">
      <span className={`h-2 w-2 shrink-0 translate-y-[-1px] rounded-full ${dot}`} />
      <span className={`w-48 shrink-0 ${status === "pending" ? "text-subtle" : "font-medium"}`}>{label}</span>
      <span className="min-w-0 truncate text-muted" title={message}>
        {message}
      </span>
    </li>
  );
}

function BackendStatus({ health }: { health: Health }) {
  const map = {
    checking: { dot: "bg-line-strong", text: "Checking collector…" },
    online: { dot: "bg-good", text: "Collector online" },
    offline: { dot: "bg-bad", text: "Collector offline" },
  }[health.state];
  return (
    <span className="flex items-center gap-1.5 text-xs text-subtle">
      <span className={`h-1.5 w-1.5 rounded-full ${map.dot}`} />
      {map.text}
    </span>
  );
}

function OfflineNotice() {
  return (
    <div className="mt-4 space-y-2 rounded-lg bg-sunken p-4 text-sm text-muted">
      <p>
        The collector isn&apos;t answering. It drives a real headless browser, so it runs as its own service (locally,
        in Docker or on Render). If it was idle it may be waking up: wait a minute and try again. Saved briefs below
        still load without it.
      </p>
      <pre className="overflow-x-auto rounded-md bg-surface p-3 font-mono text-xs text-fg">
{`# local
cd backend && .venv/bin/uvicorn main:app --port 8000 --loop asyncio`}
      </pre>
    </div>
  );
}
