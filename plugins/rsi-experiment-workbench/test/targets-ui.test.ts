import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { extractMarkdownSections } from "../../../packages/rsi-protocol/src/targets.js";

const ui = new URL("../workbenches/rsi-experiment/ui/", import.meta.url);
const { groupTargets, skillOutline, renderSkillTree } = runInNewContext([
  readFileSync(new URL("targets.js", ui), "utf8"),
  readFileSync(new URL("app.js", ui), "utf8"),
  "({ groupTargets, skillOutline, renderSkillTree })",
].join("\n"), { TextEncoder });

describe("Workbench Skill tree", () => {
  it("does not flatten section targets or mix source scopes and non-Skill targets", () => {
    const rows = groupTargets([
      { kind: "skill", target_id: "skill:test#example" },
      { kind: "prompt", target_id: "prompt:system#rules" },
      { kind: "skill", target_id: "skill:test" },
      { kind: "skill", target_id: "skill:test", scope: "other" },
      { kind: "loop", target_id: "loop:retry" },
    ]);
    expect(rows).toHaveLength(4);
    expect(rows[0].index).toBe(2);
    expect(rows[0].sections.get("example")).toBe(0);
    expect(rows[1].index).toBe(1);
    expect(rows[2].sections.size).toBe(0);
    expect(rows[3].index).toBe(4);
  });

  it("follows real heading levels and protocol UTF-8 offsets while preserving explicit and unmatched targets", () => {
    const md = [
      "---", "# metadata", "---", "# Workflow", "## 中文", "### Zulu", "β",
      "<!-- rsi:target:custom -->value<!-- /rsi:target:custom -->",
      "## Alpha", "~~~sh", "# comment", "~~~", "## Alpha", "again", "",
    ].join("\r\n");
    const sections = extractMarkdownSections(md, "SKILL.md");
    const ids = Object.keys(sections).sort();
    const targets = new Map(ids.map((id, i) => [id, i]));
    const tree = skillOutline(md, sections, targets);
    expect(tree.index).toBe(targets.get("body"));
    const [workflow] = tree.children;
    expect(workflow.title).toBe("Workflow");
    expect(workflow.children.map((n: { title: string }) => n.title)).toEqual(["中文", "Alpha", "Alpha"]);
    const zulu = workflow.children[0].children[0];
    expect(zulu.index).toBe(targets.get("zulu"));
    expect(zulu.children[0].index).toBe(targets.get("custom"));
    expect(workflow.children[1].index).toBe(targets.get("alpha"));
    expect(workflow.children[2].index).toBeUndefined();
    expect(tree.children.some((n: { title: string }) => n.title === "#comment")).toBe(true);
  });

  it("shows bundled references as escaped, read-only previews and never renders binary data", () => {
    const files = [
      { rel_path: "SKILL.md", encoding: "utf8", content: "# <main>\n" },
      { rel_path: "references/guide.md", encoding: "utf8", content: "<script>danger()</script>" },
      { rel_path: "images/icon.png", encoding: "base64", content: "secret-binary" },
    ];
    const html = renderSkillTree({ sections: new Map() }, { body: { files } }, () => "select-target");
    expect(html).toContain("references/");
    expect(html).toContain("guide.md");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;main&gt;");
    expect(html).not.toMatch(/<script>|secret-binary|select-target/);
  });
});
