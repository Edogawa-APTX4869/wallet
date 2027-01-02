import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import {
  hasPendingMathOperators,
  requestFormSubmit,
  resolveAmountKeyAction,
  shouldSubmitFormOnCtrlEnter,
} from "@/lib/keyboard";
import { ConfirmSheet } from "@/components/action-sheets";
import { Input } from "@/components/ui";

const SRC_ROOT = path.resolve(process.cwd(), "src");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), "utf8");
}

describe("keyboard ergonomics helpers", () => {
  it("detects pending math operators while ignoring plain or signed numbers", () => {
    expect(hasPendingMathOperators("")).toBe(false);
    expect(hasPendingMathOperators("0.3")).toBe(false);
    expect(hasPendingMathOperators("250")).toBe(false);
    expect(hasPendingMathOperators("-15")).toBe(false);
    expect(hasPendingMathOperators("+15.5")).toBe(false);

    expect(hasPendingMathOperators("150 + 25 * 3")).toBe(true);
    expect(hasPendingMathOperators("10/2")).toBe(true);
    expect(hasPendingMathOperators("(4+5)")).toBe(true);
    expect(hasPendingMathOperators("0.3+0.7")).toBe(true);
  });

  it("submits directly on Enter for plain amounts (e.g. 0.3) and evaluates first when formula is active", () => {
    // Plain number + Enter -> submit immediately (user screenshot scenario)
    expect(resolveAmountKeyAction({ key: "Enter", expr: "0.3" })).toBe("submit");
    expect(resolveAmountKeyAction({ key: "Enter", expr: "250", shiftKey: true })).toBe(
      "submit-another",
    );

    // Math formula: 1st Enter evaluates, 2nd Enter submits
    expect(resolveAmountKeyAction({ key: "Enter", expr: "150 + 25" })).toBe("evaluate");
    expect(resolveAmountKeyAction({ key: "Enter", expr: "175" })).toBe("submit");

    // "=" key only evaluates active formulas
    expect(resolveAmountKeyAction({ key: "=", expr: "150 + 25" })).toBe("evaluate");
    expect(resolveAmountKeyAction({ key: "=", expr: "175" })).toBe("none");

    // Ctrl/Cmd+Enter always submits even with un-evaluated math (mutation evaluates expr too)
    expect(
      resolveAmountKeyAction({ key: "Enter", expr: "150 + 25", ctrlOrMeta: true }),
    ).toBe("submit");
    expect(
      resolveAmountKeyAction({
        key: "Enter",
        expr: "150 + 25",
        ctrlOrMeta: true,
        shiftKey: true,
      }),
    ).toBe("submit-another");

    // Never hijack IME composition Enter
    expect(
      resolveAmountKeyAction({ key: "Enter", expr: "0.3", isComposing: true }),
    ).toBe("none");
  });

  it("checks Ctrl/Cmd+Enter submit predicate and safely requests form submission", () => {
    expect(shouldSubmitFormOnCtrlEnter({ key: "Enter", ctrlKey: true })).toBe(true);
    expect(shouldSubmitFormOnCtrlEnter({ key: "Enter", metaKey: true })).toBe(true);
    expect(shouldSubmitFormOnCtrlEnter({ key: "Enter" })).toBe(false);
    expect(
      shouldSubmitFormOnCtrlEnter({ key: "Enter", ctrlKey: true, isComposing: true }),
    ).toBe(false);

    let requested = false;
    const enabledForm = {
      querySelector: () => ({ disabled: false }),
      requestSubmit: () => {
        requested = true;
      },
    } as unknown as HTMLFormElement;
    expect(requestFormSubmit(enabledForm)).toBe(true);
    expect(requested).toBe(true);

    let blockedRequested = false;
    const disabledForm = {
      querySelector: () => ({ disabled: true }),
      requestSubmit: () => {
        blockedRequested = true;
      },
    } as unknown as HTMLFormElement;
    expect(requestFormSubmit(disabledForm)).toBe(false);
    expect(blockedRequested).toBe(false);
  });
});

