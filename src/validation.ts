import { GenerationConfigError, GenerationValidationError } from "./errors.js";
import type {
  GenerateRequest,
  GenerationArrayItemSpec,
  GenerationContentBlock,
  GenerationContentSpec,
  GenerationCustomValidator,
  GenerationMetaFieldSpec,
  GenerationMetaSpec,
  GenerationModelDeclaration,
  GenerationParameterSpec,
  GenerationRoleContentSpec,
  GenerationRuleCondition,
  GenerationUrlConstraintSpec,
  ResolvedGenerationRequest,
} from "./types.js";
import { cloneJson } from "./utils.js";

const UTF8_ENCODER = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function specsByType(specs: GenerationContentSpec[]) {
  const map = new Map<GenerationContentSpec["type"], GenerationContentSpec>();
  for (const spec of specs) map.set(spec.type, spec);
  return map;
}

function getRole(block: GenerationContentBlock): unknown {
  return block.meta?.role;
}

function base64ByteLength(data: string): number {
  const compact = data.trim().replace(/\s+/g, "");
  if (!compact) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

const MEDIA_FORMAT_ALIASES = new Map([
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["mp3", "audio/mpeg"],
  ["audio/mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["x-wav", "audio/wav"],
  ["audio/x-wav", "audio/wav"],
  ["glb", "model/gltf-binary"],
]);

function normalizeMediaFormat(format: string): string {
  const name = format.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MEDIA_FORMAT_ALIASES.get(name) ?? name;
}

function validateUrlConstraint(label: string, rawUrl: string, constraint: GenerationUrlConstraintSpec): void {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new GenerationValidationError(`${label} must be a non-empty URL`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GenerationValidationError(`${label} must be a valid URL`);
  }
  if (constraint.protocols && constraint.protocols.length > 0) {
    const allowed = new Set(
      constraint.protocols.map((p) => (p.endsWith(":") ? p.toLowerCase() : `${p.toLowerCase()}:`)),
    );
    if (!allowed.has(parsed.protocol.toLowerCase())) {
      const display = constraint.protocols.map((p) => p.replace(/:$/, "").toUpperCase()).join("/");
      throw new GenerationValidationError(`${label} must use ${display} URL protocol`);
    }
  }
  if (constraint.allowCredentials === false && (parsed.username || parsed.password)) {
    throw new GenerationValidationError(`${label} must not contain embedded credentials`);
  }
}

function validateTextConstraints(
  model: string,
  label: string,
  rawText: string,
  spec: Pick<
    GenerationContentSpec | GenerationRoleContentSpec,
    "trim" | "nonEmpty" | "minChars" | "maxChars" | "minCodePoints" | "maxCodePoints"
  >,
): void {
  const text = spec.trim ? rawText.trim() : rawText;
  if (spec.nonEmpty && rawText.trim().length === 0) {
    throw new GenerationValidationError(`${label} must not be empty for ${model}`);
  }
  if (spec.minChars !== undefined && text.length < spec.minChars) {
    throw new GenerationValidationError(`${label} must be at least ${spec.minChars} characters`);
  }
  if (spec.maxChars !== undefined && text.length > spec.maxChars) {
    throw new GenerationValidationError(`${model} input must be at most ${spec.maxChars} characters`);
  }
  if (spec.minCodePoints !== undefined || spec.maxCodePoints !== undefined) {
    const codePoints = [...text].length;
    if (spec.minCodePoints !== undefined && codePoints < spec.minCodePoints) {
      throw new GenerationValidationError(`${label} must be at least ${spec.minCodePoints} characters for ${model}`);
    }
    if (spec.maxCodePoints !== undefined && codePoints > spec.maxCodePoints) {
      throw new GenerationValidationError(`${label} must be at most ${spec.maxCodePoints} characters for ${model}`);
    }
  }
}

export function validateGenerationContent(
  declaration: GenerationModelDeclaration,
  content: GenerationContentBlock[],
): void {
  if (declaration.content.minTotal !== undefined && content.length < declaration.content.minTotal) {
    throw new GenerationValidationError(
      `${declaration.model} requires at least ${declaration.content.minTotal} content block(s)`,
    );
  }

  const inputSpecs = specsByType(declaration.content.input);
  const counts = new Map<GenerationContentSpec["type"], number>();
  const roleCounts = new Map<string, number>();
  let totalMediaCount = 0;

  for (const [index, block] of content.entries()) {
    const spec = inputSpecs.get(block.type);
    if (!spec)
      throw new GenerationValidationError(`Content block type is not supported by ${declaration.model}: ${block.type}`);
    counts.set(block.type, (counts.get(block.type) ?? 0) + 1);
    if (block.type !== "text") totalMediaCount += 1;

    if (declaration.meta?.disallowBlockMeta && Object.keys(block.meta ?? {}).length > 0) {
      throw new GenerationValidationError(`${declaration.model} does not accept content block metadata`);
    }

    const role = getRole(block);
    if (spec.roleRequired && (typeof role !== "string" || role.length === 0)) {
      throw new GenerationValidationError(`${block.type} role is required by ${declaration.model}`);
    }
    const allowedRoles = spec.roles ?? (spec.roleSpecs ? Object.keys(spec.roleSpecs) : undefined);
    if (role !== undefined && allowedRoles) {
      if (typeof role !== "string" || role.length === 0 || !allowedRoles.includes(role)) {
        throw new GenerationValidationError(
          `${block.type} role is not supported by ${declaration.model}: ${String(role)}`,
        );
      }
    }

    const roleName = typeof role === "string" && role.length > 0 ? role : undefined;
    if (roleName) {
      const roleKey = `${block.type}:${roleName}`;
      roleCounts.set(roleKey, (roleCounts.get(roleKey) ?? 0) + 1);
    }
    const roleSpec = roleName ? spec.roleSpecs?.[roleName] : undefined;

    const effectiveSources = roleSpec?.sources ?? spec.sources;
    if ("source" in block && effectiveSources && !effectiveSources.includes(block.source.type)) {
      throw new GenerationValidationError(
        `${block.type} source is not supported by ${declaration.model}: ${block.source.type}`,
      );
    }

    if ("source" in block) {
      const urlConstraint = roleSpec?.url ?? spec.url;
      if (block.source.type === "url" && urlConstraint) {
        validateUrlConstraint(`${block.type} content block ${index} URL`, block.source.url, urlConstraint);
      }
      if (block.source.type === "base64" && spec.media?.formats?.length) {
        const mediaType = normalizeMediaFormat(block.source.mediaType);
        const subtype = mediaType.split("/")[1];
        const allowed = spec.media.formats.map(normalizeMediaFormat);
        if (!allowed.includes(mediaType) && !(subtype && allowed.includes(subtype))) {
          throw new GenerationValidationError(
            `${block.type} content block ${index} has unsupported media format: ${mediaType}`,
          );
        }
      }
      if (block.source.type === "base64" && spec.media?.maxBytes !== undefined) {
        if (base64ByteLength(block.source.data) > spec.media.maxBytes) {
          throw new GenerationValidationError(
            `${block.type} content block ${index} exceeds maximum size of ${spec.media.maxBytes} bytes`,
          );
        }
      }
    }

    if (block.type === "text") {
      const rawText = typeof block.text === "string" ? block.text : "";
      const label = roleName ?? "text";
      validateTextConstraints(declaration.model, label, rawText, {
        ...(spec.trim !== undefined ? { trim: spec.trim } : {}),
        ...(spec.nonEmpty !== undefined ? { nonEmpty: spec.nonEmpty } : {}),
        ...(spec.minChars !== undefined ? { minChars: spec.minChars } : {}),
        ...(spec.maxChars !== undefined ? { maxChars: spec.maxChars } : {}),
        ...(spec.minCodePoints !== undefined ? { minCodePoints: spec.minCodePoints } : {}),
        ...(spec.maxCodePoints !== undefined ? { maxCodePoints: spec.maxCodePoints } : {}),
        ...(roleSpec?.trim !== undefined ? { trim: roleSpec.trim } : {}),
        ...(roleSpec?.nonEmpty !== undefined ? { nonEmpty: roleSpec.nonEmpty } : {}),
        ...(roleSpec?.minChars !== undefined ? { minChars: roleSpec.minChars } : {}),
        ...(roleSpec?.maxChars !== undefined ? { maxChars: roleSpec.maxChars } : {}),
        ...(roleSpec?.minCodePoints !== undefined ? { minCodePoints: roleSpec.minCodePoints } : {}),
        ...(roleSpec?.maxCodePoints !== undefined ? { maxCodePoints: roleSpec.maxCodePoints } : {}),
      });
    }

    if (roleSpec?.blockMeta ?? spec.blockMeta) resolveContentBlockMeta(declaration, block, index);
  }

  if (declaration.content.maxMedia !== undefined && totalMediaCount > declaration.content.maxMedia) {
    throw new GenerationValidationError(
      `${declaration.model} supports at most ${declaration.content.maxMedia} media items; received ${totalMediaCount}`,
    );
  }

  for (const spec of declaration.content.input) {
    const count = counts.get(spec.type) ?? 0;
    if (spec.required && count === 0)
      throw new GenerationValidationError(`Missing required ${spec.type} content block`);
    if (spec.min !== undefined && count < spec.min)
      throw new GenerationValidationError(`Expected at least ${spec.min} ${spec.type} content block(s)`);
    if (spec.max !== undefined && count > spec.max)
      throw new GenerationValidationError(`Expected at most ${spec.max} ${spec.type} content block(s)`);

    if (count > 0 && spec.requires && spec.requires.length > 0) {
      const satisfied = spec.requires.some((requiredType) => (counts.get(requiredType) ?? 0) > 0);
      if (!satisfied) {
        throw new GenerationValidationError(
          `${declaration.model} ${spec.type} input requires at least one ${spec.requires.join(" or ")}`,
        );
      }
    }

    for (const [role, bounds] of Object.entries(spec.roleCounts ?? {})) {
      const roleCount = roleCounts.get(`${spec.type}:${role}`) ?? 0;
      if (bounds.min !== undefined && roleCount < bounds.min) {
        throw new GenerationValidationError(
          `Expected at least ${bounds.min} ${role} ${spec.type} block(s) for ${declaration.model}`,
        );
      }
      if (bounds.max !== undefined && roleCount > bounds.max) {
        throw new GenerationValidationError(
          `Expected at most ${bounds.max} ${role} ${spec.type} block(s) for ${declaration.model}`,
        );
      }
    }

    for (const [role, rSpec] of Object.entries(spec.roleSpecs ?? {})) {
      const roleCount = roleCounts.get(`${spec.type}:${role}`) ?? 0;
      if (rSpec.required && roleCount === 0) {
        throw new GenerationValidationError(`${declaration.model} requires ${role} ${spec.type} block`);
      }
      if (rSpec.min !== undefined && roleCount < rSpec.min) {
        throw new GenerationValidationError(
          `${declaration.model} requires at least ${rSpec.min} ${role} ${spec.type} block(s)`,
        );
      }
      if (rSpec.max !== undefined && roleCount > rSpec.max) {
        throw new GenerationValidationError(
          `${declaration.model} accepts at most ${rSpec.max} ${role} ${spec.type} block(s)`,
        );
      }
    }
  }
}

export function resolveContentBlockMeta(
  declaration: GenerationModelDeclaration,
  block: GenerationContentBlock,
  index?: number,
): Record<string, unknown> | undefined {
  const spec = declaration.content.input.find((item) => item.type === block.type);
  const rawRole = getRole(block);
  const role = typeof rawRole === "string" && rawRole.length > 0 ? rawRole : undefined;
  const roleSpec = role ? spec?.roleSpecs?.[role] : undefined;
  const effectiveBlockMeta = roleSpec?.blockMeta ?? spec?.blockMeta;
  if (!effectiveBlockMeta) return block.meta ? cloneJson(block.meta) : undefined;

  const fields = effectiveBlockMeta.fields ?? {};
  const allowedRoles = spec?.roles ?? (spec?.roleSpecs ? Object.keys(spec.roleSpecs) : undefined);
  const allowRoleKey = Boolean(allowedRoles?.length);
  const rawMeta = block.meta ?? {};
  if (effectiveBlockMeta.allowUnknown === false) {
    for (const key of Object.keys(rawMeta)) {
      if (allowRoleKey && key === "role") continue;
      if (!Object.hasOwn(fields, key)) {
        throw new GenerationValidationError(`Unknown ${block.type} content meta field: ${key}`);
      }
    }
  }

  const blockLabel = `${block.type} content block${index === undefined ? "" : ` ${index}`}`;
  const resolved = cloneJson(rawMeta);
  for (const [key, fieldSpec] of Object.entries(fields)) {
    const label = `${blockLabel} meta.${key}`;
    const rawValue = rawMeta[key];
    if (rawValue === undefined) {
      if (fieldSpec.default !== undefined) {
        resolved[key] = normalizeResolvedValue(label, fieldSpec, cloneJson(fieldSpec.default));
      } else if (!fieldSpec.optional) {
        throw new GenerationValidationError(`${blockLabel} requires meta.${key}`);
      } else {
        delete resolved[key];
      }
      continue;
    }
    resolved[key] = normalizeResolvedValue(label, fieldSpec, rawValue);
  }
  return resolved;
}

function normalizeResolvedValue(
  label: string,
  spec: GenerationParameterSpec | GenerationMetaFieldSpec | GenerationArrayItemSpec,
  value: unknown,
): unknown {
  if (spec.type === "object") {
    if (!isRecord(value)) throw new GenerationValidationError(`${label} must be an object`);
    return spec.properties || spec.required || spec.allowUnknown === false
      ? resolveObjectProperties(label, spec, value)
      : value;
  }
  if (spec.type === "array") {
    const items = validateArrayConstraints(label, spec, value);
    const normalizedItems = items.map((item, index) => normalizeResolvedValue(`${label}[${index}]`, spec.items, item));
    validateArrayUniqueness(label, spec.unique, normalizedItems);
    return normalizedItems;
  }

  validateSpecValue(label, spec, value);
  if (spec.type === "string" && "trim" in spec && spec.trim && typeof value === "string") {
    return value.trim();
  }
  return value;
}

function resolveObjectProperties(
  label: string,
  spec: { properties?: Record<string, GenerationParameterSpec>; required?: string[]; allowUnknown?: boolean },
  value: Record<string, unknown>,
): Record<string, unknown> {
  const props = spec.properties ?? {};
  const allowUnknown = spec.allowUnknown ?? spec.properties === undefined;
  const output: Record<string, unknown> = {};

  for (const [key, childVal] of Object.entries(value)) {
    if (!Object.hasOwn(props, key)) {
      if (!allowUnknown) throw new GenerationValidationError(`${label}.${key} is not supported`);
      if (childVal !== undefined) output[key] = childVal;
    }
  }

  for (const [key, propSpec] of Object.entries(props)) {
    const childVal = value[key];
    if (childVal === undefined || (childVal === null && propSpec.optional)) {
      if (propSpec.default !== undefined) {
        output[key] = normalizeResolvedValue(`${label}.${key}`, propSpec, cloneJson(propSpec.default));
      } else if (!propSpec.optional) {
        throw new GenerationValidationError(`Missing required field: ${label}.${key}`);
      }
      continue;
    }
    output[key] = normalizeResolvedValue(`${label}.${key}`, propSpec, childVal);
  }
  for (const key of spec.required ?? []) {
    if (output[key] === undefined) throw new GenerationValidationError(`Missing required field: ${label}.${key}`);
  }

  return output;
}

export function resolveGenerationParameters(
  declaration: GenerationModelDeclaration,
  parameters: Record<string, unknown> | undefined,
  { deferRequired = false }: { deferRequired?: boolean } = {},
): Record<string, unknown> {
  const specs = declaration.parameters ?? {};
  const resolved: Record<string, unknown> = {};
  const allowUnknownParameters = declaration.allowUnknownParameters ?? false;

  for (const key of Object.keys(parameters ?? {})) {
    if (!specs[key]) {
      if (!allowUnknownParameters) throw new GenerationValidationError(`Unknown parameter: ${key}`);
      const value = parameters?.[key];
      if (value !== undefined) resolved[key] = value;
    }
  }

  for (const [key, spec] of Object.entries(specs)) {
    const value = parameters?.[key];
    if (value === undefined || (value === null && spec.type === "object")) {
      if (spec.default !== undefined) {
        resolved[key] = normalizeResolvedValue(`Parameter ${key}`, spec, cloneJson(spec.default));
      } else if (!spec.optional && !deferRequired)
        throw new GenerationValidationError(`Missing required parameter: ${key}`);
      continue;
    }

    resolved[key] = normalizeResolvedValue(`Parameter ${key}`, spec, value);
  }

  return resolved;
}

function mergeMetaSpecs(
  base: GenerationMetaSpec | undefined,
  extra: GenerationMetaSpec | undefined,
): GenerationMetaSpec | undefined {
  if (!base) return extra;
  if (!extra) return base;
  return {
    ...base,
    ...extra,
    ...(base.fields || extra.fields ? { fields: { ...base.fields, ...extra.fields } } : {}),
    ...(base.taskVariants || extra.taskVariants
      ? { taskVariants: { ...base.taskVariants, ...extra.taskVariants } }
      : {}),
  };
}

/**
 * Returns the declaration that a request to a model with operations is validated against: the model's content inputs
 * and parameters plus those of the operation selected by `parameters.operation`. Other declarations are returned as is.
 */
export function resolveGenerationOperation(
  declaration: GenerationModelDeclaration,
  parameters: Record<string, unknown> | undefined,
): GenerationModelDeclaration {
  const { operations, ...model } = declaration;
  if (!operations) return declaration;
  const spec = model.parameters?.operation;
  if (!spec) throw new GenerationConfigError(`${model.model} declares operations without an operation parameter`);

  const requested = parameters?.operation;
  const name = requested === undefined ? spec.default : requested;
  if (name === undefined) throw new GenerationValidationError("Missing required parameter: operation");
  const normalized = normalizeResolvedValue("Parameter operation", spec, name);
  const operation =
    typeof normalized === "string" && Object.hasOwn(operations, normalized) ? operations[normalized] : undefined;
  if (!operation) throw new GenerationConfigError(`${model.model} does not declare operation ${String(normalized)}`);

  const mergedContent: GenerationModelDeclaration["content"] = {
    ...model.content,
    input: [...model.content.input, ...(operation.content?.input ?? [])],
    ...(operation.content?.output !== undefined
      ? { output: operation.content.output }
      : model.content.output !== undefined
        ? { output: model.content.output }
        : {}),
    ...(operation.content?.maxMedia !== undefined
      ? { maxMedia: operation.content.maxMedia }
      : model.content.maxMedia !== undefined
        ? { maxMedia: model.content.maxMedia }
        : {}),
    ...(operation.content?.minTotal !== undefined
      ? { minTotal: operation.content.minTotal }
      : model.content.minTotal !== undefined
        ? { minTotal: model.content.minTotal }
        : {}),
  };

  const mergedMeta = mergeMetaSpecs(model.meta, operation.meta);
  const mergedRules = [...(model.rules ?? []), ...(operation.rules ?? [])];
  const mergedValidators = [...(model.validators ?? []), ...(operation.validators ?? [])];
  const mergedAdapter = operation.adapter
    ? ({ ...model.adapter, ...operation.adapter } as GenerationModelDeclaration["adapter"])
    : model.adapter;

  return {
    ...model,
    adapter: mergedAdapter,
    content: mergedContent,
    parameters: { ...model.parameters, ...operation.parameters },
    ...(mergedMeta ? { meta: mergedMeta } : {}),
    ...(mergedRules.length > 0 ? { rules: mergedRules } : {}),
    ...(mergedValidators.length > 0 ? { validators: mergedValidators } : {}),
  };
}

export function mergeGenerationMeta(
  requestMeta: Record<string, unknown> | undefined,
  content: GenerationContentBlock[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  mergeMetaFields(merged, requestMeta);
  for (const block of content) {
    mergeMetaFields(merged, block.meta);
  }
  return merged;
}

function normalizeMetaKey(key: string): string {
  return key === "metadataParams" ? "metadata_params" : key;
}

function mergeMetaFields(target: Record<string, unknown>, meta: Record<string, unknown> | undefined): void {
  for (const [key, value] of Object.entries(meta ?? {})) {
    const normalizedKey = normalizeMetaKey(key);
    if (value !== undefined && target[normalizedKey] === undefined) target[normalizedKey] = value;
  }
}

function validateDimensions(
  label: string,
  value: string,
  spec: NonNullable<Extract<GenerationParameterSpec, { type: "string" }>["dimensions"]>,
): void {
  if (spec.allow?.includes(value)) return;
  const separator = spec.separator ?? "x";
  const parts = value.split(separator);
  if (parts.length !== 2 || parts.some((part) => !/^\d+$/.test(part))) {
    throw new GenerationValidationError(`${label} must be formatted as WIDTH${separator}HEIGHT`);
  }

  const dimensions = parts.map(Number);
  const width = dimensions[0] ?? 0;
  const height = dimensions[1] ?? 0;
  const { min, max, multipleOf, pixels, aspectRatio } = spec;
  if (min !== undefined && dimensions.some((dimension) => dimension < min)) {
    throw new GenerationValidationError(`${label} dimensions must be >= ${min}`);
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new GenerationValidationError(`${label} dimensions must be > 0`);
  }
  if (max !== undefined && dimensions.some((dimension) => dimension > max)) {
    throw new GenerationValidationError(`${label} dimensions must be <= ${max}`);
  }
  if (multipleOf !== undefined && dimensions.some((dimension) => dimension % multipleOf !== 0)) {
    throw new GenerationValidationError(`${label} dimensions must be multiples of ${multipleOf}`);
  }
  if (pixels) {
    const area = width * height;
    if (pixels.min !== undefined && area < pixels.min) {
      throw new GenerationValidationError(`${label} total pixels must be >= ${pixels.min}`);
    }
    if (pixels.max !== undefined && area > pixels.max) {
      throw new GenerationValidationError(`${label} total pixels must be <= ${pixels.max}`);
    }
  }
  if (aspectRatio && height > 0) {
    const ratio = width / height;
    if (aspectRatio.min !== undefined && ratio < aspectRatio.min - 1e-9) {
      throw new GenerationValidationError(`${label} aspect ratio must be >= ${aspectRatio.min}`);
    }
    if (aspectRatio.max !== undefined && ratio > aspectRatio.max + 1e-9) {
      throw new GenerationValidationError(`${label} aspect ratio must be <= ${aspectRatio.max}`);
    }
  }
}

function validateStringConstraints(
  label: string,
  spec: Extract<GenerationParameterSpec, { type: "string" }> | Extract<GenerationArrayItemSpec, { type: "string" }>,
  value: string,
): void {
  const target = spec.trim ? value.trim() : value;
  if (spec.nonEmpty && value.trim().length === 0) {
    throw new GenerationValidationError(`${label} must be a non-empty string`);
  }
  if (spec.enum && !spec.enum.includes(target)) {
    throw new GenerationValidationError(`${label} must be one of: ${spec.enum.join(", ")}`);
  }
  if (spec.minLength !== undefined && target.length < spec.minLength) {
    throw new GenerationValidationError(`${label} must be at least ${spec.minLength} character(s)`);
  }
  if (spec.maxLength !== undefined && target.length > spec.maxLength) {
    throw new GenerationValidationError(`${label} must be at most ${spec.maxLength} character(s)`);
  }
  if (spec.maxBytes !== undefined && UTF8_ENCODER.encode(target).byteLength > spec.maxBytes) {
    throw new GenerationValidationError(`${label} must be at most ${spec.maxBytes} UTF-8 bytes`);
  }
  if (spec.pattern !== undefined && !new RegExp(spec.pattern, "u").test(target)) {
    throw new GenerationValidationError(`${label} does not match required pattern`);
  }
  if ("dimensions" in spec && spec.dimensions) {
    const implicitAllowed = [
      ...(spec.default !== undefined ? [spec.default] : []),
      ...("examples" in spec && spec.examples ? spec.examples : []),
    ].filter((item) => !/^\d/.test(item));
    if (!implicitAllowed.includes(target)) {
      validateDimensions(label, target, spec.dimensions);
    }
  }
}

function validateSpecValue(
  label: string,
  spec: GenerationParameterSpec | GenerationMetaFieldSpec | GenerationArrayItemSpec,
  value: unknown,
): void {
  switch (spec.type) {
    case "string":
      if (typeof value !== "string") throw new GenerationValidationError(`${label} must be a string`);
      validateStringConstraints(label, spec, value);
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new GenerationValidationError(`${label} must be a number`);
      validateNumberRange(label, spec, value);
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value))
        throw new GenerationValidationError(`${label} must be an integer`);
      validateNumberRange(label, spec, value);
      break;
    case "boolean":
      if (typeof value !== "boolean") throw new GenerationValidationError(`${label} must be a boolean`);
      if (spec.const !== undefined && value !== spec.const) {
        throw new GenerationValidationError(`${label} must be ${String(spec.const)}`);
      }
      break;
    case "array":
      validateArray(label, spec, value);
      break;
    case "object":
      if (!isRecord(value)) throw new GenerationValidationError(`${label} must be an object`);
      if (spec.properties || spec.required || spec.allowUnknown === false) {
        resolveObjectProperties(label, spec, value);
      }
      break;
  }
}

function validateNumberRange(
  label: string,
  spec: {
    min?: number;
    max?: number;
    multipleOf?: number;
    ranges?: Array<{ min: number; max: number }>;
    values?: number[];
    disallow?: number[];
  },
  value: number,
): void {
  if (spec.min !== undefined && value < spec.min)
    throw new GenerationValidationError(`${label} must be >= ${spec.min}`);
  if (spec.max !== undefined && value > spec.max)
    throw new GenerationValidationError(`${label} must be <= ${spec.max}`);
  if (spec.values && !spec.values.includes(value)) {
    throw new GenerationValidationError(`${label} must be one of: ${spec.values.join(", ")}`);
  }
  if (spec.disallow?.includes(value)) {
    throw new GenerationValidationError(`${label} cannot be ${value}`);
  }
  if (spec.ranges && !spec.ranges.some((range) => value >= range.min && value <= range.max)) {
    const formatted = spec.ranges.map((r) => (r.min === r.max ? `${r.min}` : `${r.min}..${r.max}`)).join(" or ");
    throw new GenerationValidationError(`${label} must be within ${formatted}`);
  }
  if (spec.multipleOf !== undefined) {
    const steps = value / spec.multipleOf;
    if (Math.abs(steps - Math.round(steps)) > 1e-9)
      throw new GenerationValidationError(`${label} must be a multiple of ${spec.multipleOf}`);
  }
}

function validateArrayConstraints(
  label: string,
  spec: Extract<GenerationParameterSpec, { type: "array" }>,
  value: unknown,
): unknown[] {
  if (!Array.isArray(value)) throw new GenerationValidationError(`${label} must be an array`);
  if (spec.min !== undefined && value.length < spec.min)
    throw new GenerationValidationError(`${label} must contain at least ${spec.min} item(s)`);
  if (spec.max !== undefined && value.length > spec.max)
    throw new GenerationValidationError(`${label} must contain at most ${spec.max} item(s)`);
  return value;
}

function validateArrayUniqueness(label: string, unique: boolean | undefined, items: unknown[]): void {
  if (!unique) return;
  const keys = items.map((item) => JSON.stringify(canonicalJson(item)));
  if (new Set(keys).size !== items.length) {
    throw new GenerationValidationError(`${label} must not contain duplicate items`);
  }
}

function validateArray(label: string, spec: Extract<GenerationParameterSpec, { type: "array" }>, value: unknown): void {
  const items = validateArrayConstraints(label, spec, value);
  const normalizedItems = items.map((item, index) => normalizeResolvedValue(`${label}[${index}]`, spec.items, item));
  validateArrayUniqueness(label, spec.unique, normalizedItems);
}

function validateExplicitRequestMetaKeys(
  label: string,
  rawMeta: Record<string, unknown> | undefined,
  allowedSpecs: Record<string, GenerationMetaFieldSpec>,
): void {
  for (const key of Object.keys(rawMeta ?? {})) {
    const normalized = normalizeMetaKey(key);
    if (!Object.hasOwn(allowedSpecs, key) && !Object.hasOwn(allowedSpecs, normalized)) {
      throw new GenerationValidationError(`Unknown ${label} field: ${key}`);
    }
  }
}

export function resolveGenerationMeta(
  declaration: GenerationModelDeclaration,
  meta: Record<string, unknown> | undefined,
  content: GenerationContentBlock[],
  requestMeta?: { meta?: Record<string, unknown>; metadata?: Record<string, unknown> },
  { deferRequired = false }: { deferRequired?: boolean } = {},
): Record<string, unknown> {
  const specs = declaration.meta?.fields ?? {};
  if (declaration.meta?.allowUnknown === false) {
    if (requestMeta) {
      validateExplicitRequestMetaKeys("request.metadata", requestMeta.metadata, specs);
      validateExplicitRequestMetaKeys("request.meta", requestMeta.meta, specs);
    } else {
      for (const key of Object.keys(meta ?? {})) {
        if (key === "role" || key === "cohub") continue;
        if (!Object.hasOwn(specs, key)) {
          throw new GenerationValidationError(`Unknown request.meta field: ${key}`);
        }
      }
    }
  }

  const resolved: Record<string, unknown> = {};

  for (const key of Object.keys(meta ?? {})) {
    if (!specs[key]) {
      const value = meta?.[key];
      if (value !== undefined) resolved[key] = value;
    }
  }

  for (const [key, spec] of Object.entries(specs)) {
    const value = meta?.[key];
    if (value === undefined) {
      if (spec.default !== undefined) {
        resolved[key] = normalizeResolvedValue(`meta.${key}`, spec, cloneJson(spec.default));
      } else if (!spec.optional && !deferRequired) throw new GenerationValidationError(`Missing required meta: ${key}`);
      continue;
    }
    resolved[key] = normalizeResolvedValue(`meta.${key}`, spec, value);
  }

  const taskField = declaration.meta?.taskField;
  const task = taskField && typeof resolved[taskField] === "string" ? resolved[taskField] : undefined;
  if (!task) return resolved;

  const variant = declaration.meta?.taskVariants?.[task];
  if (!variant) throw new GenerationValidationError(`Unsupported meta.${taskField}: ${task}`);

  for (const key of variant.required ?? []) {
    if (!deferRequired && (resolved[key] === undefined || resolved[key] === null || resolved[key] === "")) {
      throw new GenerationValidationError(`meta.${taskField} ${task} requires meta.${key}`);
    }
  }

  for (const type of variant.requiredContent ?? []) {
    if (!deferRequired && !content.some((block) => block.type === type)) {
      throw new GenerationValidationError(`meta.${taskField} ${task} requires ${type} content`);
    }
  }

  return resolved;
}

export function mergeTextBlocks(declaration: GenerationModelDeclaration, content: GenerationContentBlock[]): string {
  const textSpec = declaration.content.input.find((spec) => spec.type === "text");
  const separator = textSpec?.merge === "space" ? " " : textSpec?.merge === "concat" ? "" : "\n";
  return content
    .filter((block): block is Extract<GenerationContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join(separator)
    .trim();
}

export type RuleEvaluationContext = {
  declaration: GenerationModelDeclaration;
  request: GenerateRequest;
  parameters: Record<string, unknown>;
  meta: Record<string, unknown>;
  callerMetaKeys: Set<string>;
  prompt: string;
  response?: unknown;
};

function readDotPath(root: unknown, segments: string[]): unknown {
  let current: unknown = root;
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

export function readRuleField(field: string, ctx: RuleEvaluationContext): unknown {
  if (field === "prompt") return ctx.prompt;
  if (field === "promptCodePoints") return [...ctx.prompt].length;
  if (field === "model") return ctx.declaration.model;
  const segments = field.split(".");
  const head = segments[0];
  const rest = segments.slice(1);
  if (head === "parameters") return readDotPath(ctx.parameters, rest);
  if (head === "meta") return readDotPath(ctx.meta, rest);
  if (head === "response") return readDotPath(ctx.response, rest);
  if (head === "request") {
    const sub = rest[0];
    const subRest = rest.slice(1);
    if (sub === "parameters") return readDotPath(ctx.request.parameters, subRest);
    if (sub === "meta") return readDotPath(ctx.request.meta, subRest);
    if (sub === "metadata") return readDotPath(ctx.request.metadata, subRest);
  }
  return readDotPath(ctx.response ?? ctx.parameters, segments);
}

function isNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalJson(value[key])]),
  );
}

function jsonEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  const aIsContainer = Array.isArray(a) || isRecord(a);
  const bIsContainer = Array.isArray(b) || isRecord(b);
  return aIsContainer && bIsContainer && JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));
}

function matchesValueAssertions(
  value: unknown,
  spec: {
    present?: boolean;
    absent?: boolean;
    nonEmpty?: boolean;
    equals?: unknown;
    notEquals?: unknown;
    in?: unknown[];
    notIn?: unknown[];
    min?: number;
    max?: number;
    equalsField?: string;
  },
  ctx: RuleEvaluationContext,
): boolean {
  if (spec.present === true && value === undefined) return false;
  if (spec.present === false && value !== undefined) return false;
  if (spec.absent === true && value !== undefined) return false;
  if (spec.absent === false && value === undefined) return false;
  if (spec.nonEmpty === true && !isNonEmptyValue(value)) return false;
  if (spec.nonEmpty === false && isNonEmptyValue(value)) return false;
  if ("equals" in spec && spec.equals !== undefined && !jsonEquals(value, spec.equals)) return false;
  if ("notEquals" in spec && spec.notEquals !== undefined && jsonEquals(value, spec.notEquals)) return false;
  if (spec.in !== undefined && !spec.in.some((candidate) => jsonEquals(value, candidate))) return false;
  if (spec.notIn?.some((candidate) => jsonEquals(value, candidate))) return false;
  if (spec.min !== undefined && (typeof value !== "number" || value < spec.min)) return false;
  if (spec.max !== undefined && (typeof value !== "number" || value > spec.max)) return false;
  if (spec.equalsField !== undefined && !jsonEquals(value, readRuleField(spec.equalsField, ctx))) return false;
  return true;
}

