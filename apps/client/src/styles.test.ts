// @vitest-environment node

import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");

// Optical geometry, not surface radii: document/image edge and inline-link focus.
const opticalRadii = new Map([
  [".artifact-document, .artifact-html-frame", "2px"],
  [".artifact-image", "2px"],
  [".fork-parent-link:focus-visible", "3px"],
]);

describe("shared surface radii", () => {
  for (const file of globSync(["apps/client/src/**/*.css", "apps/extension/src/**/*.css"], {
    cwd: root,
  }).sort()) {
    it(`${file} uses the shared scale or explicit component geometry`, () => {
      const css = readFileSync(resolve(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const violations: string[] = [];
      for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = block[1]!.trim().replace(/\s+/g, " ");
        for (const declaration of block[2]!.matchAll(/\bborder(?:-[\w-]+)?-radius:\s*([^;]+);/g)) {
          const value = declaration[1]!.trim();
          if (opticalRadii.get(selector) === value) continue;
          // The composer keeps its existing compact mobile radius.
          if (selector === ".composer-box" && value === "24px") continue;
          const remaining = value
            .replace(/var\(--radius-(?:sm|md|lg)\)/g, "")
            .replace(/var\(--chat-radius(?:-(?:control|card|surface|compact|checkbox))?\)/g, "")
            .replace(/var\(--sidebar-radius-(?:row|menu)\)/g, "")
            .replace(/\b(?:0|50%|999px)(?=\s|$)/g, "")
            .trim();
          if (remaining) violations.push(`${selector}: ${value}`);
        }
      }
      expect(violations).toEqual([]);
    });
  }
});

describe("application typography roles", () => {
  for (const file of globSync("apps/client/src/**/*.css", { cwd: root }).sort()) {
    it(`${file} uses role tokens for font sizes, including shorthand`, () => {
      const css = readFileSync(resolve(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const violations: string[] = [];
      for (const declaration of css.matchAll(/\b(font-size|font):\s*([^;{}]+);/g)) {
        const value = declaration[2]!.trim();
        if (value === "inherit" || /var\(--text-[\w-]+\)/.test(value)) continue;
        violations.push(declaration[0]);
      }
      expect(violations).toEqual([]);
    });
  }
});

describe("working text glint", () => {
  it("is emitted only for users who accept motion and default colours", () => {
    const css = readFileSync(resolve(root, "apps/client/src/styles.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const start = css.indexOf(
      "@media (prefers-reduced-motion: no-preference) and (forced-colors: none)",
    );
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let index = css.indexOf("{", start); index < css.length; index += 1) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}" && (depth -= 1) === 0) {
        end = index;
        break;
      }
    }
    expect(end).toBeGreaterThan(start);
    const gated = css.slice(start, end + 1);
    const outside = css.slice(0, start) + css.slice(end + 1);
    expect(gated).toContain(".working-text {");
    expect(gated).toContain(".working-text-strong {");
    expect(gated).toContain("animation: working-text-glint");
    // Nothing may style the class outside the gate, otherwise reduced motion would not keep plain text.
    expect(outside).not.toMatch(/\.working-text/);
    expect(outside).toContain("@keyframes working-text-glint");
  });
});

