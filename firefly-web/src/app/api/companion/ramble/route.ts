import { NextRequest, NextResponse } from "next/server";
import { getKv, setKv } from "@/lib/server/db";
import { getSession } from "@/lib/server/session";
import {
  generateSmartReply,
  parseWithSmartHeuristics,
  type AccountContextItem,
  type AiActionKind,
  type AiProviderType,
  type AttachmentPayload,
  type BillContextItem,
  type BudgetContextItem,
  type CategoryContextItem,
  type ParsedTransactionDraft,
  type PiggyContextItem,
  type SmartParseContext,
} from "@/lib/ai-ramble-parser";
import { DEFAULT_GEMINI_MODEL, normalizeGeminiModel, parseWithLlm, verifyLlmConfig } from "@/lib/ai-ramble-client";

export type {
  AccountContextItem,
  AiActionKind,
  AiProviderType,
  AttachmentPayload,
  BillContextItem,
  BudgetContextItem,
  CategoryContextItem,
  ParsedTransactionDraft,
  PiggyContextItem,
  SmartParseContext,
};

export interface LlmConfig {
  enabled: boolean;
  provider: AiProviderType;
  endpoint: string;
  model: string;
  apiKey: string;
  verified: boolean;
  verifiedAt?: string;
}

const GEMINI_OPENAI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

function getLlmConfig(): LlmConfig {
  const saved = getKv<Partial<LlmConfig>>("llm_config", {});
  const envEndpoint = process.env.ASSISTANT_LLM_ENDPOINT || "";
  const envModel = process.env.ASSISTANT_LLM_MODEL || "";
  const envKey = process.env.ASSISTANT_LLM_API_KEY || "";

  const provider: AiProviderType =
    saved.provider ||
    (saved.endpoint?.includes("generativelanguage.googleapis.com")
      ? "gemini"
      : saved.endpoint || envEndpoint
        ? "openai-compatible"
        : "disabled");

  const endpoint =
    provider === "gemini"
      ? GEMINI_OPENAI_ENDPOINT
      : saved.endpoint ?? envEndpoint;

  const rawModel =
    saved.model ||
    envModel ||
    (provider === "gemini" ? DEFAULT_GEMINI_MODEL : "gpt-4o-mini");
  const model = provider === "gemini" ? normalizeGeminiModel(rawModel) : rawModel;

  const apiKey = saved.apiKey ?? envKey;
  const verified = Boolean(saved.verified);
  const enabled = Boolean(saved.enabled && verified && provider !== "disabled");

  return {
    enabled,
    provider,
    endpoint,
    model,
    apiKey,
    verified,
    verifiedAt: saved.verifiedAt,
  };
}

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  const cfg = getLlmConfig();
  return NextResponse.json({
    data: {
      enabled: cfg.enabled,
      provider: cfg.provider,
      endpoint: cfg.endpoint,
      model: cfg.model,
      hasApiKey: Boolean(cfg.apiKey),
      verified: cfg.verified,
      verifiedAt: cfg.verifiedAt ?? null,
    },
  });
}

export async function PUT(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });

  const body = (await req.json()) as Partial<LlmConfig> & { testConnection?: boolean };
  const prev = getLlmConfig();

  const provider: AiProviderType = body.provider ?? prev.provider;
  const endpoint =
    provider === "gemini"
      ? GEMINI_OPENAI_ENDPOINT
      : (body.endpoint ?? prev.endpoint).trim();
  const rawModel =
    (body.model ?? prev.model).trim() ||
    (provider === "gemini" ? DEFAULT_GEMINI_MODEL : "gpt-4o-mini");
  const model = provider === "gemini" ? normalizeGeminiModel(rawModel) : rawModel;
  const apiKey = body.apiKey !== undefined ? body.apiKey.trim() : prev.apiKey;

  if (provider === "disabled") {
    const disabledCfg: LlmConfig = {
      enabled: false,
      provider: "disabled",
      endpoint,
      model,
      apiKey,
      verified: false,
    };
    setKv("llm_config", disabledCfg);
    return NextResponse.json({
      data: {
        enabled: false,
        provider: "disabled",
        endpoint,
        model,
        hasApiKey: Boolean(apiKey),
        verified: false,
        verifiedAt: null,
      },
    });
  }

  let verified = false;
  let verifyError = "";

  if (provider === "local-heuristic") {
    const testDrafts = parseWithSmartHeuristics({
      text: "Spent 1.000 BHD test",
      today: new Date().toISOString().slice(0, 10),
      defaultCurrency: "BHD",
      defaultAccount: "DailyAccount",
      accounts: ["DailyAccount"],
      categories: [],
      budgets: [],
      tags: [],
    });
    verified = testDrafts.length > 0;
  } else {
    if (!endpoint) {
      return NextResponse.json(
        { error: "Endpoint URL is required for external AI providers." },
        { status: 400 },
      );
    }
    if (provider === "gemini" && !apiKey) {
      return NextResponse.json(
        { error: "A Google AI Studio (Gemini) key is required to verify Gemini." },
        { status: 400 },
      );
    }
    try {
      await verifyLlmConfig({
        enabled: true,
        provider,
        endpoint,
        model,
        apiKey,
        verified: false,
      });
      verified = true;
    } catch (e) {
      verifyError = (e as Error).message || "Connection test failed";
    }
  }

  if (!verified) {
    const failedCfg: LlmConfig = {
      enabled: false,
      provider,
      endpoint,
      model,
      apiKey,
      verified: false,
    };
    setKv("llm_config", failedCfg);
    return NextResponse.json(
      { error: `AI verification failed: ${verifyError}` },
      { status: 400 },
    );
  }

  const verifiedAt = new Date().toISOString();
  const next: LlmConfig = {
    enabled: body.enabled ?? true,
    provider,
    endpoint,
    model,
    apiKey,
    verified: true,
    verifiedAt,
  };
  setKv("llm_config", next);

  return NextResponse.json({
    data: {
      enabled: next.enabled,
      provider: next.provider,
      endpoint: next.endpoint,
      model: next.model,
      hasApiKey: Boolean(next.apiKey),
      verified: next.verified,
      verifiedAt: next.verifiedAt,
    },
  });
}