function filterContentBlocks(
  content: GenerationContentBlock[],
  filter: {
    type?: GenerationContentBlock["type"] | Array<GenerationContentBlock["type"]>;
    role?: string;
    roles?: string[];
    hasRole?: boolean;
  },
): GenerationContentBlock[] {
  const allowedTypes = filter.type === undefined ? undefined : Array.isArray(filter.type) ? filter.type : [filter.type];
  return content.filter((block) => {
    if (allowedTypes && !allowedTypes.includes(block.type)) return false;
    const rawRole = getRole(block);
    const role = typeof rawRole === "string" && rawRole.length > 0 ? rawRole : undefined;
    if (filter.hasRole === true && !role) return false;
    if (filter.hasRole === false && role !== undefined) return false;
    if (filter.role !== undefined && role !== filter.role) return false;
    if (filter.roles !== undefined && (!role || !filter.roles.includes(role))) return false;
    return true;
  });
}

export function evaluateRuleCondition(condition: GenerationRuleCondition, ctx: RuleEvaluationContext): boolean {
  if ("all" in condition) return condition.all.every((child) => evaluateRuleCondition(child, ctx));
  if ("any" in condition) return condition.any.some((child) => evaluateRuleCondition(child, ctx));
  if ("not" in condition) return !evaluateRuleCondition(condition.not, ctx);
  if ("field" in condition) {
    return matchesValueAssertions(readRuleField(condition.field, ctx), condition, ctx);
  }
  if ("contentCount" in condition) {
    const cc = condition.contentCount;
    const count = filterContentBlocks(ctx.request.content, cc).length;
    if (cc.equals !== undefined && count !== cc.equals) return false;
    if (cc.min !== undefined && count < cc.min) return false;
    if (cc.max !== undefined && count > cc.max) return false;
    return true;
  }
  if ("blockMeta" in condition) {
    const bm = condition.blockMeta;
    const blocks = filterContentBlocks(ctx.request.content, bm);
    if (blocks.length === 0) return bm.absent === true || bm.present === false;
    return blocks.every((block) =>
      matchesValueAssertions(resolveContentBlockMeta(ctx.declaration, block)?.[bm.key], bm, ctx),
    );
  }
  return false;
}

