"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_ASSUMPTIONS, type RoasAssumptions } from "./roas";

/** Calculator assumptions shared by the calculator and "Copy as Markdown" on the same page. */
interface State {
  assumptions: RoasAssumptions;
  aovBySlug: Record<string, number | null>;
}

let state: State = { assumptions: DEFAULT_ASSUMPTIONS, aovBySlug: {} };
const listeners = new Set<() => void>();
const SERVER: State = { assumptions: DEFAULT_ASSUMPTIONS, aovBySlug: {} };

function emit() {
  for (const l of listeners) l();
}

export function setAssumptions(patch: Partial<RoasAssumptions>): void {
  state = { ...state, assumptions: { ...state.assumptions, ...patch } };
  emit();
}

export function resetAssumptions(): void {
  state = { ...state, assumptions: DEFAULT_ASSUMPTIONS };
  emit();
}

export function setAov(slug: string, aov: number | null): void {
  state = { ...state, aovBySlug: { ...state.aovBySlug, [slug]: aov } };
  emit();
}

export function getRoasState(): State {
  return state;
}

export function useRoasState(): State {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => SERVER,
  );
}