export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });

  const body = (await req.json()) as {
    text?: string;
    attachments?: AttachmentPayload[];
    today?: string;
    defaultCurrency?: string;
    defaultAccount?: string;
    accounts?: string[];
    categories?: string[];
    budgets?: string[];
    tags?: string[];
    accountDetails?: AccountContextItem[];
    budgetDetails?: BudgetContextItem[];
    piggyDetails?: PiggyContextItem[];
    billDetails?: BillContextItem[];
    categoryDetails?: CategoryContextItem[];
    merchantMemory?: SmartParseContext["merchantMemory"];
    financialDigest?: SmartParseContext["financialDigest"];
    history?: SmartParseContext["history"];
  };

  const text = (body.text ?? "").trim();
  const attachments = body.attachments ?? [];
  if (!text && attachments.length === 0) {
    return NextResponse.json({ error: "Enter text or attach a file to parse" }, { status: 400 });
  }

  const today = body.today || new Date().toISOString().slice(0, 10);
  const defaultCurrency = body.defaultCurrency || "BHD";
  const defaultAccount = body.defaultAccount || "";
  const cfg = getLlmConfig();

  const ctx: SmartParseContext = {
    text: text || "Extract the transaction details from the attached receipt/document.",
    today,
    defaultCurrency,
    defaultAccount,
    accounts: body.accounts ?? [],
    categories: body.categories ?? [],
    budgets: body.budgets ?? [],
    tags: body.tags ?? [],
    accountDetails: body.accountDetails,
    budgetDetails: body.budgetDetails,
    piggyDetails: body.piggyDetails,
    billDetails: body.billDetails,
    categoryDetails: body.categoryDetails,
    merchantMemory: body.merchantMemory,
    financialDigest: body.financialDigest,
    history: body.history,
  };

  if ((cfg.provider === "gemini" || cfg.provider === "openai-compatible") && cfg.endpoint) {
    try {
      const llmRes = await parseWithLlm(cfg, { ...ctx, attachments });
      if (llmRes.drafts.length > 0 || llmRes.reply) {
        return NextResponse.json({
          data: llmRes.drafts,
          reply: llmRes.reply || undefined,
          engine: cfg.provider === "gemini" ? "gemini" : "llm",
        });
      }
    } catch {
      // Fall back to deterministic smart parser if LLM fails
    }
  }

  const fallbackText =
    text ||
    attachments.map((a) => a.name.replace(/\.[^.]+$/, "")).join(" ");

  const drafts = parseWithSmartHeuristics({ ...ctx, text: fallbackText });
  const reply = generateSmartReply({ ...ctx, text: fallbackText }, drafts);

  if (drafts.length === 0 && attachments.length > 0) {
    drafts.push({
      action_type: "transaction",
      type: "withdrawal",
      amount: "0.000",
      currency_code: defaultCurrency,
      description: attachments[0].name.replace(/\.[^.]+$/, "") || "Receipt Expense",
      source_name: defaultAccount,
      destination_name: attachments[0].name.replace(/\.[^.]+$/, "") || "Merchant",
      category_name: "",
      budget_name: "",
      tags: ["receipt"],
      date: today,
    });
  }

  return NextResponse.json({
    data: drafts,
    reply: reply || undefined,
    engine: "smart-local",
  });
}
