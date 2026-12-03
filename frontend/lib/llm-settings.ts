"use client";

import { useSyncExternalStore } from "react";

/**
 * LLM key settings live only in this browser (localStorage). They are sent to the FastAPI backend
 * with a generate/analyze request and used for that call only; the backend never stores them.
 */
export interface LlmSettings {
  provider: ProviderId;
  apiKey: string;
  baseUrl: string;
  model: string;
}

export type ProviderId = "gemini" | "groq" | "openai" | "custom";

export const PROVIDERS: Record<ProviderId, { label: string; baseUrl: string; model: string; keyUrl?: string }> = {
  gemini: {
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.5-flash",
    keyUrl: "https://aistudio.google.com/apikey",
  },
  groq: {
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "llama-3.3-70b-versatile",
    keyUrl: "https://console.groq.com/keys",
  },
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  custom: { label: "Custom (OpenAI-compatible)", baseUrl: "", model: "" },
};

const STORAGE_KEY = "laurence.llm-settings.v1";
const EVENT = "laurence:llm-settings";

export const DEFAULT_SETTINGS: LlmSettings = {
  provider: "gemini",
  apiKey: "",
  baseUrl: PROVIDERS.gemini.baseUrl,
  model: PROVIDERS.gemini.model,
};

let cachedRaw: string | null | undefined;
let cachedValue: LlmSettings = DEFAULT_SETTINGS;

function read(): LlmSettings {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (raw === cachedRaw) return cachedValue;
  cachedRaw = raw;
  try {
    cachedValue = raw ? { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<LlmSettings>) } : DEFAULT_SETTINGS;
  } catch {
    cachedValue = DEFAULT_SETTINGS;
  }
  return cachedValue;
}

export function saveLlmSettings(s: LlmSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* private mode: settings last for this page only */
    cachedRaw = JSON.stringify(s);
    cachedValue = s;
  }
  window.dispatchEvent(new Event(EVENT));
}

export function clearLlmSettings(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  cachedRaw = undefined;
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void): () => void {
  window.addEventListener(EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

export function useLlmSettings(): LlmSettings {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_SETTINGS);
}

/** Payload for the backend's `llm` field, or undefined when no key is set. */
export function llmPayload(s: LlmSettings): { api_key: string; base_url: string; model: string } | undefined {
  if (!s.apiKey.trim()) return undefined;
  return { api_key: s.apiKey.trim(), base_url: s.baseUrl.trim(), model: s.model.trim() };
}

/** Same-origin proxy to the collector (see app/api/collector/[...path]/route.ts). */
export const COLLECTOR = "/api/collector";
