/**
 * The tools a customer's product can stand in for, and which of them a prospect just named.
 *
 * Matched on whole words rather than asked of a model: which product to name is a fact the customer
 * wrote down, and only the matching entries reach the prompt.
 */

export interface ReplacedTool {
  /** Every way a person writes the tool's name. */
  names: string[];
  /** The customer's own product that does the same job. */
  product: string;
  /** What the message may claim about it. Nothing outside this text is allowed. */
  facts: string;
  /** What it costs and what comes with it. Empty leaves the price out of the message. */
  price: string;
}

/** An unreadable column means no list, and an incomplete entry is dropped rather than guessed at. */
export function parseReplacedTools(raw: unknown): ReplacedTool[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { names, product, facts, price } = entry as Record<string, unknown>;
    if (!Array.isArray(names) || typeof product !== "string" || typeof facts !== "string") return [];
    const known = names.filter((n): n is string => typeof n === "string").map((n) => n.trim()).filter(Boolean);
    if (!known.length || !product.trim() || !facts.trim()) return [];
    return [{
      names: known,
      product: product.trim(),
      facts: facts.trim(),
      price: typeof price === "string" ? price.trim() : "",
    }];
  });
}

/** Where a name sits in a text as a word of its own, or -1. "ACF" is in "ACF, extended", not in "ACFX". */
function wordIndex(text: string, name: string): number {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s-]*");
  return text.search(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu"));
}

export function mentions(text: string, name: string): boolean {
  return wordIndex(text, name) >= 0;
}

interface Line {
  from: "us" | "them";
  body: string;
}

/** The entries whose tool the prospect named, in the order they named them. */
export function toolsTheyNamed(list: ReplacedTool[], thread: Line[]): ReplacedTool[] {
  const theirs = thread.filter((t) => t.from === "them").map((t) => t.body).join("\n");
  return list
    .map((tool) => ({
      tool,
      at: Math.min(...tool.names.map((n) => wordIndex(theirs, n)).map((i) => (i < 0 ? Infinity : i))),
    }))
    .filter((hit) => hit.at < Infinity)
    .sort((a, b) => a.at - b.at)
    .map((hit) => hit.tool);
}

/** True once one of our messages named the product, so it is presented once and never twice. */
export function alreadyNamed(tool: ReplacedTool, thread: Line[]): boolean {
  return thread.some((t) => t.from === "us" && mentions(t.body, tool.product));
}

/** The product we already offered in answer to a tool they named, if there is one. */
export function productOffered(list: ReplacedTool[], thread: Line[]): ReplacedTool | undefined {
  return toolsTheyNamed(list, thread).find((tool) => alreadyNamed(tool, thread));
}