function writeTargetField(targetPath: string, value: unknown, ctx: RuleEvaluationContext, onlyIfUnset: boolean): void {
  const [scope, key, ...rest] = targetPath.split(".");
  if (!key || rest.length > 0) {
    throw new GenerationConfigError(`Unsupported rule target field path: ${targetPath}`);
  }
  if (scope === "parameters") {
    if (key === "operation") throw new GenerationConfigError("Rules cannot target parameters.operation");
    if (!ctx.declaration.allowUnknownParameters && !Object.hasOwn(ctx.declaration.parameters ?? {}, key)) {
      throw new GenerationConfigError(`Unknown rule target: ${targetPath}`);
    }
    if (onlyIfUnset && ctx.request.parameters?.[key] !== undefined) return;
    if (value === undefined) delete ctx.parameters[key];
    else {
      const paramSpec = ctx.declaration.parameters?.[key];
      ctx.parameters[key] = paramSpec
        ? normalizeResolvedValue(`Parameter ${key}`, paramSpec, cloneJson(value))
        : cloneJson(value);
    }
    return;
  }
  if (scope === "meta") {
    const spec = ctx.declaration.meta;
    const metaKey = normalizeMetaKey(key);
    if (spec?.allowUnknown === false && !Object.hasOwn(spec.fields ?? {}, metaKey)) {
      throw new GenerationConfigError(`Unknown rule target: ${targetPath}`);
    }
    if (onlyIfUnset) {
      if (ctx.callerMetaKeys.has(metaKey)) return;
    }
    if (value === undefined) delete ctx.meta[metaKey];
    else {
      const fieldSpec = spec?.fields?.[metaKey];
      ctx.meta[metaKey] = fieldSpec
        ? normalizeResolvedValue(`meta.${metaKey}`, fieldSpec, cloneJson(value))
        : cloneJson(value);
    }
    return;
  }
  throw new GenerationConfigError(`Rule target must start with parameters. or meta.: ${targetPath}`);
}

