import type { Edition } from "./edition";

const OPEN = /^<!--\s*edition:\s*(\S+)\s*-->$/;
const CLOSE = /^<!--\s*\/edition\s*-->$/;
const ANY_MARKER = /<!--\s*\/?\s*edition\b/;

/**
 * A documentation page shared by both editions, with the text that holds for
 * one edition only kept between markers:
 *
 *   <!-- edition: cloud -->
 *   Only on linkedgrow.ai.
 *   <!-- /edition -->
 *   <!-- edition: self-hosted -->
 *   Only on an instance you run yourself.
 *   <!-- /edition -->
 *
 * Returns the markdown for `edition`: its own blocks stay as written, the other
 * edition's blocks go, and every marker line goes with them. Each marker stands
 * on a line of its own and blocks never nest. The same pages feed the /docs
 * render and the support chatbot's embeddings, so a marker that does not parse
 * throws, naming `source` and the line, rather than publishing both versions.
 */
export function stripEditionBlocks(markdown: string, edition: Edition, source = "markdown"): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let inside: Edition | null = null;

  for (let i = 0; i < lines.length; i++) {
    const where = `${source}:${i + 1}`;
    const text = lines[i].trim();

    const open = OPEN.exec(text);
    if (open) {
      if (inside) throw new Error(`${where}: an edition block opens inside another one`);
      if (open[1] !== "cloud" && open[1] !== "self-hosted") {
        throw new Error(`${where}: unknown edition "${open[1]}", expected cloud or self-hosted`);
      }
      inside = open[1];
      continue;
    }

    if (CLOSE.test(text)) {
      if (!inside) throw new Error(`${where}: an edition block closes without being opened`);
      inside = null;
      continue;
    }

    if (ANY_MARKER.test(text)) throw new Error(`${where}: malformed edition marker`);

    if (inside === null || inside === edition) kept.push(lines[i]);
  }

  if (inside) throw new Error(`${source}: an edition block is never closed`);
  return kept.join("\n");
}
