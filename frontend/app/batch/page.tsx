import type { Metadata } from "next";
import BatchRunner from "@/components/BatchRunner";

export const metadata: Metadata = { title: "Batch scan · Prospect Briefs" };

export default function BatchPage() {
  return (
    <div className="space-y-6">
      <div className="max-w-2xl space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Batch scan</h1>
        <p className="text-lg leading-relaxed text-muted">
          Paste a list of brands to scan them side by side: catalog size and pricing, ad platforms with tracking tags,
          Amazon signals and vendor count. Ad activity columns (Meta and Google ad libraries) fill in for sites with a
          saved deep scan. Results are not saved until you click Save all.
        </p>
      </div>
      <BatchRunner />
    </div>
  );
}
