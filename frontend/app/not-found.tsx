import Link from "next/link";

export default function NotFound() {
  return (
    <div className="space-y-3 py-20 text-center">
      <p className="text-sm text-subtle">404</p>
      <h1 className="text-xl font-semibold">No brief with that name.</h1>
      <Link href="/" className="text-sm text-accent hover:underline">
        ← Back to all briefs
      </Link>
    </div>
  );
}
