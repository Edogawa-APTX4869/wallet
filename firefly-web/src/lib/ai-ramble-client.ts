import type {
  AiProviderType,
  AttachmentPayload,
  ParsedTransactionDraft,
  SmartParseContext,
} from "@/lib/ai-ramble-parser";

/** Shared by the web API route and the standalone Android app (native-wallet). */
export interface LlmConfigLike {
  enabled: boolean;
  provider: AiProviderType;
  endpoint: string;
  model: string;
  apiKey: string;
  verified: boolean;
  verifiedAt?: string | null;
}
type LlmConfig = LlmConfigLike;

export const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";

export const GEMINI_MODEL_OPTIONS = [
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen (Latest · Default)" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon (Balanced Frontier)" },
  { value: "gemini-4-carbon", label: "Gemini 4 Carbon (Deep Reasoning)" },
  { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  { value: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
] as const;

const LEGACY_GEMINI_MODELS = new Set(["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"]);

/** Upgrades retired Gemini 2.x model IDs to Gemini 4 Hydrogen automatically. */
export function normalizeGeminiModel(model?: string | null): string {
  const trimmed = (model ?? "").trim();
  if (!trimmed || LEGACY_GEMINI_MODELS.has(trimmed)) return DEFAULT_GEMINI_MODEL;
  return trimmed;
}

export async function verifyLlmConfig(cfg: LlmConfig): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const isGemini4 = cfg.model.startsWith("gemini-4");

  const payload: Record<string, unknown> = {
    model: cfg.model,
    max_tokens: isGemini4 ? 256 : 25,
    messages: [{ role: "user", content: 'Reply with {"ok":true}' }],
  };
  if (!isGemini4) payload.temperature = 0;

  const res = await fetch(cfg.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 140)}` : ""}`);
  }
}

export async function parseWithLlm(
  cfg: LlmConfig,
  ctx: SmartParseContext & { attachments: AttachmentPayload[] },
): Promise<{ drafts: ParsedTransactionDraft[]; reply?: string }> {
  const prompt = `You are a full-system Firefly III assistant.
Today: ${ctx.today}. Default currency: ${ctx.defaultCurrency}. Default account: "${ctx.defaultAccount}".
Accounts: ${JSON.stringify(ctx.accountDetails ?? ctx.accounts)}
Categories: ${JSON.stringify(ctx.categoryDetails ?? ctx.categories)}
Budgets (month): ${JSON.stringify(ctx.budgetDetails ?? ctx.budgets)}
Piggy Banks: ${JSON.stringify(ctx.piggyDetails ?? [])}
Bills: ${JSON.stringify(ctx.billDetails ?? [])}
Tags: ${JSON.stringify(ctx.tags)}
${ctx.merchantMemory?.length ? `Merchant Memory (past category/budget/account): ${JSON.stringify(ctx.merchantMemory.slice(0, 25))}` : ""}
${ctx.financialDigest ? `30-Day Digest & FX Rates: ${JSON.stringify(ctx.financialDigest)}` : ""}

Return ONLY a JSON object {"transactions": [...], "reply": "optional concise answer"}.
If the user asks a financial question (balances, overspent budgets, bills, savings), answer concisely in "reply" using the provided live data and leave "transactions" empty unless they also asked to log/change something.
Each item in "transactions" supports ALL system actions:
- "action_type": "transaction" | "budget_adjust" | "budget_transfer" | "piggy_bank" | "bill" | "recurrence" | "category" | "account" | "merge_payee" | "exchange_rate"
- "type": "withdrawal" | "deposit" | "transfer"
- "amount": numeric string (e.g. "4.500")
- "currency_code": 3-letter ISO code (default "${ctx.defaultCurrency}")
- "foreign_amount": optional string if converting currency
- "foreign_currency_code": optional ISO code
- "description": concise title / payee / resource name
- "source_name": source asset account (or source budget for "budget_transfer")
- "destination_name": merchant (withdrawal), target asset account (deposit/transfer), target budget ("budget_transfer"), or piggy bank name ("piggy_bank")
- "category_name": best matching category
- "budget_name": best matching budget (for withdrawal or "budget_adjust")
- "bill_name": best matching or new bill name
- "tags": array of strings
- "notes": optional notes
- "date": YYYY-MM-DD
- "adjust_mode": optional "set" | "add" | "subtract" | "create" (for budget_adjust / piggy_bank)
- "repeat_freq": optional "daily" | "weekly" | "monthly" | "quarterly" | "half-year" | "yearly" (for bill / recurrence)
- "target_date": optional YYYY-MM-DD (for piggy_bank)
- "merge_payee": merge merchant "source_name" into "destination_name" (all its transactions move). "exchange_rate": store 1 "source_name" = "amount" "destination_name" (ISO codes) on "date".
- "account_type": optional "asset" | "liability" | "expense" | "revenue" (for account)`;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const imageAttachments = ctx.attachments.filter((a) => a.mimeType.startsWith("image/"));
  const userContent: unknown =
    imageAttachments.length > 0
      ? [
          { type: "text", text: ctx.text },
          ...imageAttachments.map((img) => ({
            type: "image_url",
            image_url: { url: img.dataUrl },
          })),
        ]
      : ctx.text;

  const isGemini4 = cfg.model.startsWith("gemini-4");
  const reqBody: Record<string, unknown> = {
    model: cfg.model,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: prompt },
      ...(ctx.history ?? []).slice(-6).map((h) => ({ role: h.role, content: h.text })),
      { role: "user", content: userContent },
    ],
  };
  if (!isGemini4) reqBody.temperature = 0.1;

  const res = await fetch(cfg.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(reqBody),
  });

  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const rawContent = data.choices?.[0]?.message?.content ?? "{}";
  const cleaned = rawContent.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
  const parsed = JSON.parse(cleaned) as {
    transactions?: ParsedTransactionDraft[];
    reply?: string;
  };
  return {
    drafts: Array.isArray(parsed.transactions) ? parsed.transactions : [],
    reply: typeof parsed.reply === "string" ? parsed.reply.trim() : undefined,
  };
}