describe("spinner", () => {
  const css = readFileSync(resolve(root, "apps/client/src/styles.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

  it("is a masked ring whose thickness is a variable, not a border", () => {
    const rule = css.match(/\n\.spinner \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("--spinner-w:");
    expect(rule).toMatch(/\bmask:/);
    expect(rule).not.toMatch(/\bborder(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?:/);
    // A border draws nothing on the spinner, so a thinner ring has to go through the variable.
    for (const block of css.matchAll(/([^{}]*\.spinner[^{}]*)\{([^{}]*)\}/g)) {
      expect(block[2], block[1]!.trim()).not.toMatch(/\bborder-width:/);
    }
  });

  it("stays still and takes the running colour under reduced motion", () => {
    const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .join("\n");
    expect(reduced).toMatch(/\.spinner\s*\{[^}]*--spinner-color:\s*var\(--status-running\)/);
    expect(reduced).toMatch(/\.spinner,[^{]*\{\s*animation:\s*none/);
  });
});

describe("mobile drawer backdrop and empty workspace header", () => {
  const css = readFileSync(resolve(root, "apps/client/src/styles.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

  it("keeps the drawer backdrop transparent and flat across hover, focus-visible and active states", () => {
    const match = css.match(
      /button\.drawer-backdrop,\s*button\.drawer-backdrop:not\(:disabled,\s*\[aria-disabled="true"\]\):is\(\s*:hover,\s*:focus-visible,\s*:active\s*\)\s*\{([^}]*)\}/,
    );
    expect(match).not.toBeNull();
    expect(match?.[1]).toMatch(/\bbackground:\s*transparent;/);
    expect(match?.[1]).toMatch(/\bbox-shadow:\s*none;/);
    expect(match?.[1]).toMatch(/\bbackdrop-filter:\s*blur\(8px\);/);
  });

  it("hides empty workspace actions and spaces empty-state action buttons", () => {
    expect(css).toMatch(/\.workspace-actions:empty\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/\.new-session-empty button\s*\{\s*margin-top:\s*var\(--space-4\);\s*\}/);
  });

  it("lets the transcription provider region grow naturally without nested scroll clipping", () => {
    expect(css).not.toMatch(
      /\.transcription-provider-region\s*\{[^}]*(?:height:\s*340px|scrollbar-gutter:\s*stable)/,
    );
  });
});

type Specificity = [ids: number, classes: number, elements: number];

function compareSpecificity(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function selectorSpecificity(selector: string): Specificity {
  let ids = 0;
  let classes = 0;
  let elements = 0;

  let index = 0;
  const text = selector.trim();
  while (index < text.length) {
    const ch = text[index]!;
    if (/\s|>|\+|~/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === "#") {
      ids += 1;
      index += 1;
      while (index < text.length && /[A-Za-z0-9_-]/.test(text[index]!)) index += 1;
      continue;
    }
    if (ch === ".") {
      classes += 1;
      index += 1;
      while (index < text.length && /[A-Za-z0-9_-]/.test(text[index]!)) index += 1;
      continue;
    }
    if (ch === "[") {
      classes += 1;
      const close = text.indexOf("]", index + 1);
      index = close === -1 ? text.length : close + 1;
      continue;
    }
    if (ch === ":") {
      const isPseudoElement = text[index + 1] === ":";
      index += isPseudoElement ? 2 : 1;
      const nameStart = index;
      while (index < text.length && /[A-Za-z0-9_-]/.test(text[index]!)) index += 1;
      const name = text.slice(nameStart, index).toLowerCase();
      let args: string | null = null;
      if (text[index] === "(") {
        let depth = 1;
        const argStart = index + 1;
        index += 1;
        while (index < text.length && depth > 0) {
          if (text[index] === "(") depth += 1;
          else if (text[index] === ")") depth -= 1;
          index += 1;
        }
        args = text.slice(argStart, index - 1);
      }
      if (isPseudoElement) {
        elements += 1;
      } else if (name === "where") {
        // :where() always contributes 0 specificity.
      } else if ((name === "is" || name === "not" || name === "has") && args !== null) {
        const inner = splitTopLevelCommas(args).map(selectorSpecificity);
        inner.sort((left, right) => compareSpecificity(right, left));
        if (inner[0]) {
          ids += inner[0][0];
          classes += inner[0][1];
          elements += inner[0][2];
        }
      } else {
        classes += 1;
      }
      continue;
    }
    if (ch === "*") {
      index += 1;
      continue;
    }
    if (/[A-Za-z]/.test(ch)) {
      elements += 1;
      while (index < text.length && /[A-Za-z0-9_-]/.test(text[index]!)) index += 1;
      continue;
    }
    index += 1;
  }

  return [ids, classes, elements];
}

function parseCssRules(file: string): { selector: string; body: string }[] {
  const css = readFileSync(resolve(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: { selector: string; body: string }[] = [];
  for (const block of css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const rawHeader = block[1]!.trim().replace(/\s+/g, " ");
    const body = block[2]!.trim().replace(/\s+/g, " ");
    for (const selector of splitTopLevelCommas(rawHeader)) {
      rules.push({ selector, body });
    }
  }
  return rules;
}

describe("schedules CSS cascade against later base stylesheets", () => {
  const schedulesRules = parseCssRules("apps/client/src/components/schedules.css");
  const controlsRules = parseCssRules("apps/client/src/styles/controls.css");
  const primitivesRules = parseCssRules("apps/client/src/styles/primitives.css");
  const stylesRules = parseCssRules("apps/client/src/styles.css");

  function findRule(
    rules: { selector: string; body: string }[],
    matcher: (rule: { selector: string; body: string }) => boolean,
  ) {
    const found = rules.find(matcher);
    expect(found).toBeDefined();
    return found!;
  }

  it("styles .schedules-search in styles.css after primitives.css so the search icon never overlaps text", () => {
    const primitiveInput = findRule(
      primitivesRules,
      ({ selector, body }) =>
        selector.startsWith("input:not(") && /\bpadding-inline:\s*16px\b/.test(body),
    );
    const sharedSearchInput = findRule(
      stylesRules,
      ({ selector, body }) =>
        selector.includes(".schedules-search") &&
        /\binput$/.test(selector) &&
        /\bpadding-(?:left|inline-start):\s*(?:3[4-9]|[4-9]\d)px\b/.test(body),
    );

    expect(
      compareSpecificity(
        selectorSpecificity(sharedSearchInput.selector),
        selectorSpecificity(primitiveInput.selector),
      ),
    ).toBeGreaterThanOrEqual(0);

    // Component-scoped schedules.css loads before primitives.css in main.tsx and must not rely on a losing rule.
    expect(schedulesRules.some(({ selector }) => selector.includes(".schedules-search"))).toBe(
      false,
    );
  });

  it("keeps schedules.css rules strictly more specific than competing controls.css, primitives.css, and styles.css rules", () => {
    const primaryButton = findRule(
      primitivesRules,
      ({ selector, body }) => selector === "button.primary" && /\bfont-weight:/.test(body),
    );
    const schedulesButton = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector.includes(".schedules-workspace") &&
        /\bbutton$/.test(selector) &&
        /\bfont-weight:\s*var\(--weight-regular\)/.test(body),
    );
    expect(
      compareSpecificity(
        selectorSpecificity(schedulesButton.selector),
        selectorSpecificity(primaryButton.selector),
      ),
    ).toBeGreaterThan(0);

    const iconButton = findRule(
      stylesRules,
      ({ selector, body }) => selector === ".icon-button" && /\bmin-width:/.test(body),
    );
    const chipCloseButton = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector.includes(".schedules-project-filter-chip") &&
        selector.includes("button") &&
        /\bmin-width:\s*24px\b/.test(body) &&
        /\bwidth:\s*24px\b/.test(body),
    );
    expect(
      compareSpecificity(
        selectorSpecificity(chipCloseButton.selector),
        selectorSpecificity(iconButton.selector),
      ),
    ).toBeGreaterThan(0);

    for (const pseudo of [":hover", ":focus-visible", ":active"] as const) {
      const controlButtonState = findRule(controlsRules, ({ selector }) =>
        selector.startsWith(`button${pseudo}:not(`),
      );
      const taskSelectState = findRule(
        schedulesRules,
        ({ selector, body }) =>
          selector.includes(".schedule-task-select") &&
          selector.includes(pseudo) &&
          /\bbackground:\s*transparent\b/.test(body) &&
          /\bbox-shadow:\s*none\b/.test(body),
      );
      expect(
        compareSpecificity(
          selectorSpecificity(taskSelectState.selector),
          selectorSpecificity(controlButtonState.selector),
        ),
      ).toBeGreaterThan(0);
    }

    const controlActive = findRule(controlsRules, ({ selector }) =>
      selector.startsWith("button:active:not("),
    );
    for (const group of [".schedules-segmented", ".schedules-weekday-picker"] as const) {
      const pressed = findRule(
        schedulesRules,
        ({ selector }) => selector.includes(group) && selector.includes('[aria-pressed="true"]'),
      );
      const active = findRule(
        schedulesRules,
        ({ selector }) => selector.includes(group) && selector.includes(":active:not(:disabled)"),
      );
      expect(
        compareSpecificity(
          selectorSpecificity(pressed.selector),
          selectorSpecificity(controlActive.selector),
        ),
      ).toBeGreaterThan(0);
      expect(
        compareSpecificity(
          selectorSpecificity(active.selector),
          selectorSpecificity(pressed.selector),
        ),
      ).toBeGreaterThan(0);
    }

    const taskModelDropdown = findRule(
      stylesRules,
      ({ selector, body }) => selector === ".task-model-dropdown" && /\bz-index:\s*50\b/.test(body),
    );
    const schedulePickerDropdown = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector.includes(".schedule-picker-dropdown") && /\bz-index:\s*140\b/.test(body),
    );
    expect(
      compareSpecificity(
        selectorSpecificity(schedulePickerDropdown.selector),
        selectorSpecificity(taskModelDropdown.selector),
      ),
    ).toBeGreaterThan(0);

    const taskModelSelected = findRule(
      stylesRules,
      ({ selector, body }) =>
        selector === '.task-model-option[aria-selected="true"]' && /\bfont-weight:/.test(body),
    );
    const schedulePickerSelected = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector.includes('.schedule-picker-option[aria-selected="true"]') &&
        /\bfont-weight:\s*var\(--weight-regular\)/.test(body),
    );
    expect(
      compareSpecificity(
        selectorSpecificity(schedulePickerSelected.selector),
        selectorSpecificity(taskModelSelected.selector),
      ),
    ).toBeGreaterThan(0);

    const taskModelTrigger = findRule(
      stylesRules,
      ({ selector }) => selector === ".task-model-trigger",
    );
    const schedulePickerTrigger = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector.includes(".schedule-picker-trigger") &&
        /\bfont-weight:\s*var\(--weight-regular\)/.test(body),
    );
    expect(
      compareSpecificity(
        selectorSpecificity(schedulePickerTrigger.selector),
        selectorSpecificity(taskModelTrigger.selector),
      ),
    ).toBeGreaterThan(0);

    const segmentedButton = findRule(
      schedulesRules,
      ({ selector, body }) =>
        selector === ".schedules-segmented button" && /\bmax-width:\s*100%(?:;|$|\s)/.test(body),
    );
    expect(segmentedButton.body).toMatch(/\bfont-weight:\s*var\(--weight-regular\)/);
  });
});

describe("thought collapse and floating task anchor CSS", () => {
  const chatCss = readFileSync(resolve(root, "apps/client/src/styles/chat.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const chatRules = parseCssRules("apps/client/src/styles/chat.css");
  const stylesRules = parseCssRules("apps/client/src/styles.css");

  it("syncs button.task-anchor on desktop (>=821px) with the left .workspace-title capsule while preserving full mobile width (<=820px)", () => {
    const extractMediaBlocks = (query: string) => {
      const blocks: string[] = [];
      const pattern = new RegExp(`@media \\(${query}\\)\\s*\\{`, "g");
      for (const match of chatCss.matchAll(pattern)) {
        const start = match.index! + match[0].length - 1;
        let depth = 0;
        for (let index = start; index < chatCss.length; index += 1) {
          if (chatCss[index] === "{") depth += 1;
          else if (chatCss[index] === "}" && (depth -= 1) === 0) {
            blocks.push(chatCss.slice(start + 1, index));
            break;
          }
        }
      }
      return blocks.join("\n");
    };

    const desktopCss = extractMediaBlocks("min-width: 821px");
    const anchorMatch = desktopCss.match(
      /\.thread-workspace:not\(\.pending-fork-workspace\) button\.task-anchor\s*\{([^}]*)\}/,
    );
    const compactMatch = desktopCss.match(
      /\.thread-workspace:not\(\.pending-fork-workspace\) button\.task-anchor\.task-anchor-compact\s*\{([^}]*)\}/,
    );
    const bodyMatch = desktopCss.match(
      /\.thread-workspace:not\(\.pending-fork-workspace\) \.task-anchor-body\s*\{([^}]*)\}/,
    );
    const arrowMatch = desktopCss.match(
      /\.thread-workspace:not\(\.pending-fork-workspace\) \.task-anchor-arrow\s*\{([^}]*)\}/,
    );
    expect(anchorMatch).not.toBeNull();
    expect(compactMatch).not.toBeNull();
    expect(bodyMatch).not.toBeNull();
    expect(arrowMatch).toBeNull();

    const anchorBody = anchorMatch![1]!;
    expect(anchorBody).toMatch(/\bright:\s*auto;/);
    expect(anchorBody).toMatch(/\bleft:\s*var\(--space-5\);/);
    expect(anchorBody).toMatch(/\bwidth:\s*fit-content;/);
    expect(anchorBody).toMatch(
      /\bmax-width:\s*var\(\s*--task-anchor-max-width,\s*min\(560px,\s*calc\(100% - 2 \* var\(--space-5\)\)\)\s*\);/,
    );
    expect(anchorBody).toMatch(/\bmargin:\s*0;/);
    expect(anchorBody).toMatch(/\bpadding-inline:\s*var\(--space-4\)\s+var\(--space-3\);/);
    expect(compactMatch![1]!).toMatch(/\bborder-radius:\s*999px;/);
    expect(bodyMatch![1]!).toMatch(/\bflex:\s*0 1 auto;/);

    const mobileCss = extractMediaBlocks("max-width: 820px");
    const mobileAnchorMatch = mobileCss.match(
      /\.thread-workspace:not\(\.pending-fork-workspace\) button\.task-anchor\s*\{([^}]*)\}/,
    );
    expect(mobileAnchorMatch).not.toBeNull();
    const mobileBody = mobileAnchorMatch![1]!;
    expect(mobileBody).toMatch(
      /\bright:\s*calc\(var\(--space-2\) \+ var\(--app-safe-area-right\)\);/,
    );
    expect(mobileBody).toMatch(
      /\bleft:\s*calc\(var\(--space-2\) \+ var\(--app-safe-area-left\)\);/,
    );
    expect(mobileBody).toMatch(/\bwidth:\s*auto;/);
    expect(mobileBody).toMatch(/\bmax-width:\s*none;/);
  });

  it("resets .thought-collapse-steps padding with higher specificity than .message ol", () => {
    const messageOl = stylesRules.find(
      ({ selector, body }) => selector === ".message ol" && /\bpadding-left:\s*22px\b/.test(body),
    );
    const thoughtSteps = chatRules.find(
      ({ selector, body }) =>
        selector.includes(".thought-collapse-steps") && /\bpadding:\s*0\b/.test(body),
    );
    expect(messageOl).toBeDefined();
    expect(thoughtSteps).toBeDefined();
    expect(
      compareSpecificity(
        selectorSpecificity(thoughtSteps!.selector),
        selectorSpecificity(messageOl!.selector),
      ),
    ).toBeGreaterThan(0);
  });

  it("keeps .skill-switch checkbox full-bleed inside .settings-row-control", () => {
    const plainCheckbox = stylesRules.find(
      ({ selector }) => selector === '.settings-row-control input[type="checkbox"]',
    );
    const switchCheckbox = stylesRules.find(
      ({ selector, body }) =>
        selector === '.settings-row-control .skill-switch input[type="checkbox"]' &&
        /\bwidth:\s*100%;/.test(body) &&
        /\bheight:\s*100%;/.test(body),
    );
    expect(plainCheckbox).toBeDefined();
    expect(switchCheckbox).toBeDefined();
    expect(
      compareSpecificity(
        selectorSpecificity(switchCheckbox!.selector),
        selectorSpecificity(plainCheckbox!.selector),
      ),
    ).toBeGreaterThan(0);

    const stylesCss = readFileSync(resolve(root, "apps/client/src/styles.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const forcedBlocks = [...stylesCss.matchAll(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .join("\n");
    expect(forcedBlocks).toMatch(
      /\.skill-switch > span:last-child\s*\{[^}]*border-color:\s*CanvasText;/,
    );
    expect(forcedBlocks).toMatch(
      /\.skill-switch input:checked \+ span\s*\{[^}]*border-color:\s*Highlight;/,
    );
    expect(forcedBlocks).toMatch(
      /\.skill-switch input:disabled \+ span\s*\{[^}]*border-color:\s*GrayText;/,
    );
    expect(forcedBlocks).toMatch(
      /\.skill-switch input:focus-visible:enabled \+ span\s*\{[^}]*outline-color:\s*Highlight;/,
    );
  });

  it("uses scalable relative line-height and forced-colors focus highlight on thought collapse and task anchor", () => {
    const relevantRules = chatRules.filter(
      ({ selector }) => selector.includes(".thought-collapse") || selector.includes(".task-anchor"),
    );
    expect(relevantRules.length).toBeGreaterThan(0);
    for (const rule of relevantRules) {
      expect(rule.body, rule.selector).not.toMatch(/\bline-height:\s*\d+px\b/);
    }
    const forcedBlock = [...chatCss.matchAll(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .join("\n");
    expect(forcedBlock).toMatch(
      /button\.task-anchor:focus-visible[^{]*\{[^}]*outline-color:\s*Highlight;/,
    );
    expect(forcedBlock).toMatch(
      /\.thought-collapse-toggle:focus-visible[^{]*\{[^}]*outline-color:\s*Highlight;/,
    );
  });

  it("does not line-clamp live thoughts and scopes focus-visible outline to the header toggle button", () => {
    const liveClamp = chatRules.find(({ selector }) => selector === ".thought-collapse-live-clamp");
    expect(liveClamp).toBeDefined();
    expect(liveClamp!.body).not.toContain("-webkit-line-clamp");
    expect(liveClamp!.body).toMatch(/\bmax-height:\s*40dvh;/);
    expect(liveClamp!.body).toMatch(/\boverflow-y:\s*auto;/);
    expect(liveClamp!.body).toMatch(/\boverscroll-behavior:\s*contain;/);

    const expandedCardFocus = chatRules.find(
      ({ selector }) =>
        selector ===
          ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded:has( > .thought-collapse-toggle:focus-visible )" ||
        selector ===
          ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded:has(> .thought-collapse-toggle:focus-visible)",
    );
    expect(expandedCardFocus).toBeDefined();
    expect(expandedCardFocus!.body).not.toMatch(/\boutline\b/);
    expect(expandedCardFocus!.body).toMatch(/\bbox-shadow:\s*var\(--chat-shadow\);/);

    const toggleFocusOutline = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse > .thought-collapse-toggle:focus-visible",
    );
    expect(toggleFocusOutline).toBeDefined();
    expect(toggleFocusOutline!.body).toMatch(/\boutline:\s*2px solid var\(--color-lapis\);/);
    expect(toggleFocusOutline!.body).toMatch(/\boutline-offset:\s*2px;/);
  });

  it("keeps collapsed/live thought article transparent, pills the toggle on hover/active, and keeps expanded press local to top header", () => {
    const restingArticle = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse:not(.thought-collapse-expanded)",
    );
    const expandedArticle = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded",
    );
    const baseToggle = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse > .thought-collapse-toggle",
    );
    const canvasToggleHover = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse:not(.thought-collapse-expanded) > .thought-collapse-toggle:hover",
    );
    const canvasToggleActive = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse:not(.thought-collapse-expanded) > .thought-collapse-toggle:active",
    );
    const expandedToggle = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded > .thought-collapse-toggle",
    );
    const expandedToggleActive = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded > .thought-collapse-toggle:active",
    );
    const expandedToggleHoverReset = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace .timeline .message.thought-collapse.thought-collapse-expanded > .thought-collapse-toggle:is(:hover, :focus-visible)",
    );
    const liveBodyRule = chatRules.find(
      ({ selector }) => selector === ".thought-collapse-live-body",
    );

    expect(restingArticle).toBeDefined();
    expect(restingArticle!.body).toMatch(/\bbackground:\s*transparent;/);
    expect(restingArticle!.body).toMatch(/\bbox-shadow:\s*none;/);

    // Collapsed/live article must never wrap live-body in a hover/focus/active bubble.
    expect(
      chatRules.find(
        ({ selector }) =>
          selector.includes(".thought-collapse:has(") &&
          !selector.includes(".thought-collapse-expanded"),
      ),
    ).toBeUndefined();
    expect(
      chatRules.find(({ selector }) =>
        selector.includes(".thought-collapse-expanded:has(> .thought-collapse-toggle:active)"),
      ),
    ).toBeUndefined();

    expect(baseToggle).toBeDefined();
    expect(baseToggle!.body).toMatch(/\bborder-radius:\s*999px;/);
    expect(canvasToggleHover).toBeDefined();
    expect(canvasToggleHover!.body).toMatch(/\bbackground:\s*var\(--color-floating\);/);
    expect(canvasToggleHover!.body).toMatch(/\bbox-shadow:\s*var\(--chat-shadow\);/);
    expect(canvasToggleActive).toBeDefined();
    expect(canvasToggleActive!.body).toMatch(/\bbackground:\s*var\(--sidebar-control-active\);/);
    expect(canvasToggleActive!.body).toMatch(/\bbox-shadow:\s*var\(--sidebar-pressed-shadow\);/);

    expect(expandedArticle).toBeDefined();
    expect(expandedArticle!.body).toMatch(/\bbackground:\s*var\(--color-floating\);/);
    expect(expandedArticle!.body).toMatch(/\bbox-shadow:\s*var\(--chat-inner-shadow\);/);
    expect(expandedArticle!.body).toMatch(/\bmargin-inline:\s*0;/);

    expect(expandedToggle).toBeDefined();
    expect(expandedToggle!.body).toMatch(
      /\bborder-radius:\s*var\(--chat-radius-card\) var\(--chat-radius-card\) 0 0;/,
    );
    expect(expandedToggleHoverReset).toBeDefined();
    expect(expandedToggleHoverReset!.body).toMatch(/\bbackground:\s*transparent;/);
    expect(expandedToggleHoverReset!.body).toMatch(/\bbox-shadow:\s*none;/);
    expect(expandedToggleActive).toBeDefined();
    expect(expandedToggleActive!.body).toMatch(/\bbackground:\s*var\(--sidebar-control-active\);/);
    expect(expandedToggleActive!.body).toMatch(/\bbox-shadow:\s*var\(--sidebar-pressed-shadow\);/);

    expect(liveBodyRule).toBeDefined();
    expect(liveBodyRule!.body).toMatch(/\bmargin:\s*var\(--space-1-5\) var\(--space-2-5\) 0;/);
    expect(liveBodyRule!.body).toMatch(/\bborder-left:\s*2px solid var\(--color-line-strong\);/);
    expect(liveBodyRule!.body).toMatch(/\bcolor:\s*var\(--color-muted-strong\);/);
  });

  it("keeps task-anchor arrow still on hover, rounds open worker-handoff summary on top only, and disables transitions under reduced motion", () => {
    const taskAnchorHoverArrow = chatRules.find(
      ({ selector }) =>
        selector ===
        ".thread-workspace:not(.pending-fork-workspace) button.task-anchor:hover .task-anchor-arrow",
    );
    expect(taskAnchorHoverArrow).toBeDefined();
    expect(taskAnchorHoverArrow!.body).toMatch(/\bcolor:\s*var\(--color-ink-strong\);/);
    expect(taskAnchorHoverArrow!.body).not.toMatch(/\btransform\b/);

    const handoffCard = chatRules.find(({ selector }) => selector === ".worker-handoff-card");
    const handoffOpenSummary = chatRules.find(
      ({ selector }) => selector === ".worker-handoff-card[open] > summary",
    );
    const handoffChevron = chatRules.find(({ selector }) => selector === ".worker-handoff-chevron");
    expect(handoffCard).toBeDefined();
    expect(handoffCard!.body).toMatch(/\btransition:/);
    expect(handoffOpenSummary).toBeDefined();
    expect(handoffOpenSummary!.body).toMatch(
      /\bborder-radius:\s*var\(--chat-radius-card\) var\(--chat-radius-card\) 0 0;/,
    );
    expect(handoffChevron).toBeDefined();
    expect(handoffChevron!.body).toMatch(/\btransition:/);

    const reducedMotionBlock = [
      ...chatCss.matchAll(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g),
    ]
      .map((match) => match[0])
      .join("\n");
    expect(reducedMotionBlock).toContain(".worker-handoff-card");
    expect(reducedMotionBlock).toContain(".worker-handoff-card > summary");
    expect(reducedMotionBlock).toContain(".worker-handoff-chevron");
    expect(reducedMotionBlock).toContain(".thought-collapse-toggle");
    expect(reducedMotionBlock).toContain(".task-anchor-arrow");
  });

  it("scopes worker-handoff focus-visible outline to summary and avoids pre-wrap on markdown body", () => {
    const handoffCardFocus = chatRules.find(
      ({ selector }) => selector === ".worker-handoff-card:has(> summary:focus-visible)",
    );
    const handoffSummaryFocus = chatRules.find(
      ({ selector }) => selector === ".worker-handoff-card > summary:focus-visible",
    );
    expect(handoffCardFocus).toBeDefined();
    expect(handoffCardFocus!.body).not.toMatch(/\boutline\b/);
    expect(handoffSummaryFocus).toBeDefined();
    expect(handoffSummaryFocus!.body).toMatch(/\boutline:\s*2px solid var\(--accent\);/);

    const preWrapBodyRule = chatRules.find(
      ({ selector, body }) =>
        selector.includes(".worker-handoff-body") && /\bwhite-space:\s*pre-wrap;/.test(body),
    );
    expect(preWrapBodyRule).toBeUndefined();

    const forcedBlock = [...chatCss.matchAll(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .join("\n");
    expect(forcedBlock).toMatch(
      /\.worker-handoff-card > summary:focus-visible[^{]*\{[^}]*outline-color:\s*Highlight;/,
    );
  });

  it("defines shuffling dots animation only under prefers-reduced-motion: no-preference with static base fallback, forced-colors support, and no legacy thought header classes", () => {
    const containerRule = chatRules.find(({ selector }) => selector === ".thought-dots-shuffle");
    const dotRule = chatRules.find(({ selector }) => selector === ".thought-dots-shuffle > span");
    expect(containerRule).toBeDefined();
    expect(containerRule!.body).toMatch(/\bwidth:\s*24px;/);
    expect(containerRule!.body).toMatch(/\bheight:\s*14px;/);
    expect(dotRule).toBeDefined();
    expect(dotRule!.body).toMatch(/\bborder-radius:\s*50%;/);
    expect(dotRule!.body).toMatch(/\bbackground:\s*var\(--color-muted-strong\);/);
    expect(dotRule!.body).toMatch(/\bopacity:\s*0\.8;/);
    expect(dotRule!.body).not.toMatch(/\banimation\b/);

    expect(chatCss).toContain("@keyframes thought-shuffle-a");
    expect(chatCss).toContain("@keyframes thought-shuffle-b");
    expect(chatCss).toContain("@keyframes thought-shuffle-c");

    const motionBlocks = [
      ...chatCss.matchAll(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g),
    ].map((match) => match[0]);
    const motionBlock = motionBlocks.join("\n");
    expect(motionBlock).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(1\)\s*\{[^}]*animation:\s*thought-shuffle-a\b/,
    );
    expect(motionBlock).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(2\)\s*\{[^}]*animation:\s*thought-shuffle-b\b/,
    );
    expect(motionBlock).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(3\)\s*\{[^}]*animation:\s*thought-shuffle-c\b/,
    );

    const cssWithoutMotionMedia = chatCss.replace(
      /@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g,
      "",
    );
    expect(cssWithoutMotionMedia).not.toMatch(/\banimation:\s*thought-shuffle-/);
    expect(cssWithoutMotionMedia).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(1\)\s*\{[^}]*transform:\s*translate\(2px,\s*0\);/,
    );
    expect(cssWithoutMotionMedia).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(2\)\s*\{[^}]*transform:\s*translate\(10px,\s*0\);/,
    );
    expect(cssWithoutMotionMedia).toMatch(
      /\.thought-dots-shuffle > span:nth-child\(3\)\s*\{[^}]*transform:\s*translate\(18px,\s*0\);/,
    );

    const forcedBlock = [...chatCss.matchAll(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/g)]
      .map((match) => match[0])
      .join("\n");
    expect(forcedBlock).toMatch(/\.thought-dots-shuffle > span\s*\{[^}]*background:\s*CanvasText;/);

    expect(chatCss).not.toContain(".thought-collapse-title");
    expect(chatCss).not.toContain(".thought-collapse-dot");
    expect(chatCss).not.toContain(".thought-collapse-dash");
    expect(chatCss).not.toContain(".thought-collapse-icon");
  });
});
