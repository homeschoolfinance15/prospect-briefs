import type { Metadata } from "next";
import BatchRunner from "@/components/BatchRunner";

export const metadata: Metadata = { title: "Batch scan · Prospect Briefs" };

export default function BatchPage() {
  return (
    <div className="space-y-6">
      <div className="max-w-2xl space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Batch scan</h1>
        <p className="text-lg leading-relaxed text-muted">
          Paste a list of brands to deep-scan them one after another (about a minute and a half each): catalog and
          pricing, ad platforms with tracking tags, Amazon signals, vendors, active ads in the Meta and Google ad libraries,
          and who holds the sponsored slots when shoppers search the brand&apos;s name on Amazon. Each brief is saved as it
          finishes.
        </p>
      </div>
      <BatchRunner />
    </div>
  );
}
