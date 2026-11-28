import Decimal from "decimal.js";

export type MathToken =
  | { type: "number"; value: Decimal }
  | { type: "operator"; op: "+" | "-" | "*" | "/" }
  | { type: "left_paren" }
  | { type: "right_paren" };

export function tokenizeMathExpression(expr: string): MathToken[] {
  const cleaned = expr.trim();
  if (!cleaned) return [];

  const tokens: MathToken[] = [];
  let i = 0;

  while (i < cleaned.length) {
    const char = cleaned[i];

    if (/\s/.test(char)) {
      i++;
      continue;
    }

    if (char === "(") {
      tokens.push({ type: "left_paren" });
      i++;
      continue;
    }

    if (char === ")") {
      tokens.push({ type: "right_paren" });
      i++;
      continue;
    }

    if (char === "+" || char === "-" || char === "*" || char === "/") {
      const prevToken = tokens[tokens.length - 1];
      const isUnaryMinus =
        char === "-" &&
        (!prevToken || prevToken.type === "operator" || prevToken.type === "left_paren");

      if (isUnaryMinus) {
        let numStr = "-";
        i++;
        while (i < cleaned.length && /\s/.test(cleaned[i])) i++;
        while (i < cleaned.length && /[\d.]/.test(cleaned[i])) {
          numStr += cleaned[i];
          i++;
        }
        if (numStr === "-") {
          continue;
        }
        try {
          tokens.push({ type: "number", value: new Decimal(numStr) });
        } catch {
          // Malformed number
        }
        continue;
      }

      const isUnaryPlus =
        char === "+" &&
        (!prevToken || prevToken.type === "operator" || prevToken.type === "left_paren");
      if (isUnaryPlus) {
        i++;
        continue;
      }

      tokens.push({ type: "operator", op: char });
      i++;
      continue;
    }

    if (/[\d.]/.test(char)) {
      let numStr = "";
      while (i < cleaned.length && /[\d.]/.test(cleaned[i])) {
        numStr += cleaned[i];
        i++;
      }
      try {
        tokens.push({ type: "number", value: new Decimal(numStr) });
      } catch {
        // Ignore malformed token
      }
      continue;
    }

    i++;
  }

  return tokens;
}

export function evaluateCalcExpression(expr: string): string {
  if (!expr || !expr.trim()) return "0";

  try {
    const tokens = tokenizeMathExpression(expr);
    if (tokens.length === 0) return "0";

    while (tokens.length > 0 && tokens[tokens.length - 1].type === "operator") {
      tokens.pop();
    }
    if (tokens.length === 0) return "0";

    const outputQueue: MathToken[] = [];
    const operatorStack: MathToken[] = [];

    const precedence: Record<string, number> = {
      "+": 1,
      "-": 1,
      "*": 2,
      "/": 2,
    };

    for (const token of tokens) {
      if (token.type === "number") {
        outputQueue.push(token);
      } else if (token.type === "operator") {
        while (
          operatorStack.length > 0 &&
          operatorStack[operatorStack.length - 1].type === "operator" &&
          precedence[
            (operatorStack[operatorStack.length - 1] as Extract<MathToken, { type: "operator" }>).op
          ] >= precedence[token.op]
        ) {
          outputQueue.push(operatorStack.pop()!);
        }
        operatorStack.push(token);
      } else if (token.type === "left_paren") {
        operatorStack.push(token);
      } else if (token.type === "right_paren") {
        while (
          operatorStack.length > 0 &&
          operatorStack[operatorStack.length - 1].type !== "left_paren"
        ) {
          outputQueue.push(operatorStack.pop()!);
        }
        if (
          operatorStack.length > 0 &&
          operatorStack[operatorStack.length - 1].type === "left_paren"
        ) {
          operatorStack.pop();
        }
      }
    }

    while (operatorStack.length > 0) {
      const top = operatorStack.pop()!;
      if (top.type !== "left_paren" && top.type !== "right_paren") {
        outputQueue.push(top);
      }
    }

    if (outputQueue.length === 0) return "0";

    const evalStack: Decimal[] = [];

    for (const token of outputQueue) {
      if (token.type === "number") {
        evalStack.push(token.value);
      } else if (token.type === "operator") {
        if (evalStack.length < 2) continue;
        const b = evalStack.pop()!;
        const a = evalStack.pop()!;
        let res: Decimal;

        switch (token.op) {
          case "+":
            res = a.plus(b);
            break;
          case "-":
            res = a.minus(b);
            break;
          case "*":
            res = a.mul(b);
            break;
          case "/":
            if (b.isZero()) {
              res = new Decimal(0);
            } else {
              res = a.div(b);
            }
            break;
          default:
            res = new Decimal(0);
        }
        evalStack.push(res);
      }
    }

    if (evalStack.length === 0) return "0";
    const finalVal = evalStack[0];
    if (finalVal.isNegative()) return "0";

    const fixedStr = finalVal.toFixed();
    return fixedStr.includes(".") ? fixedStr.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : fixedStr;
  } catch {
    return "0";
  }
}

export function applyDenominationChip(currentExpr: string, delta: number): string {
  const currentVal = new Decimal(evaluateCalcExpression(currentExpr));
  const nextVal = currentVal.plus(delta);
  return nextVal.isNegative() ? "0" : nextVal.toString();
}
