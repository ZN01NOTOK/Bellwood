export interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export const AST_EXPRESSION_WRAPPERS: ReadonlySet<string> = new Set([
  "ParenthesizedExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

export function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

export function unwrapExpression(node: unknown): AstNode | undefined {
  let current = isAstNode(node) ? node : undefined;
  while (current && AST_EXPRESSION_WRAPPERS.has(current.type)) {
    current = isAstNode(current.expression) ? current.expression : undefined;
  }
  return current;
}

export function templateElementText(node: unknown): string | null {
  if (!isAstNode(node) || node.type !== "TemplateElement") return null;
  const value = node.value as { raw?: unknown; cooked?: unknown } | undefined;
  if (typeof value?.cooked === "string") return value.cooked;
  return typeof value?.raw === "string" ? value.raw : null;
}

export function staticStringValue(node: unknown): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr.type === "TemplateLiteral") {
    const quasis = (expr.quasis as unknown[] | undefined) ?? [];
    const expressions = (expr.expressions as unknown[] | undefined) ?? [];
    let out = "";
    for (let i = 0; i < quasis.length; i++) {
      const chunk = templateElementText(quasis[i]);
      if (chunk === null) return null;
      out += chunk;
      if (i < expressions.length) {
        const part = staticStringValue(expressions[i]);
        if (part === null) return null;
        out += part;
      }
    }
    return out;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = staticStringValue(expr.left);
    const right = staticStringValue(expr.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

export function memberPropertyName(node: unknown): string | null {
  const expr = unwrapExpression(node);
  if (expr?.type !== "MemberExpression") return null;
  if (!expr.computed) {
    return isAstNode(expr.property) && expr.property.type === "Identifier" && typeof expr.property.name === "string"
      ? expr.property.name
      : null;
  }
  return staticStringValue(expr.property);
}

export function objectPropertyKeyName(node: unknown): string | null {
  if (!isAstNode(node) || (node.type !== "Property" && node.type !== "ObjectProperty")) return null;
  if (node.computed) return staticStringValue(node.key);
  if (!isAstNode(node.key)) return null;
  if (node.key.type === "Identifier" && typeof node.key.name === "string") return node.key.name;
  if (node.key.type === "Literal" && typeof node.key.value === "string") return node.key.value;
  return null;
}
