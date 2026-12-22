// Small, flat Markdown subset for completed assistant replies. Only this module
// emits markup; model text (including code and link targets) always goes through esc.
function renderMarkdown(source) {
  // Fall back to the original text before building an oversized DOM.
  if (source.length > 65536) return null;
  const lines = source.split(/\r\n?|\n/, 1025);
  if (lines.length > 1024) return null;
  let budget = 2048;
  const blocks = [];

  function inline(text) {
    // Tokens cannot consume their own opening delimiter. Don't reparse generated HTML.
    const tokens = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^\s*][^*]*)\*|~~([^~]+)~~|(?<!!)\[([^[\]]+)\]\((https?:\/\/[^\s()<>"'\\]+)\)/gi;
    let html = "";
    let start = 0;
    for (const match of text.matchAll(tokens)) {
      if (--budget < 0) break;
      const [token, literal, bold, italic, deleted, label, url] = match;
      html += esc(text.slice(start, match.index));
      if (literal) html += '<code>' + esc(literal) + '</code>';
      else if (bold) html += '<strong>' + esc(bold) + '</strong>';
      else if (italic) html += '<em>' + esc(italic) + '</em>';
      else if (deleted) html += '<del>' + esc(deleted) + '</del>';
      else html += '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + '</a>';
      start = match.index + token.length;
    }
    return html + esc(text.slice(start));
  }

  function cells(line) {
    return line.trim().replace(/^\||\|$/g, "").split("|", 33).map((cell) => cell.trim());
  }

  function row(values, tag) {
    budget -= values.length + 1;
    return "<tr>" + values.map((v) => "<" + tag + ">" + inline(v) + "</" + tag + ">").join("") + "</tr>";
  }

  let group = "";
  function closeGroup() {
    if (group) blocks.push("</" + group + ">");
    group = "";
  }

  for (let i = 0; i < lines.length; i++) {
    if (--budget < 0) return null;
    const line = lines[i].trim();
    if (!line) {
      closeGroup();
      continue;
    }
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const rule = /^(?:-{3,}|\*{3,}|_{3,})$/.test(line);
    if (fence || heading || rule) {
      closeGroup();
      if (fence) {
        const start = ++i;
        const end = fence[1];
        while (i < lines.length) {
          const candidate = lines[i].trim();
          if (candidate.startsWith(end) && /^(`+|~+)$/.test(candidate)) break;
          i++;
        }
        const lang = fence[2].trim().split(/\s+/, 1)[0];
        blocks.push('<div class="mdCode"><div class="between"><span>' + esc(lang || "代码") +
          '</span><button class="flat" data-copy-code aria-label="复制代码">复制</button></div><pre><code>' +
          esc(lines.slice(start, i).join("\n")) + '</code></pre></div>');
      } else if (heading) {
        const tag = "h" + heading[1].length;
        blocks.push("<" + tag + ">" + inline(heading[2]) + "</" + tag + ">");
      } else blocks.push("<hr>");
      continue;
    }

    if (line.includes("|") && lines[i + 1]?.includes("|")) {
      const dividers = cells(lines[i + 1]);
      if (dividers.length > 1 && dividers.length <= 32 && dividers.every((v) => /^:?-+:?$/.test(v))) {
        const header = cells(line);
        if (header.length === dividers.length) {
          closeGroup();
          blocks.push('<div class="mdTable"><table><thead>', row(header, "th"), "</thead><tbody>");
          i++;
          while (lines[i + 1]?.includes("|")) {
            const values = cells(lines[i + 1]);
            if (values.length !== header.length) break;
            if (budget < 0) return null;
            blocks.push(row(values, "td"));
            i++;
          }
          blocks.push("</tbody></table></div>");
          continue;
        }
      }
    }

    const item = /^(?:[-+*]|(\d{1,9})[.)])\s+(.+)$/.exec(line);
    const kind = item ? (item[1] ? "ol" : "ul") : line.startsWith(">") ? "blockquote" : "p";
    if (group !== kind) {
      closeGroup();
      group = kind;
      const start = kind === "ol" && item[1] !== "1" ? ' start="' + item[1] + '"' : "";
      blocks.push("<" + kind + start + ">");
    } else if (!item) blocks.push("<br>");
    if (item) blocks.push("<li>" + inline(item[2]) + "</li>");
    else blocks.push(inline(kind === "blockquote" ? line.slice(1).trimStart() : line));
  }
  closeGroup();
  return budget < 0 ? null : blocks.join("");
}
