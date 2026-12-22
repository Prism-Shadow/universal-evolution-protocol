// Keep the server descriptors (and their indices) intact for experiment selection.
function groupTargets(targets) {
  const rows = [];
  const skills = new Map();
  targets.forEach((target, index) => {
    const id = target.target_id;
    if (target.kind !== "skill" || !id.startsWith("skill:")) {
      rows.push({ target, index });
      return;
    }
    const root = id.split("#")[0];
    const key = JSON.stringify([target.scope, root]);
    if (!skills.has(key)) {
      const group = { root, sections: new Map(), scope: target.scope };
      skills.set(key, group);
      rows.push(group);
    }
    const group = skills.get(key);
    if (root === id) Object.assign(group, { target, index });
    else group.sections.set(id.slice(root.length + 1), index);
  });
  return rows;
}

// Match the protocol's LF-normalized UTF-8 body offsets. Titles need not be
// ASCII, unique, or even selectable. Never synthesize a target from a heading.
function skillOutline(markdown, sections, targets) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const byOffset = new Map();
  for (const [id, index] of targets) {
    const slice = sections?.[id];
    if (!slice || (slice.rel_path && slice.rel_path !== "SKILL.md")) continue;
    byOffset.set(slice.start_byte, { id, index });
  }
  const root = { children: [], level: 0 };
  const stack = [root];
  const used = new Set();
  const encoder = new TextEncoder();
  let fence;
  let offset = 0;
  const frontmatterEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  for (const [i, line] of lines.entries()) {
    const start = offset;
    offset += encoder.encode(line).length + 1;
    if (i <= frontmatterEnd) continue;
    if (fence) {
      if (fence.test(line)) fence = null;
      continue;
    }
    const opening = line.match(/^ {0,3}(```+|~~~+)/);
    if (opening) {
      fence = new RegExp("^[ ]{0,3}" + opening[1][0] + "{" + opening[1].length + ",}\\s*$");
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+)/);
    if (heading) {
      const level = heading[1].length;
      while (stack.at(-1).level >= level) stack.pop();
      const target = byOffset.get(offset);
      if (target) used.add(target.id);
      const node = { level, title: heading[2].replace(/\s+#+\s*$/, "").trim(), index: target?.index, children: [] };
      stack.at(-1).children.push(node);
      stack.push(node);
    }
    for (const marker of line.matchAll(/<!--\s*rsi:target:([A-Za-z0-9._:-]+)\s*-->/g)) {
      const id = marker[1];
      if (!targets.has(id) || used.has(id) || sections?.[id]?.start_byte !==
        start + encoder.encode(line.slice(0, marker.index + marker[0].length)).length) continue;
      stack.at(-1).children.push({ title: id, index: targets.get(id), children: [] });
      used.add(id);
    }
  }
  if (!used.has("body")) {
    root.index = targets.get("body");
    used.add("body");
  }
  for (const [id, index] of targets) {
    if (!used.has(id)) root.children.push({ title: "#" + id, index, children: [] });
  }
  return root;
}

function skillFiles(files) {
  const root = new Map();
  for (const file of files) {
    if (!file?.rel_path || file.rel_path === "SKILL.md") continue;
    const parts = file.rel_path.split("/");
    const name = parts.pop();
    let folder = root;
    for (const part of parts) {
      if (!folder.has(part)) folder.set(part, new Map());
      folder = folder.get(part);
    }
    folder.set(name, file);
  }
  return root;
}

function renderSkillTree(group, asset, actions) {
  const files = Array.isArray(asset?.body?.files) ? asset.body.files : [];
  const markdown = files.find((f) => f.rel_path === "SKILL.md" && f.encoding === "utf8")?.content;
  const tree = skillOutline(markdown ?? "", asset?.sections, group.sections);
  const branch = (title, content, index, open = false) => {
    const label = `<span class="treeName">${esc(title)}</span>`;
    return `<div class="treeItem">${content
      ? `<details${open ? " open" : ""}><summary>${label}</summary><div class="treeChildren">${content}</div></details>`
      : `<div class="treeLeaf">${label}</div>`}
      ${index != null ? `<div class="actions">${actions(index)}</div>` : ""}</div>`;
  };
  const heading = (node) => branch(node.title, node.children.map(heading).join(""), node.index, true);
  const folder = (entries) => [...entries].map(([name, entry]) => {
    if (entry instanceof Map) return branch(name + "/", folder(entry));
    const preview = entry.encoding === "utf8" && typeof entry.content === "string"
      ? `<pre>${esc(entry.content)}</pre>` : "";
    return branch(name + (preview ? "" : " · 二进制文件"), preview);
  }).join("");
  const extra = folder(skillFiles(files));
  return branch("SKILL.md", tree.children.map(heading).join(""), tree.index, true) +
    (extra ? `<div class="treeCaption">随附文件 · 只读</div>${extra}` : "");
}
