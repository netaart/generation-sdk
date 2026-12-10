import type {
  GenerationAdapterInput,
  GenerationContentBlock,
  GenerationRuleCondition,
  ResolvedGenerationRequest,
} from "../types.js";
import { compactObject, filterSdkOnlyObjectProperties, getBlockMeta, providerMeta } from "../utils.js";
import {
  evaluateRuleCondition,
  mergeTextBlocks,
  type RuleEvaluationContext,
  resolveContentBlockMeta,
} from "../validation.js";

export type ResolvedProtocolMedia = {
  index: number;
  kind: "image" | "video" | "audio" | "3d";
  sourceType: "url" | "base64";
  url: string;
  data?: string;
  mediaType?: string;
  role?: string;
  meta?: Record<string, unknown>;
  ext?: string;
};

export type ProtocolScope = {
  ruleContext: RuleEvaluationContext;
  model: string;
  upstreamModel: string;
  prompt: string;
  firstText?: string;
  texts: Record<string, string>;
  rawTexts: Record<string, string>;
  parameters: Record<string, unknown>;
  allParameters: Record<string, unknown>;
  requestParameters: Record<string, unknown>;
  meta: Record<string, unknown>;
  rawMeta: Record<string, unknown>;
  media: ResolvedProtocolMedia[];
  content: GenerationContentBlock[];
  taskId?: string;
  submitPayload?: Record<string, unknown>;
  response?: unknown;
  headers?: Record<string, string>;
  item?: unknown;
};

