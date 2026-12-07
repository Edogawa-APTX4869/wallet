/**
 * Shared system-wide keyboard ergonomics helpers.
 */

export type AmountKeyAction = "none" | "evaluate" | "submit" | "submit-another";

/**
 * Returns true when an amount expression still contains arithmetic operators
 * (`+`, `-`, `*`, `/`, `(`, `)`) beyond an optional leading unary sign.
 */
export function hasPendingMathOperators(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  const rest = trimmed.replace(/^[+-]/, "");
  return /[+\-*/()]/.test(rest);
}

/**
 * Determines how Amount inputs on `/new` and `EditTransactionModal` respond to
 * `Enter` and `=`:
 * - Plain `Enter` on a literal number (e.g. `"0.3"`) immediately submits.
 * - Plain `Enter` on an active math expression (e.g. `"150 + 25 * 3"`) evaluates first.
 * - `Ctrl/Cmd + Enter` always submits (and `Shift` saves & adds another).
 */
export function resolveAmountKeyAction(params: {
  key: string;
  expr: string;
  ctrlOrMeta?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}): AmountKeyAction {
  if (params.isComposing) return "none";
  if (params.key === "=") {
    return hasPendingMathOperators(params.expr) ? "evaluate" : "none";
  }
  if (params.key !== "Enter") return "none";
  if (params.ctrlOrMeta) {
    return params.shiftKey ? "submit-another" : "submit";
  }
  if (hasPendingMathOperators(params.expr)) {
    return "evaluate";
  }
  return params.shiftKey ? "submit-another" : "submit";
}

export function shouldSubmitFormOnCtrlEnter(params: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}): boolean {
  return !params.isComposing && Boolean(params.ctrlKey || params.metaKey) && params.key === "Enter";
}

/**
 * Programmatically submits a `<form>` unless its primary submit button is disabled.
 */
export function requestFormSubmit(form: HTMLFormElement | null | undefined): boolean {
  if (!form) return false;
  const submitBtn = form.querySelector<HTMLButtonElement | HTMLInputElement>(
    'button[type="submit"], input[type="submit"]',
  );
  if (submitBtn?.disabled) return false;

  if (typeof form.requestSubmit === "function") {
    form.requestSubmit(submitBtn ?? undefined);
  } else {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }
  return true;
}

/**
 * Finds the `<form>` inside the topmost open modal dialog, if any.
 */
export function findActiveDialogForm(doc?: Document): HTMLFormElement | null {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!targetDoc) return null;
  const dialogs = targetDoc.querySelectorAll('[role="dialog"][aria-modal="true"]');
  if (dialogs.length === 0) return null;
  const topDialog = dialogs[dialogs.length - 1];
  return topDialog.querySelector("form");
}

/**
 * Focuses the first visible page-level search input (`input[type="search"]` or
 * `input[data-page-search="true"]`) when the user presses `/`.
 */
export function focusPageSearchInput(doc?: Document): boolean {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!targetDoc) return false;
  const candidates = targetDoc.querySelectorAll<HTMLInputElement>(
    'input[type="search"], input[data-page-search="true"]',
  );
  for (const el of candidates) {
    if (el.disabled) continue;
    if (el.closest('[aria-hidden="true"]')) continue;
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) continue;
    el.focus();
    if (typeof el.select === "function") {
      el.select();
    }
    return true;
  }
  return false;
}
