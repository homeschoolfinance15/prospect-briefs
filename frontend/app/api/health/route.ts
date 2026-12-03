import { resolveLlmConfig } from "@/lib/analyze";
import { json } from "@/lib/api";
import { storageSource } from "@/lib/briefs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Response {
  const storage = storageSource();
  return json({ status: "ok", storage, ephemeral: storage === "ephemeral_json", server_llm_configured: resolveLlmConfig(null) !== null });
}
