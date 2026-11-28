import type { Metadata } from "next";
import { Suspense } from "react";
import { BudgetDetailClient } from "./budget-detail-client";

export const metadata: Metadata = { title: "Budget Analysis" };

export function generateStaticParams() {
  return [{ id: "_" }];
}

export default async function BudgetDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <Suspense>
      <BudgetDetailClient id={id} />
    </Suspense>
  );
}
