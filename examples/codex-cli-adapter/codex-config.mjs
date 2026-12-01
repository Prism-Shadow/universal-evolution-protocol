import path from "node:path";
import { parse, stringify } from "smol-toml";

const modelKeys = ["model", "model_provider", "model_reasoning_effort", "model_context_window", "model_auto_compact_token_limit"];
const providerKeys = ["name", "base_url", "wire_api", "env_key", "env_key_instructions", "experimental_bearer_token",
  "query_params", "http_headers", "env_http_headers", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms",
  "websocket_connect_timeout_ms", "requires_openai_auth", "supports_websockets"];
const pick = (object, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(object, k)).map(k => [k, object[k]]));

export function cellConfig(source, { work, home, tmp, bin }) {
  const host = parse(source || "");
  if (["profile", "openai_base_url", "chatgpt_base_url"].some(key => Object.hasOwn(host, key))) {
    throw new Error("Use an explicit model_provider and provider base_url in the dedicated configuration.");
  }
  const config = pick(host, modelKeys);
  const providerName = config.model_provider ?? "openai";
  const configured = Object.hasOwn(host.model_providers ?? {}, providerName) ? host.model_providers[providerName] : undefined;
  if (configured && ["auth", "auth_command", "aws"].some(key => Object.hasOwn(configured, key))) {
    throw new Error("Unsupported authentication method in selected Codex provider.");
  }
  const selected = configured ? pick(configured, providerKeys) : undefined;
  if (selected) config.model_providers = { [providerName]: selected };
  const providerEnv = {};
  for (const key of [selected?.env_key, ...Object.values(selected?.env_http_headers ?? {})]) {
    if (typeof key === "string" && /^[A-Z_][A-Z0-9_]*$/i.test(key) && Object.hasOwn(process.env, key)) {
      providerEnv[key] = process.env[key];
    }
  }
  const filesystem = {
    ":minimal": "read", [work]: "write", [tmp]: "write", [bin]: "read", [process.execPath]: "read",
    [path.join(home, "tmp")]: "read", [path.join(home, "skills")]: "read",
    [path.join(home, "auth.json")]: "deny", [path.join(home, "config.toml")]: "deny",
    [path.join(home, "sessions")]: "deny",
  };
  Object.assign(config, {
    cli_auth_credentials_store: "file", approval_policy: "never", web_search: "disabled", default_permissions: "rsi_cell",
    shell_environment_policy: { inherit: "none", set: { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), TMPDIR: tmp } },
    permissions: { rsi_cell: { filesystem, network: { enabled: false } } },
    features: { apps: false, plugins: false, remote_plugin: false, skill_mcp_dependency_install: false },
  });
  const modelIdentity = { model: config.model ?? null, provider: providerName,
    thinking_level: config.model_reasoning_effort ?? null,
    context_window: config.model_context_window ?? null, compact_limit: config.model_auto_compact_token_limit ?? null };
  const fileAuthAllowed = [undefined, "file", "auto"].includes(host.cli_auth_credentials_store);
  return { content: stringify(config), providerEnv, modelIdentity, fileAuthAllowed };
}
