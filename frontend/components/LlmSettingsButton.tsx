"use client";

import { useEffect, useRef, useState } from "react";
import {
  PROVIDERS,
  clearLlmSettings,
  llmPayload,
  saveLlmSettings,
  useLlmSettings,
  type LlmSettings,
  type ProviderId,
} from "@/lib/llm-settings";

export const OPEN_SETTINGS_EVENT = "prospect-briefs:open-llm-settings";

export function openLlmSettings() {
  window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT));
}

type Check = { state: "idle" | "checking" | "ok" | "error"; message?: string; models?: string[] };

export default function LlmSettingsButton() {
  const settings = useLlmSettings();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<LlmSettings>(settings);
  const [check, setCheck] = useState<Check>({ state: "idle" });
  const [reveal, setReveal] = useState(false);

  const hasKey = settings.apiKey.trim().length > 0;

  function open() {
    setDraft(settings);
    setCheck({ state: "idle" });
    setReveal(false);
    dialogRef.current?.showModal();
  }

  useEffect(() => {
    const handler = () => open();
    window.addEventListener(OPEN_SETTINGS_EVENT, handler);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, handler);
  });

  function setProvider(p: ProviderId) {
    setDraft((d) => ({ ...d, provider: p, baseUrl: PROVIDERS[p].baseUrl, model: PROVIDERS[p].model }));
    setCheck({ state: "idle" });
  }

  async function testKey() {
    const llm = llmPayload(draft);
    if (!llm) return setCheck({ state: "error", message: "Enter an API key first." });
    setCheck({ state: "checking" });
    try {
      const res = await fetch(`/api/llm/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ llm }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        return setCheck({ state: "error", message: data.error ?? data.detail ?? `HTTP ${res.status}` });
      }
      setCheck({
        state: "ok",
        models: data.models,
        message:
          data.model_available === false
            ? `Key works, but "${data.model}" is not in this key's model list; pick one below.`
            : `Key works. ${data.models.length} models available.`,
      });
    } catch {
      setCheck({ state: "error", message: "Couldn't reach the key-check endpoint." });
    }
  }

  function save() {
    saveLlmSettings({ ...draft, apiKey: draft.apiKey.trim(), baseUrl: draft.baseUrl.trim(), model: draft.model.trim() });
    dialogRef.current?.close();
  }

  const provider = PROVIDERS[draft.provider];

  return (
    <>
      <button
        type="button"
        onClick={open}
        className="flex items-center gap-2 rounded-lg border border-line px-2 py-1 text-sm text-fg hover:bg-sunken max-w-[9.5rem] truncate sm:max-w-none"
      >
        <span className={`h-1.5 w-1.5 rounded-full ${hasKey ? "bg-good" : "bg-line-strong"}`} />
        {hasKey ? `AI: ${settings.model}` : "Add AI key"}
      </button>

      <dialog
        ref={dialogRef}
        className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-xl border border-line bg-surface p-0 text-fg shadow-xl backdrop:bg-black/50"
        onClick={(e) => {
          if (e.target === dialogRef.current) dialogRef.current?.close();
        }}
      >
        <form
          method="dialog"
          className="space-y-4 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div>
            <h2 className="text-base font-semibold">AI key for briefs</h2>
            <p className="mt-1 text-xs leading-relaxed text-subtle">
              Only needed for the written brief. Data collection works without a key. The key stays in this
              browser (localStorage) and is sent to your backend only with a generate/analyze request. It is
              never saved server-side.
            </p>
          </div>

          <label className="block space-y-1">
            <span className="font-mono text-[10px] uppercase tracking-wider text-subtle">Provider</span>
            <select
              value={draft.provider}
              onChange={(e) => setProvider(e.target.value as ProviderId)}
              className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 text-sm outline-none focus:border-accent"
            >
              {(Object.keys(PROVIDERS) as ProviderId[]).map((p) => (
                <option key={p} value={p}>
                  {PROVIDERS[p].label}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-subtle">
              API key
              {provider.keyUrl ? (
                <a href={provider.keyUrl} target="_blank" rel="noreferrer" className="normal-case text-accent hover:underline">
                  get a free key ↗
                </a>
              ) : null}
            </span>
            <div className="flex gap-2">
              <input
                type={reveal ? "text" : "password"}
                value={draft.apiKey}
                onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                placeholder={draft.provider === "gemini" ? "AIza…" : "sk-…"}
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-sm outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => setReveal((r) => !r)}
                className="rounded-lg border border-line px-2 text-xs text-muted hover:text-fg"
              >
                {reveal ? "hide" : "show"}
              </button>
            </div>
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-subtle">Model</span>
              <input
                value={draft.model}
                list="llm-models"
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                spellCheck={false}
                className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-sm outline-none focus:border-accent"
              />
              <datalist id="llm-models">
                {(check.models ?? []).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
            <label className="block space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-subtle">Base URL</span>
              <input
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                disabled={draft.provider !== "custom"}
                spellCheck={false}
                className="w-full rounded-lg border border-line bg-bg px-2 py-1.5 font-mono text-xs outline-none focus:border-accent disabled:text-subtle"
              />
            </label>
          </div>

          {check.state !== "idle" ? (
            <p
              className={`text-xs ${check.state === "ok" ? "text-good" : check.state === "error" ? "text-bad" : "text-muted"}`}
            >
              {check.state === "checking" ? "Checking key…" : check.message}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
            <button
              type="button"
              onClick={() => {
                clearLlmSettings();
                dialogRef.current?.close();
              }}
              className="text-xs text-subtle hover:text-bad"
            >
              Forget key
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={testKey}
                className="rounded-lg border border-line-strong px-3 py-1.5 text-xs text-fg hover:bg-sunken"
              >
                Test key
              </button>
              <button
                type="button"
                onClick={() => dialogRef.current?.close()}
                className="rounded-lg border border-line px-3 py-1.5 text-xs text-muted hover:text-fg"
              >
                Cancel
              </button>
              <button type="submit" className="rounded bg-fg px-3 py-1.5 text-xs font-medium text-bg hover:opacity-90">
                Save
              </button>
            </div>
          </div>
        </form>
      </dialog>
    </>
  );
}
