import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

function walkTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, out);
    } else if (full.endsWith(".tsx") && !full.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

interface ExtractedTag {
  tagName: string;
  line: number;
  text: string;
}

/**
 * Balanced-brace JSX opening tag extractor so props containing arrow functions
 * or nested JSX/object expressions do not prematurely terminate tag scanning.
 */
function extractJsxOpeningTags(src: string, tagNames: string[]): ExtractedTag[] {
  const results: ExtractedTag[] = [];
  const startRe = new RegExp(`<(${tagNames.join("|")})(?=[\\s/>])`, "g");
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(src))) {
    const tagName = m[1];
    let i = m.index + m[0].length;
    let braceDepth = 0;
    let inStr: string | null = null;
    while (i < src.length) {
      const ch = src[i];
      if (inStr) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
      } else {
        if (ch === '"' || ch === "'" || ch === "`") {
          inStr = ch;
        } else if (ch === "{") {
          braceDepth++;
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === ">" && braceDepth === 0) {
          const line = src.slice(0, m.index).split("\n").length;
          results.push({ tagName, line, text: src.slice(m.index, i + 1) });
          break;
        }
      }
      i++;
    }
  }
  return results;
}

const APP_TSX_FILES = [
  ...walkTsxFiles(path.join(ROOT, "app")),
  ...walkTsxFiles(path.join(ROOT, "components")),
];

describe("Full-App Mobile Compatibility Guardrails", () => {
  it("protects all compact <button> elements from coarse-pointer 48x48px inflation via data-compact-control", () => {
    const violations: string[] = [];

    for (const file of APP_TSX_FILES) {
      const src = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      for (const tag of extractJsxOpeningTags(src, ["button"])) {
        if (/data-compact-control|data-pagination-dot/.test(tag.text)) continue;
        if (
          /\b(size-[3456789]|h-[456789]|w-[456789]|p-0\.5|p-1(?:\.5)?|px-1\.5|px-2(?:\.5)?|py-0\.5|py-1(?:\.5)?)\b/.test(
            tag.text,
          ) ||
          /text-muted hover:text-danger/.test(tag.text)
        ) {
          violations.push(`${rel}:${tag.line}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("prevents iOS Safari auto-zoom by requiring text-base on all form inputs/selects/textareas using small font utilities", () => {
    const violations: string[] = [];

    for (const file of APP_TSX_FILES) {
      const src = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      for (const tag of extractJsxOpeningTags(src, ["input", "textarea", "Input", "Select"])) {
        if (/type=["'](checkbox|radio|hidden|file|color|range)["']/.test(tag.text)) continue;
        if (/\btext-(xs|sm|\[1[0-5]px\])\b/.test(tag.text) && !/\btext-base\b/.test(tag.text)) {
          violations.push(`${rel}:${tag.line} (${tag.tagName})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("avoids hover-only hidden affordances (bare opacity-0 group-hover:opacity-100) on touch screens", () => {
    const violations: string[] = [];

    for (const file of APP_TSX_FILES) {
      const src = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      const lines = src.split("\n");
      lines.forEach((line, idx) => {
        if (/(?<![a-z]:)opacity-0\s+group-hover:opacity-100/.test(line)) {
          violations.push(`${rel}:${idx + 1}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("provides touch-friendly drag-and-drop reorder handle on Categories screen", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "app/(app)/categories/categories-client.tsx"),
      "utf8",
    );
    expect(src).toContain("Drag to reorder ${group.parent}");
    expect(src).toContain("onPointerDown=");
    expect(src).toContain("touch-none");
  });

  it("keeps DirectPeriodControl bar fluid on narrow mobile viewports without fixed 180px minimum", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "components/direct-period-picker.tsx"),
      "utf8",
    );
    expect(src).not.toContain("min-w-[180px]");
    expect(src).toContain("min-w-0 flex-1 sm:flex-none sm:min-w-[220px]");
  });
});
