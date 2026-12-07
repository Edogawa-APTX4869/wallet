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
    expect(readSrc("app/(app)/settings/settings-client.tsx")).toContain(
      "createLoanCatMut.mutate()",
    );
    expect(readSrc("components/providers.tsx")).toContain("shouldSubmitFormOnCtrlEnter");
  });
});
