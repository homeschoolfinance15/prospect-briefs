import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import LlmSettingsButton from "@/components/LlmSettingsButton";
import "./globals.css";

const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Prospect Briefs",
  description: "Pre-call research on e-commerce brands: catalog numbers, ad-platform tags, Amazon signals and vendors from public data.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="min-h-screen font-sans" suppressHydrationWarning>
        <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-4 px-4">
            <Link href="/" className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-fg text-sm font-bold text-bg">P</span>
              <span className="hidden text-[15px] font-semibold tracking-tight sm:inline">Prospect Briefs</span>
            </Link>
            <nav className="flex items-center gap-1">
              <Link href="/" className="rounded-lg px-2.5 py-1.5 text-sm text-muted hover:bg-sunken hover:text-fg">
                Briefs
              </Link>
              <Link href="/batch" className="rounded-lg px-2.5 py-1.5 text-sm text-muted hover:bg-sunken hover:text-fg">
                Batch
              </Link>
              <span className="ml-1">
                <LlmSettingsButton />
              </span>
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-5xl px-4 py-10">{children}</main>
        <footer className="mx-auto max-w-5xl px-4 pb-10 text-xs text-subtle">
          Built from public data only: the brand&apos;s own storefront and catalog, the public Meta and Google ad libraries, and one logged-out Amazon search. Collected sections state
          what was found; AI claims are tagged as fact, math or hypothesis; anything not collected is listed as a gap.
        </footer>
      </body>
    </html>
  );
}
