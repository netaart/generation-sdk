import type {
  GenerationArrayItemSpec,
  GenerationContentBlock,
  GenerationParameterSpec,
  ResolvedGenerationRequest,
} from "./types.js";

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function slugifyFileName(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "model"
  );
}

export function getBlockMeta(block: GenerationContentBlock): Record<string, unknown> | undefined {
  return "meta" in block ? block.meta : undefined;
}

export function compactArray<T>(values: T[]): T[] | undefined {
  return values.length > 0 ? values : undefined;
}

export function compactObject<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  return value;
}

export function filterSdkOnlyObjectProperties(
  value: unknown,
  spec: GenerationParameterSpec | GenerationArrayItemSpec | undefined,
): unknown {
  if (spec?.type === "array" && spec.items.type === "object" && spec.items.properties && Array.isArray(value)) {
    return value.map((item) => filterSdkOnlyObjectProperties(item, spec.items));
  }
  if (
    spec?.type !== "object" ||
    !spec.properties ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return value;
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(value)) {
    const childSpec = spec.properties[key];
    if (childSpec?.sdkOnly) continue;
    filtered[key] = filterSdkOnlyObjectProperties(childValue, childSpec);
  }
  return filtered;
}

export function providerParameters(
  input: ResolvedGenerationRequest,
  parameters = input.parameters,
): Record<string, unknown> {
  const specs = input.declaration.parameters;
  return Object.fromEntries(
    Object.entries(parameters)
      .filter(([key, value]) => value !== undefined && !specs?.[key]?.sdkOnly)
      .map(([key, value]) => [key, filterSdkOnlyObjectProperties(value, specs?.[key])]),
  );
}

/** Provider request fields carried in meta, without the SDK's own block markers. */
export function providerMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...meta };
  delete rest.cohub;
  delete rest.role;
  return rest;
}
