import "server-only";

import { backendBase, backendDownMessage, backendHeaders } from "./backend";
import type { BriefRecord, BriefSummary } from "./types";

/** Saved briefs, read from the Python backend (which stores them in MySQL or local JSON files). */
export type DataSource = "mysql" | "local_json";

export interface ListResult {
  briefs: BriefSummary[];
  source: DataSource | null;
  error?: string;
}

export interface GetResult {
  record: BriefRecord | null;
  error?: string;
}

async function get(path: string): Promise<Response | null> {
  try {
    return await fetch(`${backendBase()}${path}`, { cache: "no-store", headers: backendHeaders(), signal: AbortSignal.timeout(15_000) });
  } catch {
    return null;
  }
}

export async function listBriefs(): Promise<ListResult> {
  const res = await get("/api/briefs?limit=200");
  if (!res) return { briefs: [], source: null, error: backendDownMessage() };
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) return { briefs: [], source: null, error: data?.detail ?? `Backend returned HTTP ${res.status}` };
  return { briefs: data.briefs ?? [], source: data.storage ?? null };
}

export async function getBrief(slug: string): Promise<GetResult> {
  const safe = slug.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 120);
  if (!safe) return { record: null };
  const res = await get(`/api/briefs/${safe}`);
  if (!res) return { record: null, error: backendDownMessage() };
  if (res.status === 404) return { record: null };
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) return { record: null, error: data?.detail ?? `Backend returned HTTP ${res.status}` };
  return { record: data as BriefRecord };
}
