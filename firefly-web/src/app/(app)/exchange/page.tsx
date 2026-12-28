import { Suspense } from "react";
import type { Metadata } from "next";
import { ExchangeClient } from "./exchange-client";

export const metadata: Metadata = { title: "Currency Exchange" };

export default function ExchangePage() {
  return (
    <Suspense>
      <ExchangeClient />
    </Suspense>
  );
}
