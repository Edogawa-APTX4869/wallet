"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[Wallet GlobalError]", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "1.5rem",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          background: "#0f1117",
          color: "#f3f4f6",
        }}
      >
        <div
          style={{
            width: "100%",
            maxWidth: "28rem",
            borderRadius: "1rem",
            border: "1px solid rgba(255,255,255,0.12)",
            background: "#181b24",
            padding: "1.5rem",
            textAlign: "center",
            boxShadow: "0 20px 40px rgba(0,0,0,0.4)",
          }}
        >
          <h1 style={{ margin: "0 0 0.5rem", fontSize: "1.125rem", fontWeight: 700 }}>
            Wallet encountered an unexpected error
          </h1>
          <p style={{ margin: "0 0 1rem", fontSize: "0.875rem", color: "#9ca3af" }}>
            {error?.message || "Please reload the app to recover."}
          </p>
          <div style={{ display: "flex", gap: "0.5rem", justifyContent: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={reset}
              style={{
                border: "none",
                borderRadius: "0.75rem",
                background: "#6366f1",
                color: "#ffffff",
                padding: "0.625rem 1rem",
                fontSize: "0.875rem",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                border: "1px solid rgba(255,255,255,0.16)",
                borderRadius: "0.75rem",
                background: "transparent",
                color: "#f3f4f6",
                padding: "0.625rem 1rem",
                fontSize: "0.875rem",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Reload app
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
