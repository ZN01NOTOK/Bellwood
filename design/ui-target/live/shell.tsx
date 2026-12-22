import { useEffect, useRef, type ReactNode } from "react";

/** One case of a part under its name. data-case is what compare.ts crops. */
export function Case({ name, id, width, children }: { name: string; id?: string; width?: number; children: ReactNode }) {
  return (
    <div className="live-case" style={width === undefined ? undefined : { width: `${width / 16}rem` }}>
      <h3>{name}</h3>
      <div data-case={id}>{children}</div>
    </div>
  );
}

export function Part({ id, name, about, children }: { id: string; name: string; about: string; children: ReactNode }) {
  return (
    <section id={id} className="live-part">
      <h2>{name}</h2>
      <p>{about}</p>
      <div className="live-cases">{children}</div>
    </section>
  );
}

/** Holds a part in a state that otherwise needs the pointer. forceStates makes the rules answer to it. */
export function Force({ as, on, children }: { as: "hover" | "active" | "focus-visible"; on: string; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    for (const element of root.current?.querySelectorAll(on) ?? []) element.setAttribute("data-force", as);
  });
  return <div ref={root}>{children}</div>;
}

const STATES = /:(hover|active|focus-visible)/g;

export function forceStates(): void {
  const visit = (list: CSSRuleList, owner: CSSStyleSheet | CSSGroupingRule) => {
    for (let i = 0; i < list.length; i += 1) {
      const rule = list[i]!;
      if (rule instanceof CSSStyleRule && rule.selectorText.includes(".t-") && STATES.test(rule.selectorText)) {
        const text = rule.cssText.replace(rule.selectorText, rule.selectorText.replace(STATES, ':is(:$1, [data-force="$1"])'));
        owner.deleteRule(i);
        owner.insertRule(text, i);
      } else if (rule instanceof CSSGroupingRule && !(rule instanceof CSSStyleRule)) visit(rule.cssRules, rule);
      STATES.lastIndex = 0;
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules, sheet);
}