function interpolateRuleMessage(message: string | undefined, ctx: RuleEvaluationContext, fallback: string): string {
  if (!message) return fallback;
  return message.replace(/\{([a-zA-Z0-9_.]+)\}/g, (_match, path: string) => {
    const value = readRuleField(path, ctx);
    return value === undefined ? "" : String(value);
  });
}

export function evaluateGenerationRules(ctx: RuleEvaluationContext): void {
  for (const rule of ctx.declaration.rules ?? []) {
    if (rule.when && !evaluateRuleCondition(rule.when, ctx)) continue;

    for (const [target, val] of Object.entries(rule.defaults ?? {})) {
      writeTargetField(target, val, ctx, true);
    }
    for (const [target, val] of Object.entries(rule.set ?? {})) {
      writeTargetField(target, val, ctx, false);
    }
    if (rule.forbid && evaluateRuleCondition(rule.forbid, ctx)) {
      throw new GenerationValidationError(
        interpolateRuleMessage(rule.message, ctx, `${ctx.declaration.model} request violated validation rule`),
      );
    }
    if (rule.require && !evaluateRuleCondition(rule.require, ctx)) {
      throw new GenerationValidationError(
        interpolateRuleMessage(rule.message, ctx, `${ctx.declaration.model} request missing required condition`),
      );
    }
  }
}

