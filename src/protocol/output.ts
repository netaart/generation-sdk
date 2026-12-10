import { GenerationProviderError } from "../errors.js";
import type { GenerationContentBlock, GenerationOutputBlockExtractorSpec } from "../types.js";
import { compactObject } from "../utils.js";
import { evaluateTemplate, isRecord, type ProtocolScope, readPath } from "./template.js";

function candidateList(spec: string | string[] | undefined): string[] {
  if (!spec) return [];
  return Array.isArray(spec) ? spec : [spec];
}

export function resolveCandidateValue(candidates: string | string[] | undefined, scope: ProtocolScope): unknown {
  for (const entry of candidateList(candidates)) {
    let val: unknown;
    if (entry.startsWith("$")) {
      val = evaluateTemplate(entry, scope);
    } else if (entry.startsWith("root.")) {
      val = readPath(scope.response, entry.slice(5));
    } else {
      const target = scope.item !== undefined ? scope.item : scope.response;
      val = readPath(target, entry);
      if (val === undefined && scope.item !== undefined) {
        val = readPath(scope.response, entry);
      }
    }
    if (val !== undefined && val !== null && (typeof val !== "string" || val.trim().length > 0)) {
      return val;
    }
  }
  return undefined;
}

export function resolveCandidateString(
  candidates: string | string[] | undefined,
  scope: ProtocolScope,
  trim = true,
): string | undefined {
  const val = resolveCandidateValue(candidates, scope);
  if (typeof val === "string") return trim ? val.trim() : val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return undefined;
}

function expandForEachPath(target: unknown, path: string): unknown[] {
  const parts = path.split(".");
  let current: unknown[] = [target];

  for (const rawSegment of parts) {
    const isArraySegment = rawSegment.endsWith("[]");
    const segment = isArraySegment ? rawSegment.slice(0, -2) : rawSegment;
    const next: unknown[] = [];

    for (const node of current) {
      const child = segment ? (isRecord(node) ? node[segment] : undefined) : node;
      if (Array.isArray(child)) {
        next.push(...child);
      } else if (isArraySegment && isRecord(child)) {
        next.push(...Object.values(child));
      } else if (child !== undefined && child !== null) {
        next.push(child);
      }
    }
    current = next;
  }

  return current;
}

function resolveBlockMeta(
  metaSpec: Record<string, unknown> | undefined,
  scope: ProtocolScope,
): Record<string, unknown> | undefined {
  if (!metaSpec) return undefined;
  const resolved: Record<string, unknown> = {};
  for (const [key, expr] of Object.entries(metaSpec)) {
    if (typeof expr === "string") {
      if (expr.startsWith("$") || expr.includes("${")) {
        const val = evaluateTemplate(expr, scope);
        if (val !== undefined) resolved[key] = val;
      } else if (
        expr.includes(".") ||
        (scope.item !== undefined && isRecord(scope.item) && Object.hasOwn(scope.item, expr)) ||
        (isRecord(scope.response) && Object.hasOwn(scope.response, expr))
      ) {
        const val = resolveCandidateValue(expr, scope);
        if (val !== undefined) resolved[key] = val;
      } else {
        resolved[key] = expr;
      }
    } else if (Array.isArray(expr) && expr.every((item) => typeof item === "string")) {
      const val = resolveCandidateValue(expr as string[], scope);
      if (val !== undefined) resolved[key] = val;
    } else {
      const val = evaluateTemplate(expr, scope);
      if (val !== undefined) resolved[key] = val;
    }
  }
  compactObject(resolved);
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function extractSingleSpec(
  spec: GenerationOutputBlockExtractorSpec,
  scope: ProtocolScope,
  output: GenerationContentBlock[],
): void {
  if (spec.forEach && spec.extract) {
    const baseTarget = scope.item !== undefined ? scope.item : scope.response;
    const items = expandForEachPath(baseTarget, spec.forEach);
    for (const childItem of items) {
      const childScope = { ...scope, item: childItem };
      for (const childExtractor of spec.extract) {
        extractSingleSpec(childExtractor, childScope, output);
      }
    }
    return;
  }

  const blockType = spec.type;
  if (!blockType) return;
  const meta = resolveBlockMeta(spec.meta, scope);

  if (blockType === "text") {
    let text: string | undefined;
    if (spec.json !== undefined) {
      const jsonVal = resolveCandidateValue(spec.json, scope);
      if (jsonVal !== undefined) text = JSON.stringify(jsonVal);
    } else if (spec.text !== undefined) {
      const val = resolveCandidateValue(spec.text, scope);
      if (typeof val === "string") {
        text = spec.trimCheck === false ? val : val.trim() ? val : undefined;
      } else if (typeof val === "number" || typeof val === "boolean") {
        text = String(val);
      }
    }
    if (text === undefined) {
      if (spec.required) {
        throw new GenerationProviderError(spec.missingMessage ?? "Generation response missing required text output", {
          details: compactObject({ taskId: scope.taskId, response: scope.response }),
        });
      }
      return;
    }
    output.push({ type: "text", text, ...(meta ? { meta } : {}) });
    return;
  }

  const url = spec.url !== undefined ? resolveCandidateString(spec.url, scope) : undefined;
  if (url) {
    output.push({
      type: blockType,
      source: { type: "url", url },
      ...(meta ? { meta } : {}),
    });
    return;
  }

  const base64 = spec.base64 !== undefined ? resolveCandidateString(spec.base64, scope) : undefined;
  if (base64) {
    const defaultMime =
      blockType === "image"
        ? "image/png"
        : blockType === "audio"
          ? "audio/mpeg"
          : blockType === "video"
            ? "video/mp4"
            : "application/octet-stream";
    let mediaType = defaultMime;
    if (spec.mediaType !== undefined) {
      if (typeof spec.mediaType === "string" && spec.mediaType.includes("/")) {
        mediaType = spec.mediaType;
      } else {
        mediaType = resolveCandidateString(spec.mediaType, scope) ?? defaultMime;
      }
    }
    output.push({
      type: blockType,
      source: { type: "base64", mediaType, data: base64 },
      ...(meta ? { meta } : {}),
    });
    return;
  }

  if (spec.required) {
    throw new GenerationProviderError(
      spec.missingMessage ?? `Generation response missing required ${blockType} output`,
      {
        details: compactObject({ taskId: scope.taskId, response: scope.response }),
      },
    );
  }
}

export function extractOutputBlocks(
  specs: GenerationOutputBlockExtractorSpec[],
  scope: ProtocolScope,
  noOutputMessage = "Generation provider returned no output",
): GenerationContentBlock[] {
  const output: GenerationContentBlock[] = [];
  for (const spec of specs) {
    extractSingleSpec(spec, scope, output);
  }
  if (output.length === 0) {
    throw new GenerationProviderError(noOutputMessage, {
      details: compactObject({ taskId: scope.taskId, response: scope.response }),
    });
  }
  return output;
}
