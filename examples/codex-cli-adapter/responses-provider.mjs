// Connection settings used independently by the Docker Adapter and the coach.
// The caller chooses the credential file. Only a provider using file
// authentication needs to read it.
export class ProviderConfigError extends Error {}
const fail = message => { throw new ProviderConfigError(message); };

export function modelEndpoint(base, operation) {
  if (!URL.canParse(base)) fail("模型端点需要完整的 HTTP(S) 地址。");
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    fail("模型端点需要有效的 HTTP(S) 地址，认证信息应通过请求头提供。");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/" + operation;
  return url;
}

// Only this routing data participates in model configuration fingerprints.
// Header names are normalized by Headers and parameter order is immaterial.
export function modelRoute({ endpoint, headers }) {
  const credential = /auth|api[-_]?key|(?:^|[-_])(?:key|sig|session|pwd)(?:$|[-_])|credential|secret|token|cookie|signature|password|bearer/i;
  const routing = pairs => [...pairs].filter(([key]) => !credential.test(key))
    .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk, "en") || av.localeCompare(bv, "en"));
  return [endpoint.origin, endpoint.pathname, routing(endpoint.searchParams), routing(headers)];
}

export function responsesProvider(config, readAuth, env = process.env, { strict = false } = {}) {
  const name = config.model_provider ?? "openai";
  const provider = Object.hasOwn(config.model_providers ?? {}, name) ? config.model_providers[name] : undefined;
  if (!provider && name !== "openai") fail("config.toml 中缺少所选模型提供方。");
  if (provider?.wire_api !== undefined && provider.wire_api !== "responses") fail("项目提供方必须支持 Responses API。");
  let base = provider?.base_url;
  if (strict && provider && !base) fail("为自定义提供方设置 base_url。");
  const headers = new Headers(provider?.http_headers);
  const variable = key => {
    if (typeof key !== "string" || !/^[a-z_][a-z0-9_]*$/i.test(key) || !Object.hasOwn(env, key) || !env[key]) {
      fail("所选模型提供方声明的环境变量缺失或无效。");
    }
    return env[key];
  };
  for (const [key, envKey] of Object.entries(provider?.env_http_headers ?? {})) {
    if (strict || env[envKey]) headers.set(key, variable(envKey));
  }
  if (provider?.env_key !== undefined) headers.set("authorization", "Bearer " + variable(provider.env_key));
  else if (provider?.experimental_bearer_token) headers.set("authorization", "Bearer " + provider.experimental_bearer_token);
  else if (!provider || provider.requires_openai_auth) {
    // Codex honors OPENAI_API_KEY without touching auth.json; keep the
    // env-only path working so a credential file is not mandatory.
    const envKey = typeof env.OPENAI_API_KEY === "string" ? env.OPENAI_API_KEY.trim() : "";
    if (envKey) {
      headers.set("authorization", "Bearer " + envKey);
    } else {
      const auth = readAuth();
      if (typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim()) {
        headers.set("authorization", "Bearer " + auth.OPENAI_API_KEY);
      } else {
        const token = auth?.tokens?.access_token;
        if (typeof token !== "string" || !token.trim()) fail("需要项目 auth.json 中的 API Key 或有效 Codex 文件登录。");
        // An opaque token can only be verified by its issuer. For JWT access
        // tokens preflight their declared expiry without treating it as authentication.
        const parts = token.split(".");
        if (strict && parts.length === 3) {
          let claims;
          try { claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); }
          catch { fail("项目登录令牌格式无效，请更新项目文件登录。"); }
          if (typeof claims?.exp === "number" && claims.exp * 1000 <= Date.now()) fail("项目登录已过期，请更新项目文件登录。");
        }
        base ??= "https://chatgpt.com/backend-api/codex";
        headers.set("authorization", "Bearer " + token);
        if (auth.tokens.account_id) headers.set("chatgpt-account-id", auth.tokens.account_id);
      }
    }
  }
  const endpoint = modelEndpoint(base ?? "https://api.openai.com/v1", "responses");
  for (const [key, value] of Object.entries(provider?.query_params ?? {})) endpoint.searchParams.set(key, value);
  headers.set("content-type", "application/json");
  headers.set("accept", "text/event-stream");
  return { endpoint, headers };
}