export function validateGenerationRequest(
  declaration: GenerationModelDeclaration,
  request: GenerateRequest,
  options?: { validators?: Record<string, GenerationCustomValidator> },
): ResolvedGenerationRequest {
  const activeDeclaration = resolveGenerationOperation(declaration, request.parameters);
  const callerMetaKeys = new Set<string>();
  for (const callerMeta of [request.metadata, request.meta, ...request.content.map((block) => block.meta)]) {
    for (const [key, value] of Object.entries(callerMeta ?? {})) {
      if (value !== undefined) callerMetaKeys.add(normalizeMetaKey(key));
    }
  }
  validateGenerationContent(activeDeclaration, request.content);
  const normalizedContent = request.content.map((block, index) => {
    const meta = resolveContentBlockMeta(activeDeclaration, block, index);
    return meta === undefined ? block : { ...block, meta };
  });
  const mergedMeta: Record<string, unknown> = {};
  mergeMetaFields(mergedMeta, { ...request.metadata, ...request.meta });
  const explicitContentMeta: Record<string, unknown> = {};
  for (const [index, block] of request.content.entries()) {
    const normalizedMeta = normalizedContent[index]?.meta;
    for (const [key, value] of Object.entries(block.meta ?? {})) {
      if (value === undefined || normalizedMeta?.[key] === undefined) continue;
      const normalizedKey = normalizeMetaKey(key);
      if (explicitContentMeta[normalizedKey] === undefined) {
        explicitContentMeta[normalizedKey] = normalizedMeta[key];
      }
    }
  }
  const defaultContentMeta: Record<string, unknown> = {};
  for (const [index, block] of normalizedContent.entries()) {
    const callerMeta = request.content[index]?.meta;
    for (const [key, value] of Object.entries(block.meta ?? {})) {
      if (value === undefined || callerMeta?.[key] !== undefined) continue;
      const normalizedKey = normalizeMetaKey(key);
      if (defaultContentMeta[normalizedKey] === undefined) defaultContentMeta[normalizedKey] = value;
    }
  }
  mergeMetaFields(mergedMeta, explicitContentMeta);
  mergeMetaFields(mergedMeta, defaultContentMeta);
  const ctx: RuleEvaluationContext = {
    declaration: activeDeclaration,
    request,
    parameters: resolveGenerationParameters(activeDeclaration, request.parameters, { deferRequired: true }),
    callerMetaKeys,
    meta: resolveGenerationMeta(activeDeclaration, mergedMeta, request.content, request, { deferRequired: true }),
    prompt: mergeTextBlocks(activeDeclaration, request.content),
  };
  evaluateGenerationRules(ctx);

  const resolved: ResolvedGenerationRequest = {
    declaration: cloneJson(activeDeclaration),
    request,
    parameters: resolveGenerationParameters(activeDeclaration, ctx.parameters),
    meta: resolveGenerationMeta(activeDeclaration, ctx.meta, request.content, request),
  };

  for (const validatorRef of activeDeclaration.validators ?? []) {
    const name = typeof validatorRef === "string" ? validatorRef : validatorRef.type;
    const validatorOptions = typeof validatorRef === "string" ? undefined : validatorRef.options;
    const validators = options?.validators;
    const validator = validators && Object.hasOwn(validators, name) ? validators[name] : undefined;
    if (!validator) {
      throw new GenerationConfigError(`Validator ${name} required by ${activeDeclaration.model} is not registered`);
    }
    const maybePromise = validator(resolved, validatorOptions) as unknown;
    if (
      maybePromise !== null &&
      (typeof maybePromise === "object" || typeof maybePromise === "function") &&
      typeof (maybePromise as { then?: unknown }).then === "function"
    ) {
      void (maybePromise as Promise<unknown>).catch(() => undefined);
      throw new GenerationConfigError(`Validator ${name} for ${activeDeclaration.model} must be synchronous`);
    }
  }

  return { ...resolved, request: cloneJson(request) };
}
