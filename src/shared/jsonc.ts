/**
 * Parses JSON with comments and trailing commas, as in `tsconfig.json` and
 * `wrangler.jsonc`. Returns undefined when the text still isn't valid JSON.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  // A comma waits until what follows it shows whether it's a trailing one.
  let comma = "";
  // The last character kept that isn't a space.
  let last = "";
  // Past a byte order mark, which some editors write.
  for (let i = text.startsWith("\uFEFF") ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += comma + char;
      last = char;
      comma = "";
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return undefined;
      i = end + 1;
      out += " ";
    } else if (/\s/.test(char!)) {
      out += char;
    } else {
      if (char !== "}" && char !== "]") out += comma;
      // One with no value before it stays, for JSON.parse to refuse.
      comma = char === "," && last !== "[" && last !== "{" ? char : "";
      if (!comma) out += last = char!;
    }
  }
  try {
    return JSON.parse(out + comma);
  } catch {
    return undefined;
  }
}
