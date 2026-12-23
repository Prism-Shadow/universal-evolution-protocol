// This random key lives only for the lifetime of this workbench page. The host
// stores the corresponding project grants. Neither is sent to the Console.
const projectPageKey = (() => {
  let page;
  return () => page ??= Array.from(crypto.getRandomValues(new Uint8Array(32)),
    b => b.toString(16).padStart(2, "0")).join("");
})();

function sharedRoot(host, project = false) {
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  root.replaceChildren(field("uep-style").content.cloneNode(true));
  if (project) root.append(field("project-view").content.cloneNode(true));
  else {
    const app = document.createElement("div");
    app.id = "app";
    root.append(app);
  }
  return root;
}

const projectViews = (() => {
  let selected, current, refreshing;
  const connections = new Set();
  const route = (id, action) => "/projects/" + encodeURIComponent(id) + "/" + action;
  const error = message => {
    field("project-error").hidden = !message;
    field("project-error").textContent = message;
  };

  function projectRow(project, history) {
    const id = esc(project.id);
    const open = `data-action="open-projects" data-project="${id}"`;
    const title = project.online ? project.project : "项目连接已断开";
    const runs = project.experiments ?? [];
    const subtitle = project.online
      ? [project.cwd, project.permissions?.length ? "已授权" : "只读", runs.length + " 条记录"].join(" · ")
      : "请在原目录重新获取接入码。";
    return `<div class="uep-project">
      <div class="between"><div><h3>${esc(title)}</h3><p>${esc(subtitle)}</p></div>
        ${project.online ? `<button class="btn" ${open}>进入项目</button>` : ""}
        ${history ? "" : `<button class="flat" data-action="disconnect-project" data-project="${id}">断开</button>`}
      </div>
      ${history ? runs.map(e => `<div class="between">
        <div><b>${esc(e.path || e.skill_name)}</b><p>${esc([e.benchmark_id, e.exp_id, e.status].join(" · "))}</p></div>
        <button class="btn" ${open} data-experiment="${esc(e.exp_id)}">查看报告</button></div>`).join("") : ""}
    </div>`;
  }

  async function list(history = false) {
    const host = field(history ? "project-history" : "project-list");
    if (!host?.isConnected || (history && (field("page").hidden || field("page").dataset.renderedView !== "history"))) return;
    try {
      const { projects } = await (refreshing ??= api("/projects").finally(() => { refreshing = null; }));
      if (!host.isConnected) return;
      const html = projects.map(p => projectRow(p, history)).join("") ||
        (history ? '<p class="muted">接入项目后，这里将同步显示当前目录的运行记录。</p>' : "");
      if (host.innerHTML !== html) host.innerHTML = html;
    } catch (err) {
      host.textContent = err.message;
    }
  }

  function clear() {
    current?.abort();
    current = selected = null;
    field("project-host").shadowRoot?.replaceChildren();
    field("project-code").value = "";
    error("");
  }

  async function open(id, initialId) {
    const dialog = field("project-dialog");
    if (field("agent-onboard-dialog").open) field("agent-onboard-dialog").close();
    clear();
    field("project-picker").hidden = !!id;
    const host = field("project-host");
    host.hidden = field("project-back").hidden = !id;
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    if (!id) return list();
    selected = id;
    current = new AbortController();
    const { signal } = current;
    const root = sharedRoot(host, true);
    try {
      if (!globalThis.UEPWorkbench) await import("./uep.js");
      if (!signal.aborted) await globalThis.UEPWorkbench({
        root, signal, initialId,
        request: (action, body) => api(route(id, action), { body, signal }),
      });
    } catch (err) {
      if (!signal.aborted) error(err.message);
    }
  }

  async function disconnect(id) {
    try {
      await api(route(id, "disconnect"), { body: {} });
    } catch (err) {
      if (err.status !== 401) return error(err.message);
    }
    connections.delete(id);
    if (id === selected) return open();
    await list();
  }

  function setup() {
    const dialog = field("project-dialog");
    if (!dialog) return;
    dialog.addEventListener("close", () => {
      clear();
      void list(true);
    });
    field("project-back").onclick = () => open();
    const bin = "plugins/node_modules/@penguinharness/rsi-experiment-workbench/dist/uep-rsi.js";
    const command = navigator.platform?.startsWith("Win")
      ? 'node "$(if ($env:PENGUIN_HOME) { $env:PENGUIN_HOME } else { "$HOME/.penguin/data" })/' + bin + '" project open --penguin'
      : 'node "${PENGUIN_HOME:-$HOME/.penguin/data}/' + bin + '" project open --penguin';
    field("project-command").textContent = command;
    field("copy-project").onclick = () => copyText(command);
    const form = field("project-connect");
    form.onsubmit = async ev => {
      ev.preventDefault();
      const submit = form.querySelector("[type=submit]");
      if (submit.disabled) return;
      const input = field("project-code");
      const code = input.value.trim();
      input.value = "";
      error("");
      submit.disabled = true;
      try {
        const { id } = await api("/projects/connect", { body: { code } });
        connections.add(id);
        if (dialog.open && !selected) await open(id);
        else await list(true);
      } catch (err) {
        if (dialog.open) error(err.message);
      } finally { submit.disabled = false; }
    };
    window.addEventListener("pagehide", e => {
      if (e.persisted) return;
      current?.abort();
      for (const id of connections) {
        void api(route(id, "disconnect"), { body: {}, keepalive: true }).catch(() => {});
      }
    });
  }

  function sync() {
    if (!connections.size || selected || document.hidden) return;
    if (field("project-dialog")?.open) void list();
    else if (!field("page").hidden && field("page").dataset.renderedView === "history") void list(true);
  }
  return { setup, open, disconnect, list, sync };
})();
