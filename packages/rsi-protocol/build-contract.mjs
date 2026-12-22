// Generate both public wire contracts from the compiled TypeScript type graph and HTTP catalog.
// Use the checker (including the installed AMSP declarations) so inheritance and Record<K,V>
// retain their actual properties. Stop the build on unresolved or unsupported wire types.
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const { operations, protocol_version } = JSON.parse(readFileSync("http-v1.json", "utf8"));
const program = ts.createProgram(["src/types.ts"], {
  strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
});
const source = program.getSourceFile("src/types.ts");
const checker = program.getTypeChecker();
const types = new Map(checker.getExportsOfModule(checker.getSymbolAtLocation(source))
  .map(symbol => [symbol.name, checker.getDeclaredTypeOfSymbol(symbol)]));
const names = new Map();
for (const [name, type] of types) {
  if (type.isUnion() || type.flags & ts.TypeFlags.Object) names.set(type, name);
}

const schemas = {};
function ref(name) {
  if (!types.has(name)) throw new Error("Unknown wire type " + name);
  if (!Object.hasOwn(schemas, name)) {
    schemas[name] = {}; // A recursive reference must not expand indefinitely.
    schemas[name] = schema(types.get(name), false);
  }
  return { $ref: "#/components/schemas/" + name };
}

function schema(type, nested = true) {
  const F = ts.TypeFlags;
  if (nested && names.has(type)) return ref(names.get(type));
  if (type.flags & F.Unknown) return {};
  if (type.flags & F.Null) return { type: "null" };
  if (type.flags & F.Boolean) return { type: "boolean" };
  if (type.flags & F.BooleanLiteral) return { const: type.intrinsicName === "true" };
  if (type.flags & F.String) return { type: "string" };
  if (type.flags & F.TemplateLiteral && type.types.every(t => t.flags & F.String)) {
    const pattern = type.texts.map(text => RegExp.escape(text)).join("[\\s\\S]*");
    return { type: "string", pattern: "^" + pattern + "$" };
  }
  if (type.flags & F.Never) return { not: {} };
  if (type.flags & F.Number) return { type: "number" };
  if (type.isLiteral()) return { const: type.value };
  if (type.isUnion()) {
    const members = type.types.filter(t => !(t.flags & F.Undefined));
    if (members.length === 1) return schema(members[0]);
    if (members.every(t => t.flags & F.BooleanLiteral)) return { type: "boolean" };
    if (members.every(t => t.isStringLiteral())) {
      return { type: "string", enum: members.map(t => t.value) };
    }
    return { anyOf: members.map(t => schema(t)) };
  }
  if (checker.isArrayType(type)) {
    return { type: "array", items: schema(checker.getTypeArguments(type)[0]) };
  }
  if (type.flags & F.Object || type.isIntersection()) {
    const properties = {};
    const required = [];
    for (const field of type.getProperties()) {
      const value = checker.getTypeOfSymbolAtLocation(field, source);
      const description = ts.displayPartsToString(field.getDocumentationComment(checker));
      properties[field.name] = schema(value);
      if (description) properties[field.name].description = description;
      if (!(field.flags & ts.SymbolFlags.Optional)) required.push(field.name);
    }
    const result = { type: "object", properties };
    if (required.length) result.required = required;
    const index = type.getStringIndexType();
    if (index) result.additionalProperties = schema(index);
    return result;
  }
  throw new Error("Unsupported wire type " + checker.typeToString(type));
}

