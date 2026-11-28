"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { BudgetDetailClient } from "../[id]/budget-detail-client";

function BudgetDetailQueryInner() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  if (!id) {
    return (
      <div className="rounded-2xl border border-border bg-surface p-6 text-center text-sm text-muted">
        Missing budget identifier.
      </div>
    );
  }
  return <BudgetDetailClient id={id} />;
}

export default function BudgetDetailQueryPage() {
  return (
    <Suspense>
      <BudgetDetailQueryInner />
    </Suspense>
  );
}