const DEFAULT_SDK_ONLY_PARAMS = new Set(["operation", "poll_interval", "max_wait"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readPath(target: unknown, path: string): unknown {
  if (!path) return target;
  const segments = path.split(".");
  let current: unknown = target;
  for (const segment of segments) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
    } else if (isRecord(current)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function extractUrlExtension(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const last = parsed.pathname.split("/").at(-1) ?? "";
    const parts = last.split(".");
    return parts.length > 1 ? parts.at(-1)?.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function collectWireParameters(input: ResolvedGenerationRequest): Record<string, unknown> {
  const specs = input.declaration.parameters ?? {};
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.parameters)) {
    if (value === undefined) continue;
    const spec = specs[key];
    const isSdkOnly = spec?.sdkOnly ?? DEFAULT_SDK_ONLY_PARAMS.has(key);
    if (!isSdkOnly) output[key] = filterSdkOnlyObjectProperties(value, spec);
  }
  return output;
}

function collectTextsByRole(content: GenerationContentBlock[]): {
  firstText?: string;
  texts: Record<string, string>;
  rawTexts: Record<string, string>;
} {
  const texts: Record<string, string> = {};
  const rawTexts: Record<string, string> = {};
  let firstText: string | undefined;
  for (const block of content) {
    if (block.type !== "text") continue;
    if (firstText === undefined) firstText = block.text;
    const role = block.meta?.role;
    if (typeof role === "string" && role && rawTexts[role] === undefined) {
      rawTexts[role] = block.text;
      texts[role] = block.text.trim();
    }
  }
  return { ...(firstText !== undefined ? { firstText } : {}), texts, rawTexts };
}

export async function buildProtocolScope(
  input: GenerationAdapterInput,
  adapterOverride?: Record<string, unknown>,
): Promise<ProtocolScope> {
  const prompt = mergeTextBlocks(input.declaration, input.request.content);
  const { firstText, texts, rawTexts } = collectTextsByRole(input.request.content);
  const mediaBlocks = input.request.content.filter(
    (block): block is Exclude<GenerationContentBlock, { type: "text" }> => block.type !== "text",
  );

  const media = await Promise.all(
    mediaBlocks.map(async (block, index): Promise<ResolvedProtocolMedia> => {
      const resolvedUrl = (await input.context.resolveSource(block.source)).trim();
      const rawMeta = getBlockMeta(block);
      const role = typeof rawMeta?.role === "string" && rawMeta.role.trim() ? rawMeta.role.trim() : undefined;
      const resolvedMeta = resolveContentBlockMeta(input.declaration, block, index);
      const ext = block.source.type === "url" ? extractUrlExtension(resolvedUrl) : undefined;
      return {
        index,
        kind: block.type,
        sourceType: block.source.type,
        url: resolvedUrl,
        ...(block.source.type === "base64" ? { data: block.source.data, mediaType: block.source.mediaType } : {}),
        ...(role ? { role } : {}),
        ...(resolvedMeta !== undefined ? { meta: resolvedMeta } : {}),
        ...(ext ? { ext } : {}),
      };
    }),
  );

  const configuredModel =
    adapterOverride?.upstreamModel ??
    adapterOverride?.routingModel ??
    input.declaration.adapter.upstreamModel ??
    input.declaration.adapter.routingModel;
  const upstreamModel =
    typeof configuredModel === "string" && configuredModel.trim() ? configuredModel.trim() : input.declaration.model;

  const parameters = collectWireParameters(input);
  const ruleContext: RuleEvaluationContext = {
    declaration: input.declaration,
    request: input.request,
    parameters: input.parameters,
    meta: input.meta,
    callerMetaKeys: new Set(),
    prompt,
  };

  return {
    ruleContext,
    model: input.declaration.model,
    upstreamModel,
    prompt,
    ...(firstText !== undefined ? { firstText } : {}),
    texts,
    rawTexts,
    parameters,
    allParameters: input.parameters,
    requestParameters: input.request.parameters ?? {},
    meta: providerMeta(input.meta),
    rawMeta: input.meta,
    media,
    content: input.request.content,
  };
}

function readMediaSelector(media: ResolvedProtocolMedia[], segments: string[]): unknown {
  if (segments.length === 0) return media;
  let filtered = media;
  let rest = segments;

  const head = rest[0];
  if (head === "image" || head === "video" || head === "audio" || head === "3d") {
    filtered = filtered.filter((m) => m.kind === head);
    rest = rest.slice(1);
  } else if (head === "role" && rest[1]) {
    const targetRole = rest[1];
    filtered = filtered.filter((m) => m.role === targetRole);
    rest = rest.slice(2);
  }

  if (rest.length === 0) return filtered;
  const indexOrProp = rest[0];
  if (indexOrProp === "first" || indexOrProp === "last" || (indexOrProp !== undefined && /^\d+$/.test(indexOrProp))) {
    const item =
      indexOrProp === "first" ? filtered[0] : indexOrProp === "last" ? filtered.at(-1) : filtered[Number(indexOrProp)];
    if (!item) return undefined;
    return rest.length === 1 ? item : readPath(item, rest.slice(1).join("."));
  }
  const propPath = rest.join(".");
  const mapped = filtered.map((item) => readPath(item, propPath)).filter((v) => v !== undefined);
  return mapped.length > 0 ? mapped : undefined;
}

export function resolveReference(expr: string, scope: ProtocolScope): unknown {
  if (expr === "$model") return scope.model;
  if (expr === "$upstreamModel") return scope.upstreamModel;
  if (expr === "$prompt") return scope.prompt || undefined;
  if (expr === "$firstText" || expr === "$promptRaw") return scope.firstText;
  if (expr === "$taskId") return scope.taskId;
  if (expr === "$parameters") return scope.parameters;
  if (expr === "$allParameters") return scope.allParameters;
  if (expr === "$meta") return scope.meta;
  if (expr === "$rawMeta") return scope.rawMeta;
  if (expr === "$response" || expr === "$") return scope.response;
  if (expr === "$item") return scope.item;
  if (expr === "$media") return scope.media;

  if (expr.startsWith("$.")) return readPath(scope.response, expr.slice(2));
  const parts = expr.slice(1).split(".");
  const root = parts[0];
  const tail = parts.slice(1);
  const tailPath = tail.join(".");

  switch (root) {
    case "text":
      return tail[0] ? scope.texts[tail[0]] : undefined;
    case "rawText":
      return tail[0] ? scope.rawTexts[tail[0]] : undefined;
    case "parameters":
      return readPath(scope.parameters, tailPath);
    case "allParameters":
      return readPath(scope.allParameters, tailPath);
    case "requestParameters":
      return readPath(scope.requestParameters, tailPath);
    case "meta":
      return readPath(scope.meta, tailPath);
    case "rawMeta":
      return readPath(scope.rawMeta, tailPath);
    case "submitPayload":
      return readPath(scope.submitPayload, tailPath);
    case "response":
      return readPath(scope.response, tailPath);
    case "headers":
      return scope.headers?.[tailPath.toLowerCase()];
    case "item":
      return readPath(scope.item, tailPath);
    case "media":
      return readMediaSelector(scope.media, tail);
    default:
      return undefined;
  }
}

function interpolateTextTokens(template: string, scope: ProtocolScope, urlEncode: boolean): string {
  return template.replace(/\$\{([^}]+)\}|\{([a-zA-Z0-9_.$]+)\}/g, (_match, dollarExpr?: string, braceExpr?: string) => {
    const rawKey = (dollarExpr ?? braceExpr ?? "").trim();
    const ref = rawKey.startsWith("$") ? rawKey : `$${rawKey}`;
    let resolved = resolveReference(ref, scope);
    if (resolved === undefined && !rawKey.startsWith("$")) {
      resolved =
        readPath(scope.allParameters, rawKey) ?? readPath(scope.item, rawKey) ?? readPath(scope.response, rawKey);
    }
    const text = resolved === undefined || resolved === null ? "" : String(resolved);
    return urlEncode ? encodeURIComponent(text) : text;
  });
}

export function interpolateUrlPath(pathTemplate: string, scope: ProtocolScope): string {
  return interpolateTextTokens(pathTemplate, scope, true);
}

function isNonEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.length > 0;
  return true;
}