// GET and DELETE use these request fields as parameters. POST sends the request as JSON.
const messages = {
  "project.catalog": ["ProjectQuery", "ProjectCatalog"],
  "project.excerpts": ["ProjectExcerptsRequest", "ProjectExcerptsResponse"],
  "harness.info": [null, "HarnessInfo"],
  "traces.list": ["TracesListRequest", "TracesListResponse"],
  "traces.pull": ["TracesPullRequest", "TracesPullResponse"],
  "skills.pull": ["SkillsPullRequest", "SkillsPullResponse"],
  "skills.push": ["SkillsPushRequest", "SkillsPushResponse"],
  "skills.rollback": ["SkillsRollbackRequest", "SkillsRollbackResponse"],
  "targets.list": ["TargetsListRequest", "TargetsListResponse"],
  "targets.pull": ["TargetsPullRequest", "TargetsPullResponse"],
  "targets.push": ["TargetsPushRequest", "TargetsPushResponse"],
  "targets.rollback": ["TargetsRollbackRequest", "TargetsRollbackResponse"],
  "hooks.status": ["HookStatusRequest", "HookStatusResponse"],
  "hooks.install": ["HookInstallRequest", "HookInstallResponse"],
  "hooks.uninstall": ["HookUninstallRequest", "HookUninstallResponse"],
  "eval.run": ["EvalRunRequest", "EvalRunResult"],
  "eval.jobs.get": [null, "EvalJob"],
};

const content = name => ({ "application/json": { schema: ref(name) } });
const paths = {};
for (const [operationId, op] of Object.entries(operations)) {
  if (op.service !== "rsi-adapter") continue;
  const [request, response] = messages[operationId];
  const operation = {
    operationId,
    description: "Requires any one of " + op.any_scope.join(", ") + ".",
    "x-any-scope": op.any_scope,
    responses: {
      200: { description: "Success", content: content(response) },
      default: { description: "RSI error", content: content("RsiErrorEnvelope") },
    },
  };
  if (operationId === "skills.pull" || operationId === "skills.push") {
    operation.description += " Supply agent_id unless the adapter is bound to an agent.";
  }
  if (operationId === "eval.run") {
    operation.responses[200].description = "Synchronous result or completed replay of the same run_id, without Location.";
    operation.responses[202] = {
      description: "Queued or running evaluation. Resolve Location against the POST URL and poll for the result.",
      headers: { Location: { required: true, schema: { type: "string", format: "uri-reference" } } },
      content: content("EvalJobAccepted"),
    };
  }
  if (op.method === "POST") {
    operation.description += " Query parameters are not accepted.";
    operation.requestBody = { required: true, content: content(request) };
  } else {
    const params = [];
    if (request) ref(request);
    const fields = schemas[request]?.properties ?? {};
    for (const [, name] of op.path.matchAll(/\{(\w+)\}/g)) {
      params.push({ name, in: "path", required: true, schema: { type: "string", minLength: 1 } });
    }
    for (const [name, value] of Object.entries(fields)) {
      if (params.some(p => p.name === name)) continue;
      if (["limit", "page", "page_size"].includes(name)) {
        Object.assign(value, { type: "integer", minimum: 1,
          maximum: name === "page" ? (operationId.startsWith("project.") ? 100000 : Number.MAX_SAFE_INTEGER) : 200 });
      }
      if (["hook_id", "agent_id", "scope", "cwd", "session_id"].includes(name)) value.minLength = 1;
      const param = { name, in: "query", schema: value };
      if (schemas[request]?.required?.includes(name)) param.required = true;
      if (name === "names") Object.assign(param, {
        style: "form", explode: true, allowEmptyValue: true,
        description: "Repeat names for multiple skills. Omit for all, send names= for none.",
      });
      params.push(param);
    }
    operation.parameters = params;
  }
  (paths[op.path] ??= {})[op.method.toLowerCase()] = operation;
}

const openapi = {
  openapi: "3.1.0", info: { title: "UEP L2 Adapter", version: protocol_version },
  security: [{ control: [] }],
  paths,
  components: { schemas, securitySchemes: { control: { type: "http", scheme: "bearer" } } },
};
const definitions = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "UEP L2 Adapter messages",
  $defs: schemas,
};
writeFileSync("dist/l2.openapi.json", JSON.stringify(openapi, null, 2) + "\n");
writeFileSync("dist/l2.schema.json", JSON.stringify(definitions, (key, value) =>
  key === "$ref" ? value.replace("#/components/schemas/", "#/$defs/") : value, 2) + "\n");
