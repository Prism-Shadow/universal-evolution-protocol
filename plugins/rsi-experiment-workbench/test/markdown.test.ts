import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const scripts = ["markdown.js", "conversation.js", "app.js"].map((file) =>
  readFileSync(new URL("../workbenches/rsi-experiment/ui/" + file, import.meta.url), "utf8"),
);
const { renderMarkdown, chatMessage } = runInNewContext(
  [...scripts, "({ renderMarkdown, chatMessage })"].join("\n"),
);

describe("Workbench chat Markdown", () => {
  it("formats a completed answer without changing user input or archived evidence", () => {
    const text = "## 评测\n**训练集** +16\n测试集 *通过*\n\n- `case_id`\n- ~~旧版~~\n3. 复查\n> 未写回\n---";
    const html = renderMarkdown(text);
    expect(html).toContain("<h2>评测</h2><p><strong>训练集</strong> +16<br>测试集 <em>通过</em></p>");
    expect(html).toContain("<ul><li><code>case_id</code></li><li><del>旧版</del></li></ul>");
    expect(html).toContain('<ol start="3"><li>复查</li></ol><blockquote>未写回</blockquote><hr>');
    expect(chatMessage("assistant", text, undefined, html)).toContain(html);
    for (const role of ["assistant", "user"]) {
      expect(chatMessage(role, text)).toContain('class="messageBody">## 评测\n**训练集**');
    }
  });

  it("renders score tables without consuming the next paragraph", () => {
    const html = renderMarkdown("| 指标 | 得分 |\r\n| :--- | ---: |\r\n| 诊断 | **95** |\r\n结论");
    expect(html).toContain("<th>指标</th><th>得分</th>");
    expect(html).toContain("<td>诊断</td><td><strong>95</strong></td>");
    expect(html).toContain("</table></div><p>结论</p>");
    expect(renderMarkdown("a | b\n--- | --- | ---")).not.toContain("<table>");
  });

  it("preserves whitespace and literal markup inside closed or unfinished fences", () => {
    const code = "  **text**\n```js\n</code><img>";
    for (const suffix of ["", "\n```"]) {
      const html = renderMarkdown("```<svg>\n" + code + suffix);
      expect(html).toContain("<span>&lt;svg&gt;</span>");
      expect(html).toContain("data-copy-code");
      expect(html).toContain("<pre><code>  **text**\n```js\n&lt;/code&gt;&lt;img&gt;</code></pre>");
    }
  });

  it("never loads images, accepts raw markup or turns script URLs into links", () => {
    const html = renderMarkdown([
      '<img src=x onerror="alert(1)"> **<svg>** `<script>` ![pixel](https://tracker.test/x)',
      '[x](javascript:alert) [x](data:text/html,bad) [x](//example.org) [x](https://x/"onclick="x)',
      '[<查看>](https://example.org/?a=1&b=2)',
    ].join("\n"));
    expect(html).not.toMatch(/<(img|svg|script)\b/);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('<a href="https://example.org/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">&lt;查看&gt;</a>');
  });

  it("bounds DOM expansion and falls back to the full escaped text", () => {
    for (const source of ["x".repeat(65537), "x\n".repeat(1024), "**a**".repeat(2500)]) {
      const text = source + "<end>";
      expect(renderMarkdown(text)).toBeNull();
      expect(chatMessage("assistant", text, undefined, renderMarkdown(text))).toContain(source + "&lt;end&gt;");
    }
    expect(renderMarkdown("[".repeat(64000))).toHaveLength(64007);
  });
});