function evaluateMapMedia(spec: Record<string, unknown>, scope: ProtocolScope): unknown[] {
  const types = Array.isArray(spec.types) ? new Set(spec.types.map(String)) : undefined;
  const roles = Array.isArray(spec.roles) ? new Set(spec.roles.map(String)) : undefined;
  const excludeRoles = Array.isArray(spec.excludeRoles) ? new Set(spec.excludeRoles.map(String)) : undefined;
  const hasRole = typeof spec.hasRole === "boolean" ? spec.hasRole : undefined;

  const matched = scope.media.filter((m) => {
    if (types && !types.has(m.kind)) return false;
    if (hasRole === true && !m.role) return false;
    if (hasRole === false && m.role !== undefined) return false;
    if (roles && (!m.role || !roles.has(m.role))) return false;
    if (excludeRoles && m.role && excludeRoles.has(m.role)) return false;
    return true;
  });

  return matched.map((item) => evaluateTemplate(spec.item, { ...scope, item })).filter((entry) => entry !== undefined);
}

export function evaluateTemplate(template: unknown, scope: ProtocolScope): unknown {
  if (typeof template === "string") {
    if (template.startsWith("$") && !template.includes("{") && !template.includes(" ")) {
      return resolveReference(template, scope);
    }
    if (template.includes("${")) {
      return interpolateTextTokens(template, scope, false);
    }
    return template;
  }

  if (Array.isArray(template)) {
    return template.map((item) => evaluateTemplate(item, scope)).filter((item) => item !== undefined);
  }

  if (!isRecord(template)) return template;

  if ("$literal" in template) return template.$literal;

  if ("$when" in template) {
    const cond = template.$when as GenerationRuleCondition;
    const ruleCtx: RuleEvaluationContext = {
      ...scope.ruleContext,
      ...(scope.response !== undefined ? { response: scope.response } : {}),
    };
    if (evaluateRuleCondition(cond, ruleCtx)) {
      return evaluateTemplate(template.$then, scope);
    }
    return "$else" in template ? evaluateTemplate(template.$else, scope) : undefined;
  }

  if ("$coalesce" in template && Array.isArray(template.$coalesce)) {
    for (const candidate of template.$coalesce) {
      const value = evaluateTemplate(candidate, scope);
      if (isNonEmpty(value)) return value;
    }
    return undefined;
  }

  if ("$toString" in template) {
    const inner = evaluateTemplate(template.$toString, scope);
    return inner === undefined || inner === null ? undefined : String(inner);
  }

  if ("$map" in template && isRecord(template.$map)) {
    const mapSpec = template.$map;
    const table = isRecord(mapSpec.from) ? mapSpec.from : {};
    const key = evaluateTemplate(mapSpec.key, scope);
    if (typeof key === "string" && Object.hasOwn(table, key)) return table[key];
    return "default" in mapSpec ? evaluateTemplate(mapSpec.default, scope) : undefined;
  }

  if ("$mapMedia" in template && isRecord(template.$mapMedia)) {
    const list = evaluateMapMedia(template.$mapMedia, scope);
    if (template.$mapMedia.omitEmpty === true && list.length === 0) return undefined;
    return list;
  }

  if ("$concat" in template && Array.isArray(template.$concat)) {
    const combined: unknown[] = [];
    for (const part of template.$concat) {
      const evaluated = evaluateTemplate(part, scope);
      if (Array.isArray(evaluated)) combined.push(...evaluated.filter((v) => v !== undefined));
      else if (evaluated !== undefined) combined.push(evaluated);
    }
    return combined;
  }

  if ("$nonEmptyObject" in template) {
    const inner = evaluateTemplate(template.$nonEmptyObject, scope);
    return isRecord(inner) && Object.keys(inner).length > 0 ? inner : undefined;
  }

  const output: Record<string, unknown> = {};
  if ("$spread" in template && Array.isArray(template.$spread)) {
    for (const source of template.$spread) {
      const evaluated = evaluateTemplate(source, scope);
      if (isRecord(evaluated)) {
        for (const [k, v] of Object.entries(evaluated)) {
          if (v !== undefined) output[k] = v;
        }
      }
    }
  }

  for (const [rawKey, rawValue] of Object.entries(template)) {
    if (rawKey === "$spread") continue;
    const key = rawKey.includes("${") ? interpolateTextTokens(rawKey, scope, false) : rawKey;
    const value = evaluateTemplate(rawValue, scope);
    if (value !== undefined) output[key] = value;
  }

  return compactObject(output);
}
