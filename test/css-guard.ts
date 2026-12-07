export interface CssDeclaration {
  readonly prop: string;
  readonly value: string;
  readonly offset: number;
}

export interface CssBlockSegment {
  readonly header: string;
  readonly body: string;
  readonly bodyStartOffset: number;
  readonly declarations: readonly CssDeclaration[];
  readonly blocks: readonly CssBlockSegment[];
}

export function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

export function lineNumberAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

export function splitCssBlocksAndDeclarations(
  css: string,
  start = 0,
  end = css.length,
): { blocks: CssBlockSegment[]; declarations: CssDeclaration[] } {
  const blocks: CssBlockSegment[] = [];
  const declarations: CssDeclaration[] = [];
  let tokenStart = start;
  let quote: string | null = null;
  let parenDepth = 0;

  for (let i = start; i < end; i++) {
    const ch = css[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < end) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === ";") {
      const stmt = css.slice(tokenStart, i);
      const colon = stmt.indexOf(":");
      if (colon !== -1 && !stmt.trimStart().startsWith("@")) {
        const leadingWs = stmt.length - stmt.trimStart().length;
        declarations.push({
          prop: stmt.slice(0, colon).trim().toLowerCase(),
          value: stmt.slice(colon + 1).trim(),
          offset: tokenStart + leadingWs,
        });
      }
      tokenStart = i + 1;
    } else if (ch === "{") {
      const header = css.slice(tokenStart, i).trim();
      const bodyStart = i + 1;
      let depth = 1;
      let j = bodyStart;
      let innerQuote: string | null = null;
      while (j < end && depth > 0) {
        const inner = css[j]!;
        if (innerQuote !== null) {
          if (inner === "\\" && j + 1 < end) {
            j += 2;
            continue;
          }
          if (inner === innerQuote) innerQuote = null;
        } else if (inner === '"' || inner === "'") {
          innerQuote = inner;
        } else if (inner === "{") {
          depth += 1;
        } else if (inner === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }
      const body = css.slice(bodyStart, j);
      const innerParsed = splitCssBlocksAndDeclarations(css, bodyStart, j);
      blocks.push({
        header,
        body,
        bodyStartOffset: bodyStart,
        declarations: innerParsed.declarations,
        blocks: innerParsed.blocks,
      });
      i = j;
      tokenStart = j + 1;
    }
  }

  const trailing = css.slice(tokenStart, end);
  const trailingColon = trailing.indexOf(":");
  if (trailingColon !== -1 && !trailing.trimStart().startsWith("@")) {
    const leadingWs = trailing.length - trailing.trimStart().length;
    declarations.push({
      prop: trailing.slice(0, trailingColon).trim().toLowerCase(),
      value: trailing.slice(trailingColon + 1).trim(),
      offset: tokenStart + leadingWs,
    });
  }

  return { blocks, declarations };
}
