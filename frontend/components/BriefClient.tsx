"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { openLlmSettings } from "@/components/LlmSettingsButton";
import { Button } from "@/components/ui";
import { roasMarkdown } from "@/lib/markdown";
import type { SiteInputs } from "@/lib/roas";
import { getRoasState } from "@/lib/roas-state";
import { llmPayload, useLlmSettings } from "@/lib/llm-settings";

/** "Copy Brief as Markdown" (markdown is built on the server and passed in). */
export function CopyMarkdownButton({ markdown, roas }: { markdown: string; roas?: { slug: string; site: SiteInputs } }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    if (roas) {
      const st = getRoasState();
      const aov = roas.slug in st.aovBySlug ? st.aovBySlug[roas.slug] : roas.site.aov;
      markdown = markdown.replace(/\n## Data gaps/, `${roasMarkdown(roas.site, st.assumptions, aov)}\n## Data gaps`);
    }
    try {
      await navigator.clipboard.writeText(markdown);
      setState("copied");
    } catch {
      // Clipboard API blocked (http, permissions): fall back to a download.
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "brief.md";
      a.click();
      URL.revokeObjectURL(url);
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2000);
  }
  return (
    <Button type="button" onClick={copy}>
      {state === "copied" ? "✓ Copied" : state === "failed" ? "Downloaded .md" : "Copy as Markdown"}
    </Button>
  );
}

/** Runs Phase 2 (LLM) on stored raw signals using the key from Settings. */
export function AnalyzeButton({ slug, label = "Generate AI verdict", compact = false }: { slug: string; label?: string; compact?: boolean }) {
  const router = useRouter();
  const settings = useLlmSettings();
  const [state, setState] = useState<"idle" | "running" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const hasKey = settings.apiKey.trim().length > 0;

  async function run() {
    setError(null);
    setState("running");
    try {
      const res = await fetch(`/api/briefs/${encodeURIComponent(slug)}/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ llm: llmPayload(settings) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`);
      setState("idle");
      router.refresh();
    } catch (e) {
      setState("error");
      setError(
        e instanceof TypeError ? "Network error; try again." : e instanceof Error ? e.message : String(e),
      );
    }
  }

  return (
    <div className={compact ? "inline-flex flex-col items-end gap-1" : "space-y-2"}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={run} disabled={state === "running"} variant={compact ? "secondary" : "primary"}>
          {state === "running" ? "Writing… (~30–60s)" : label}
        </Button>
        {!compact ? (
          <span className="text-xs text-subtle">
            {hasKey ? (
              <>
                using <span className="font-mono">{settings.model}</span> ·{" "}
                <button type="button" onClick={openLlmSettings} className="text-accent hover:underline">
                  change
                </button>
              </>
            ) : (
              <>
                no key set; uses the server&apos;s key if it has one ·{" "}
                <button type="button" onClick={openLlmSettings} className="text-accent hover:underline">
                  add a Gemini key
                </button>
              </>
            )}
          </span>
        ) : null}
      </div>
      {error ? <p className="max-w-md text-xs text-bad">{error}</p> : null}
    </div>
  );
}
