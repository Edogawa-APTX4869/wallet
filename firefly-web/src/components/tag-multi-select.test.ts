import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  addTagsToList,
  filterTagOptions,
  formatTagList,
  normalizeTagToken,
  parseTagList,
  removeTagFromList,
  TagMultiSelect,
  toggleTagInList,
} from "./tag-multi-select";

describe("tag-multi-select helpers", () => {
  it("normalizes tokens by trimming whitespace and stripping leading hashes", () => {
    expect(normalizeTagToken("  #Kuwait  ")).toBe("Kuwait");
    expect(normalizeTagToken("###Winter2026")).toBe("Winter2026");
    expect(normalizeTagToken("  # # food ")).toBe("food");
    expect(normalizeTagToken("   ")).toBe("");
  });

  it("parses and formats comma-separated tag lists with case-insensitive deduplication", () => {
    expect(parseTagList("Kuwait, #Winter2026, kuwait , , food")).toEqual([
      "Kuwait",
      "Winter2026",
      "food",
    ]);
    expect(parseTagList("")).toEqual([]);
    expect(formatTagList(["Kuwait", "kuwait", "Winter2026", "  #food "])).toBe(
      "Kuwait, Winter2026, food",
    );
  });

  it("adds single and comma-separated pasted tags without case-insensitive duplicates", () => {
    expect(addTagsToList(["Kuwait"], "Winter2026")).toEqual(["Kuwait", "Winter2026"]);
    expect(addTagsToList(["Kuwait"], "kuwait, #Winter2026, Airport, airport")).toEqual([
      "Kuwait",
      "Winter2026",
      "Airport",
    ]);
    expect(addTagsToList([], "  ")).toEqual([]);
  });

  it("toggles and removes tags case-insensitively without disturbing other selected tags", () => {
    expect(toggleTagInList(["Kuwait", "Winter2026"], "travel")).toEqual([
      "Kuwait",
      "Winter2026",
      "travel",
    ]);
    expect(toggleTagInList(["Kuwait", "Winter2026"], "kuwait")).toEqual(["Winter2026"]);
    expect(removeTagFromList(["Kuwait", "Winter2026", "travel"], "WINTER2026")).toEqual([
      "Kuwait",
      "travel",
    ]);
  });

  it("filters tag options with prefix matches first, includes newly added tags, and tracks exactMatch", () => {
    const res = filterTagOptions(
      ["Food", "Travel: Winter", "Winter2026", "Kuwait"],
      "wint",
      ["Kuwait", "NewCustomTag"],
    );
    expect(res.normalizedQuery).toBe("wint");
    expect(res.exactMatch).toBe(false);
    // "Winter2026" starts with "wint", whereas "Travel: Winter" only contains it.
    expect(res.options.map((o) => o.tag)).toEqual(["Winter2026", "Travel: Winter"]);

    const customRes = filterTagOptions(["Kuwait"], "newcustom", ["Kuwait", "NewCustomTag"]);
    expect(customRes.exactMatch).toBe(false);
    expect(customRes.options).toEqual([{ tag: "NewCustomTag", selected: true }]);

    const exactRes = filterTagOptions(["Kuwait", "Winter2026"], "#kuwait", ["Kuwait"]);
    expect(exactRes.normalizedQuery).toBe("kuwait");
    expect(exactRes.exactMatch).toBe(true);
    expect(exactRes.options).toEqual([{ tag: "Kuwait", selected: true }]);
  });
});

describe("TagMultiSelect component", () => {
  it("renders selected tag chips with disambiguated remove buttons, combobox semantics, and no datalist", () => {
    const html = renderToStaticMarkup(
      React.createElement(TagMultiSelect, {
        id: "tx-tags",
        value: "Kuwait, Winter2026",
        onChange: () => {},
        availableTags: ["Kuwait", "Winter2026", "Groceries"],
      }),
    );

    expect(html).toContain("#Kuwait");
    expect(html).toContain("#Winter2026");
    expect(html).toContain('aria-label="Remove tag Kuwait"');
    expect(html).toContain('aria-label="Remove tag Winter2026"');
    expect(html).toContain('type="button"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('id="tx-tags"');
    expect(html).not.toContain("<datalist");
  });
});