describe("system-wide keyboard forms & guards", () => {
  it("renders ConfirmSheet inside a semantic form with submit confirm button", () => {
    const html = renderToStaticMarkup(
      createElement(ConfirmSheet, {
        open: true,
        onClose: () => {},
        onConfirm: () => {},
        title: "Delete rule?",
        confirmLabel: "Delete",
      }),
    );
    expect(html).toContain("<form");
    expect(html).toContain('type="submit"');
    expect(html).toContain('type="button"');
  });

  it("ensures /new wraps its workspace in a non-nested <form> and uses resolveAmountKeyAction", () => {
    const newTxSrc = readSrc("app/(app)/new/new-transaction.tsx");
    expect(newTxSrc).toContain("resolveAmountKeyAction");
    expect(newTxSrc).toContain('aria-label="Save transaction"');
    expect(newTxSrc).toContain('type="submit"');
    expect(newTxSrc).toContain("<form\n      noValidate");
    // Ensure main form closes cleanly before Setup Currency ModalSheet form (no nested <form>)
    const mainFormEnd = newTxSrc.indexOf("</form>\n\n      {/* ====");
    const modalStart = newTxSrc.indexOf('"SETUP CURRENCY" MODAL SHEET');
    expect(mainFormEnd).toBeGreaterThan(-1);
    expect(modalStart).toBeGreaterThan(mainFormEnd);
  });

  it("ensures TagMultiSelect allows idle Enter/Ctrl+Enter bubbling and action panels use forms/Enter handlers", () => {
    expect(readSrc("components/tag-multi-select.tsx")).toContain(
      "if (e.ctrlKey || e.metaKey)",
    );
    expect(readSrc("components/transactions-bulk-bar.tsx")).toContain(
      "useEscapeDismiss(",
    );
    expect(readSrc("components/transactions-bulk-bar.tsx")).toContain("<form");
    expect(readSrc("components/direct-period-picker.tsx")).toContain("Apply custom dates");
    expect(readSrc("components/direct-period-picker.tsx")).toContain("<form");
    expect(readSrc("components/filter-bar-desktop.tsx")).toContain('type="submit"');
    expect(readSrc("components/filter-dock-mobile.tsx")).toContain('type="submit"');
    expect(readSrc("app/(app)/piggy-banks/piggy-banks-client.tsx")).toContain(
      "adjustMut.mutate({ p, sign: 1 })",
    );
    expect(readSrc("app/(app)/piggy-banks/piggy-banks-client.tsx")).toContain("<form");
    expect(readSrc("app/(app)/settings/settings-client.tsx")).toContain("<form");
    expect(readSrc("components/providers.tsx")).toContain("shouldSubmitFormOnCtrlEnter");
  });
});

