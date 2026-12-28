import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { isOutsideSpeedDialTarget, SpeedDialFab } from "./speed-dial-fab";

function renderFab(isOpen: boolean): string {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(
        SpeedDialFab as React.ComponentType<{ isOpen?: boolean; onToggle?: () => void }>,
        { isOpen, onToggle: () => {} },
      ),
    ),
  );
}

describe("isOutsideSpeedDialTarget", () => {
  it("treats null targets, backdrop nodes, and empty gaps as outside targets", () => {
    const pillIcon = {
      closest: () => pillButton,
    } as unknown as EventTarget & HTMLElement;
    const pillButton = {
      closest: () => pillButton,
    } as unknown as HTMLElement;
    const gapNode = {
      closest: () => null,
    } as unknown as EventTarget & HTMLElement;
    const outsideNode = {
      closest: () => null,
    } as unknown as EventTarget & HTMLElement;
    const toggleInner = {} as unknown as EventTarget & HTMLElement;

    const actionsSet = new Set<unknown>([pillButton, pillIcon, gapNode]);
    const buttonSet = new Set<unknown>([toggleInner]);
    const actionsEl = { contains: (n: Node | null) => actionsSet.has(n) };
    const buttonEl = { contains: (n: Node | null) => buttonSet.has(n) };

    expect(isOutsideSpeedDialTarget(null, actionsEl, buttonEl)).toBe(true);
    expect(isOutsideSpeedDialTarget(outsideNode, actionsEl, buttonEl)).toBe(true);
    expect(isOutsideSpeedDialTarget(gapNode, actionsEl, buttonEl)).toBe(true);

    expect(isOutsideSpeedDialTarget(pillButton as unknown as EventTarget, actionsEl, buttonEl)).toBe(false);
    expect(isOutsideSpeedDialTarget(pillIcon, actionsEl, buttonEl)).toBe(false);
    expect(isOutsideSpeedDialTarget(toggleInner, actionsEl, buttonEl)).toBe(false);
  });

  it("checks parentElement.closest for text nodes inside an action pill", () => {
    const pillLink = {} as unknown as HTMLElement;
    const textNode = {
      parentElement: {
        closest: (selector: string) => (selector === "a, button" ? pillLink : null),
      },
    } as unknown as EventTarget;
    const actionsSet = new Set<unknown>([pillLink, textNode]);
    const actionsEl = { contains: (n: Node | null) => actionsSet.has(n) };

    expect(isOutsideSpeedDialTarget(textNode, actionsEl, null)).toBe(false);
  });
});

describe("SpeedDialFab outside-click dismissal markup", () => {
  it("renders non-blocking wrappers, interactive pills, and full-viewport clickable backdrop when open", () => {
    const html = renderFab(true);

    expect(html).toContain('data-testid="fab-backdrop"');
    expect(html).toContain("fixed inset-0 z-40");
    expect(html).toContain("select-none cursor-pointer touch-none");
    expect(html).toContain("drawer-backdrop-in");
    expect(html).toContain("pointer-events-none fixed right-4");
    expect(html).toContain("px-4 pt-4 pb-4");
    expect(html).toContain("fab-pill-in pointer-events-auto");
    expect(html).toContain("pointer-events-auto flex size-14");
  });
});
