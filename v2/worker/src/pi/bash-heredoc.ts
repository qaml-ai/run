import { redactSecretPatterns } from "../lib/secret-patterns.ts";

function preview(text: string): string {
  const clean = redactSecretPatterns(text);
  return clean.length > 120 ? clean.slice(0, 120) + "…" : clean;
}

/** Best effort only. Never rewrite or reject a command based on this diagnostic. */
export function heredocTimeoutHint(command: string): string {
  if (!command.includes("<<")) return "";
  const pending: { opener: string; delimiter: string; stripTabs: boolean; quoted: boolean }[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === "\n") {
      i++;
      // Bash reads all the bodies in declaration order. Shell syntax inside a body is data.
      for (const { opener, delimiter, stripTabs, quoted } of pending) {
        let suspect = "";
        let closed = false;
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          let line = command.slice(i, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end + 1;
          if (stripTabs) line = line.replace(/^\t+/, "");
          // In an unquoted body Bash joins escaped newlines before comparing delimiters.
          if (!quoted && line.endsWith("\\")) {
            let j = line.length;
            while (line[j - 1] === "\\") j--;
            if ((line.length - j) % 2) return "";
          }
          if (line === delimiter) {
            closed = true;
            break;
          }
          if (line.startsWith(delimiter)) suspect = line;
        }
        if (!closed) {
          if (!suspect) return "";
          return `\nBash may be waiting for more input on stdin. The heredoc opened with ${preview(opener)} is never closed: ` +
            `${JSON.stringify(preview(suspect))} has extra text. The terminator ${JSON.stringify(preview(delimiter))} must be alone on its line.`;
        }
      }
      pending.length = 0;
      continue;
    }
    if (command[i] === "#") {
      i = command.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (command.startsWith("<<<", i)) {
      i += 3;
      continue;
    }
    const start = i;
    const heredoc = command.startsWith("<<", i);
    const stripTabs = heredoc && command[i + 2] === "-";
    if (heredoc) {
      i += stripTabs ? 3 : 2;
      while (command[i] === " " || command[i] === "\t") i++;
      if (command[i] === "#") return "";
    } else if (/[ \t;&|()<>]/.test(command[i])) {
      i++;
      continue;
    }

    // Consume a whole word so quoted operators and embedded '#' don't start new tokens.
    // A delimiter undergoes quote removal, but no variable expansion.
    const wordStart = i;
    let quote = "";
    let delimiter = "";
    while (i < command.length) {
      const c = command[i];
      if (!quote && /[ \t\n;&|()<>]/.test(c)) break;
      i++;
      if (c === quote) {
        quote = "";
      } else if (!quote && (c === "'" || c === '"' || c === "`")) {
        quote = c;
      } else if (c === "\\" && quote !== "'" && i < command.length) {
        const next = command[i++];
        if (heredoc && next !== "\n") {
          if (quote && !/[$`"\\]/.test(next)) delimiter += "\\";
          delimiter += next;
        }
      } else if (heredoc) {
        delimiter += c;
      }
    }
    if (heredoc) {
      if (!delimiter || quote) return "";
      pending.push({ opener: command.slice(start, i), delimiter, stripTabs, quoted: i - wordStart !== delimiter.length });
    }
  }
  return "";
}