describe("mobile virtual keyboards & swipe-typing compatibility", () => {
  it("applies smart Input defaults for natural text, numeric, search, url, and caller overrides", () => {
    const plainHtml = renderToStaticMarkup(createElement(Input, { placeholder: "Description" }));
    expect(plainHtml).toContain('autoCorrect="on"');
    expect(plainHtml).toContain('autoCapitalize="sentences"');
    expect(plainHtml).toContain('spellCheck="true"');

    const decimalHtml = renderToStaticMarkup(createElement(Input, { inputMode: "decimal" }));
    expect(decimalHtml).toContain('inputMode="decimal"');
    expect(decimalHtml).toContain('autoCorrect="off"');
    expect(decimalHtml).toContain('autoCapitalize="none"');
    expect(decimalHtml).toContain('spellCheck="false"');

    const numberHtml = renderToStaticMarkup(createElement(Input, { type: "number" }));
    expect(numberHtml).toContain('inputMode="decimal"');
    expect(numberHtml).toContain('autoCorrect="off"');
    expect(numberHtml).toContain('autoCapitalize="none"');

    const searchHtml = renderToStaticMarkup(createElement(Input, { type: "search" }));
    expect(searchHtml).toContain('inputMode="search"');
    expect(searchHtml).toContain('enterKeyHint="search"');
    expect(searchHtml).toContain('autoCorrect="on"');
    expect(searchHtml).toContain('autoCapitalize="sentences"');

    const urlHtml = renderToStaticMarkup(createElement(Input, { type: "url" }));
    expect(urlHtml).toContain('inputMode="url"');
    expect(urlHtml).toContain('autoCorrect="off"');
    expect(urlHtml).toContain('autoCapitalize="none"');
    expect(urlHtml).toContain('spellCheck="false"');

    const overrideHtml = renderToStaticMarkup(
      createElement(Input, {
        autoCorrect: "off",
        autoCapitalize: "characters",
        spellCheck: false,
      }),
    );
    expect(overrideHtml).toContain('autoCorrect="off"');
    expect(overrideHtml).toContain('autoCapitalize="characters"');
    expect(overrideHtml).toContain('spellCheck="false"');
  });

  it("ensures money/numeric inputs use decimal/numeric inputMode and natural-text inputs allow swipe typing", () => {
    const newTxSrc = readSrc("app/(app)/new/new-transaction.tsx");
    expect(newTxSrc).toMatch(/id="desktop-amount"[\s\S]*?inputMode="decimal"/);
    expect(newTxSrc).toContain("target?.closest(\"input, textarea, select, [contenteditable='true'], [data-no-swipe]\")");
    expect(newTxSrc).toContain("Math.abs(deltaX) > Math.abs(deltaY) * 1.5");

    const debtSrc = readSrc("app/(app)/reports/components/debt-tab.tsx");
    expect((debtSrc.match(/type="number"\s+inputMode="decimal"/g) ?? []).length).toBe(3);

    const outlookSrc = readSrc("app/(app)/reports/components/outlook-tab.tsx");
    expect((outlookSrc.match(/type="number"\s+inputMode="decimal"/g) ?? []).length).toBe(2);

    const ruleModalsSrc = readSrc("app/(app)/rules/rule-modals.tsx");
    expect(ruleModalsSrc).toContain('inputMode={isAmountTrigger ? "decimal" : undefined}');
    expect(ruleModalsSrc).toContain('inputMode={isAmountAction ? "decimal" : undefined}');

    const recModalsSrc = readSrc("app/(app)/rules/recurrence-modals.tsx");
    expect(recModalsSrc).toContain('inputMode="decimal"');
    expect(recModalsSrc).toMatch(/type="number"\s+inputMode="numeric"\s+min=\{1\}\s+max=\{31\}/);
    expect(recModalsSrc).toMatch(/type="number"\s+inputMode="numeric"\s+min=\{0\}\s+max=\{31\}/);
    expect(recModalsSrc).toMatch(/type="number"\s+inputMode="numeric"\s+min=\{1\}\s+max=\{255\}/);

    const billModalsSrc = readSrc("app/(app)/rules/bill-modals.tsx");
    expect(billModalsSrc).toContain('inputMode="decimal"');
    expect(billModalsSrc).toMatch(/type="number"\s+inputMode="numeric"\s+min=\{0\}\s+max=\{31\}/);

    const settingsSrc = readSrc("app/(app)/settings/settings-client.tsx");
    expect(settingsSrc).toMatch(/value=\{llmEndpoint\}|placeholder=\{llmConfigQ\.data\?\.endpoint/);
    expect((settingsSrc.match(/inputMode="url"/g) ?? []).length).toBe(2);
    expect(settingsSrc).toContain('inputMode="search"');

    const tagSrc = readSrc("components/tag-multi-select.tsx");
    expect(tagSrc).toContain('autoCorrect="on"');
    expect(tagSrc).toContain('autoCapitalize="sentences"');
    expect(tagSrc).toContain("spellCheck={true}");
    expect(tagSrc).not.toContain('autoCorrect="off"');

    const catSrc = readSrc("app/(app)/categories/categories-client.tsx");
    expect((catSrc.match(/autoCorrect="on"/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const cascadeSrc = readSrc("components/category-cascade.tsx");
    expect((cascadeSrc.match(/autoCorrect="on"/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const chatSrc = readSrc("components/magic-chatbar.tsx");
    expect(chatSrc).toContain('enterKeyHint="send"');
    expect(chatSrc).toContain('autoCorrect="on"');

    const csvSrc = readSrc("components/csv-import-modal.tsx");
    expect(csvSrc).toContain('autoCorrect="off"');
    expect(csvSrc).toContain("spellCheck={false}");

    // Ensure Capacitor Android does not hijack WebView's InputConnection
    const capConfigSrc = fs.readFileSync(
      path.resolve(SRC_ROOT, "..", "capacitor.config.ts"),
      "utf8",
    );
    expect(capConfigSrc).toContain("captureInput: false");
    expect(capConfigSrc).not.toContain("captureInput: true");
  });

  it("enforces consistent sentence-case capitalization (no autoCapitalize=words anywhere)", () => {
    const collectTsx = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTsx(full));
        else if (entry.name.endsWith(".tsx") && !entry.name.includes(".test.")) out.push(full);
      }
      return out;
    };

    const wordsOffenders: string[] = [];
    for (const file of collectTsx(SRC_ROOT)) {
      const src = fs.readFileSync(file, "utf8");
      if (/autoCapitalize\s*=\s*["']words["']|autoCapitalize\s*=\s*\{[^}]*["']words["']/.test(src)) {
        wordsOffenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(wordsOffenders).toEqual([]);

    const selectionSrc = readSrc("components/wallet-selection-views.tsx");
    expect((selectionSrc.match(/autoCapitalize="sentences"/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(readSrc("components/account-picker.tsx")).toContain('autoCapitalize="sentences"');
    expect(readSrc("components/command-palette.tsx")).toContain('autoCapitalize="sentences"');
    expect(readSrc("components/resource-icon.tsx")).toContain('autoCapitalize="sentences"');
    expect(readSrc("components/tag-multi-select.tsx")).toContain('autoCapitalize="sentences"');
    expect(readSrc("components/transactions-bulk-bar.tsx")).toContain('autoCapitalize="sentences"');
  });
});
