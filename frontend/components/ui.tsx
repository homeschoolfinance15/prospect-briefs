import type { ReactNode } from "react";
import { splitLabeled, type EvidenceLabel } from "@/lib/format";

export type Tone = "neutral" | "good" | "warn" | "bad" | "accent";

const PILL: Record<Tone, string> = {
  neutral: "bg-sunken text-muted",
  good: "bg-good-soft text-good",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  accent: "bg-accent-soft text-accent",
};

export function Pill({ children, tone = "neutral", title }: { children: ReactNode; tone?: Tone; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-xs font-medium ${PILL[tone]}`}
    >
      {children}
    </span>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-line bg-surface ${className}`}>{children}</div>;
}

/** Numbered page section: big readable heading, one-line purpose, then content. */
export function Section({
  n,
  title,
  lede,
  right,
  children,
}: {
  n?: number;
  title: string;
  lede?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line pb-3">
        <div className="min-w-0">
          <h2 className="flex items-baseline gap-2.5 text-lg font-semibold tracking-tight">
            {n !== undefined ? <span className="font-mono text-sm font-normal text-subtle">0{n}</span> : null}
            {title}
          </h2>
          {lede ? <p className="mt-0.5 text-sm text-muted">{lede}</p> : null}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: Tone;
}) {
  const color = tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : tone === "good" ? "text-good" : "text-fg";
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface px-4 py-3">
      <div className="text-xs font-medium text-subtle">{label}</div>
      <div className={`mt-1 truncate text-2xl font-semibold tabular-nums tracking-tight ${color}`}>{value}</div>
      {hint ? <div className="mt-0.5 truncate text-xs text-muted">{hint}</div> : null}
    </div>
  );
}

const LABEL: Record<EvidenceLabel, { text: string; cls: string }> = {
  "Observed Fact": { text: "fact", cls: "bg-accent-soft text-accent" },
  "Derived Math": { text: "math", cls: "bg-good-soft text-good" },
  Hypothesis: { text: "hypothesis", cls: "bg-warn-soft text-warn" },
};

export function EvidenceTag({ label }: { label: EvidenceLabel }) {
  const l = LABEL[label];
  return (
    <span
      title={label}
      className={`mr-1.5 inline-block rounded px-1.5 align-[1px] font-mono text-[10px] font-medium uppercase leading-4 tracking-wide ${l.cls}`}
    >
      {l.text}
    </span>
  );
}

/** Text containing [Observed Fact]/[Derived Math]/[Hypothesis] markers, rendered with small tags. */
export function Labeled({ text }: { text: string }) {
  const parts = splitLabeled(text);
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {p.label ? <EvidenceTag label={p.label} /> : null}
          {p.text}
          {i < parts.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}

export function Bullets({ items, empty = "Nothing reported." }: { items: string[]; empty?: string }) {
  if (!items?.length) return <p className="text-sm text-subtle">{empty}</p>;
  return (
    <ul className="space-y-2.5">
      {items.map((item, i) => (
        <li key={i} className="flex gap-3 text-[15px] leading-relaxed">
          <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-line-strong" />
          <span className="min-w-0">
            <Labeled text={item} />
          </span>
        </li>
      ))}
    </ul>
  );
}

export function FitBadge({ score }: { score: number | null | undefined }) {
  if (score === null || score === undefined) return <Pill>No AI verdict</Pill>;
  const tone: Tone = score >= 8 ? "good" : score >= 5 ? "warn" : "bad";
  return <Pill tone={tone}>Fit {score}/10</Pill>;
}

export function Notice({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  const cls =
    tone === "bad"
      ? "border-bad/30 bg-bad-soft text-bad"
      : tone === "warn"
        ? "border-warn/30 bg-warn-soft text-warn"
        : "border-line bg-surface text-muted";
  return <div className={`rounded-xl border px-4 py-3 text-sm ${cls}`}>{children}</div>;
}

export function Button({
  children,
  variant = "secondary",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" }) {
  const cls =
    variant === "primary"
      ? "bg-fg text-bg hover:opacity-90 disabled:opacity-50"
      : "border border-line-strong bg-surface text-fg hover:bg-sunken disabled:opacity-50";
  return (
    <button
      {...props}
      className={`inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3.5 text-sm font-medium transition disabled:cursor-wait ${cls} ${props.className ?? ""}`}
    >
      {children}
    </button>
  );
}
