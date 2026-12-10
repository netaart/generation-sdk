import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { GenerationConfigError } from "./errors.js";
import {
  GENERATION_MODEL_CATEGORIES,
  GENERATION_PRICING_UNITS,
  type GenerationModelCategory,
  type GenerationModelDeclaration,
  type GenerationModelPricing,
  type GenerationModelSchema,
  type GenerationRuleCondition,
  type PublicGenerationModelDeclaration,
  SUPPORTED_MODEL_SCHEMAS,
} from "./types.js";
import { cloneJson } from "./utils.js";

const CONTENT_BLOCK_TYPES = new Set(["text", "image", "video", "audio", "3d"]);
const SOURCE_TYPES = new Set(["url", "base64"]);
const MERGE_TYPES = new Set(["newline", "space", "concat"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isStringOrStringArray(value: unknown): value is string | string[] {
  return typeof value === "string" || (Array.isArray(value) && value.length > 0 && isStringArray(value));
}

function isValidRegex(pattern: unknown): boolean {
  if (typeof pattern !== "string") return false;
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

function isNumericRangeSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.min !== undefined && !isFiniteNumber(value.min)) return false;
  if (value.max !== undefined && !isFiniteNumber(value.max)) return false;
  return value.min === undefined || value.max === undefined || value.min <= value.max;
}

function isIntegerRangePair(value: unknown, requireInteger: boolean): boolean {
  if (!isRecord(value) || !isFiniteNumber(value.min) || !isFiniteNumber(value.max)) return false;
  if (requireInteger && (!Number.isInteger(value.min) || !Number.isInteger(value.max))) return false;
  return value.min <= value.max;
}

function isDimensionsSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.separator !== undefined && value.separator !== "x" && value.separator !== "*") return false;
  if (value.min !== undefined && !isPositiveInteger(value.min)) return false;
  if (value.max !== undefined && !isPositiveInteger(value.max)) return false;
  if (value.multipleOf !== undefined && !isPositiveInteger(value.multipleOf)) return false;
  if (value.allow !== undefined && !isStringArray(value.allow)) return false;
  if (value.pixels !== undefined && !isNumericRangeSpec(value.pixels)) return false;
  if (value.aspectRatio !== undefined && !isNumericRangeSpec(value.aspectRatio)) return false;
  return value.min === undefined || value.max === undefined || value.min <= value.max;
}

function isStringConstraints(value: Record<string, unknown>): boolean {
  return (
    (value.enum === undefined || isStringArray(value.enum)) &&
    (value.pattern === undefined || isValidRegex(value.pattern)) &&
    (value.minLength === undefined || isNonNegativeInteger(value.minLength)) &&
    (value.maxLength === undefined || isNonNegativeInteger(value.maxLength)) &&
    (value.minLength === undefined || value.maxLength === undefined || value.minLength <= value.maxLength) &&
    (value.maxBytes === undefined || isPositiveInteger(value.maxBytes)) &&
    (value.trim === undefined || typeof value.trim === "boolean") &&
    (value.nonEmpty === undefined || typeof value.nonEmpty === "boolean")
  );
}

function isObjectProperties(value: Record<string, unknown>): boolean {
  const { properties, required, allowUnknown = properties === undefined } = value;
  return (
    (properties === undefined || isParameters(properties)) &&
    typeof allowUnknown === "boolean" &&
    (required === undefined ||
      (isStringArray(required) && (allowUnknown || required.every((key) => Object.hasOwn(properties ?? {}, key)))))
  );
}

function isArrayItemSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "string") return isStringConstraints(value);
  if (value.type === "integer" || value.type === "number") {
    const checkNum = value.type === "integer" ? Number.isInteger : isFiniteNumber;
    return (
      (value.min === undefined || checkNum(value.min)) &&
      (value.max === undefined || checkNum(value.max)) &&
      (value.min === undefined || value.max === undefined || (value.min as number) <= (value.max as number)) &&
      (value.multipleOf === undefined || isPositiveNumber(value.multipleOf))
    );
  }
  if (value.type === "object") return isObjectProperties(value);
  return false;
}

export function isParameterSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.optional !== undefined && typeof value.optional !== "boolean") return false;
  if (value.sdkOnly !== undefined && typeof value.sdkOnly !== "boolean") return false;
  if (value.description !== undefined && typeof value.description !== "string") return false;

  if (value.type === "object") {
    return (value.default === undefined || isRecord(value.default)) && isObjectProperties(value);
  }
  if (value.type === "array") {
    return (
      isArrayItemSpec(value.items) &&
      (value.min === undefined || isNonNegativeInteger(value.min)) &&
      (value.max === undefined || isNonNegativeInteger(value.max)) &&
      (value.min === undefined || value.max === undefined || value.min <= value.max) &&
      (value.unique === undefined || typeof value.unique === "boolean")
    );
  }
  if (value.type === "string") {
    return (
      (value.default === undefined || typeof value.default === "string") &&
      isStringConstraints(value) &&
      (value.dimensions === undefined || isDimensionsSpec(value.dimensions))
    );
  }
  if (value.type === "number" || value.type === "integer") {
    const requireInt = value.type === "integer";
    const validNum = (n: unknown) => (requireInt ? typeof n === "number" && Number.isInteger(n) : isFiniteNumber(n));
    return (
      (value.default === undefined || validNum(value.default)) &&
      (value.min === undefined || validNum(value.min)) &&
      (value.max === undefined || validNum(value.max)) &&
      (value.min === undefined || value.max === undefined || (value.min as number) <= (value.max as number)) &&
      (value.multipleOf === undefined || isPositiveNumber(value.multipleOf)) &&
      (value.ranges === undefined ||
        (Array.isArray(value.ranges) &&
          value.ranges.length > 0 &&
          value.ranges.every((range) => isIntegerRangePair(range, requireInt)))) &&
      (value.values === undefined || (Array.isArray(value.values) && value.values.every(validNum))) &&
      (value.disallow === undefined || (Array.isArray(value.disallow) && value.disallow.every(validNum)))
    );
  }
  if (value.type === "boolean") {
    return (
      (value.default === undefined || typeof value.default === "boolean") &&
      (value.const === undefined || typeof value.const === "boolean")
    );
  }
  return false;
}

function isParameters(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isParameterSpec);
}

function isUrlConstraintSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.protocols === undefined || (isStringArray(value.protocols) && value.protocols.length > 0)) &&
    (value.allowCredentials === undefined || typeof value.allowCredentials === "boolean")
  );
}

function isBlockMetaSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.fields === undefined || isParameters(value.fields)) &&
    (value.allowUnknown === undefined || typeof value.allowUnknown === "boolean")
  );
}

function isMediaConstraintSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.formats === undefined || isStringArray(value.formats)) &&
    (value.maxBytes === undefined || isPositiveInteger(value.maxBytes)) &&
    (value.width === undefined || isNumericRangeSpec(value.width)) &&
    (value.height === undefined || isNumericRangeSpec(value.height)) &&
    (value.aspectRatio === undefined || isNumericRangeSpec(value.aspectRatio)) &&
    (value.pixels === undefined || isNumericRangeSpec(value.pixels)) &&
    (value.fps === undefined || isNumericRangeSpec(value.fps)) &&
    (value.duration === undefined || isNumericRangeSpec(value.duration)) &&
    (value.totalDuration === undefined || isNumericRangeSpec(value.totalDuration))
  );
}

function isRoleCountSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.min !== undefined && !isNonNegativeInteger(value.min)) return false;
  if (value.max !== undefined && !isNonNegativeInteger(value.max)) return false;
  return value.min === undefined || value.max === undefined || value.min <= value.max;
}

function isTextLengthBounds(value: Record<string, unknown>): boolean {
  return (
    (value.trim === undefined || typeof value.trim === "boolean") &&
    (value.nonEmpty === undefined || typeof value.nonEmpty === "boolean") &&
    (value.minChars === undefined || isNonNegativeInteger(value.minChars)) &&
    (value.maxChars === undefined || isNonNegativeInteger(value.maxChars)) &&
    (value.minChars === undefined || value.maxChars === undefined || value.minChars <= value.maxChars) &&
    (value.minCodePoints === undefined || isNonNegativeInteger(value.minCodePoints)) &&
    (value.maxCodePoints === undefined || isNonNegativeInteger(value.maxCodePoints)) &&
    (value.minCodePoints === undefined ||
      value.maxCodePoints === undefined ||
      value.minCodePoints <= value.maxCodePoints)
  );
}

function isRoleContentSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.required === undefined || typeof value.required === "boolean") &&
    isRoleCountSpec(value) &&
    isTextLengthBounds(value) &&
    (value.sources === undefined ||
      (Array.isArray(value.sources) && value.sources.every((s) => typeof s === "string" && SOURCE_TYPES.has(s)))) &&
    (value.url === undefined || isUrlConstraintSpec(value.url)) &&
    (value.blockMeta === undefined || isBlockMetaSpec(value.blockMeta)) &&
    (value.description === undefined || typeof value.description === "string")
  );
}

function isContentSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.type !== "string" || !CONTENT_BLOCK_TYPES.has(value.type)) return false;
  return (
    (value.required === undefined || typeof value.required === "boolean") &&
    isRoleCountSpec(value) &&
    isTextLengthBounds(value) &&
    (value.sources === undefined ||
      (Array.isArray(value.sources) && value.sources.every((s) => typeof s === "string" && SOURCE_TYPES.has(s)))) &&
    (value.url === undefined || isUrlConstraintSpec(value.url)) &&
    (value.roles === undefined || isStringArray(value.roles)) &&
    (value.roleRequired === undefined || typeof value.roleRequired === "boolean") &&
    (value.roleCounts === undefined ||
      (isRecord(value.roleCounts) && Object.values(value.roleCounts).every(isRoleCountSpec))) &&
    (value.roleSpecs === undefined ||
      (isRecord(value.roleSpecs) && Object.values(value.roleSpecs).every(isRoleContentSpec))) &&
    (value.requires === undefined ||
      (Array.isArray(value.requires) &&
        value.requires.every((item) => typeof item === "string" && CONTENT_BLOCK_TYPES.has(item)))) &&
    (value.media === undefined || isMediaConstraintSpec(value.media)) &&
    (value.blockMeta === undefined || isBlockMetaSpec(value.blockMeta)) &&
    (value.merge === undefined || (typeof value.merge === "string" && MERGE_TYPES.has(value.merge))) &&
    (value.meta === undefined || isRecord(value.meta)) &&
    (value.description === undefined || typeof value.description === "string")
  );
}

function isOutputContentSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.type !== "string" || !CONTENT_BLOCK_TYPES.has(value.type)) return false;
  return (
    (value.optional === undefined || typeof value.optional === "boolean") &&
    isRoleCountSpec(value) &&
    (value.sources === undefined ||
      (Array.isArray(value.sources) && value.sources.every((s) => typeof s === "string" && SOURCE_TYPES.has(s)))) &&
    (value.roles === undefined || isStringArray(value.roles)) &&
    (value.meta === undefined || isStringArray(value.meta) || isParameters(value.meta)) &&
    (value.description === undefined || typeof value.description === "string")
  );
}

function isContentSection(value: unknown): value is GenerationModelDeclaration["content"] {
  if (!isRecord(value) || !Array.isArray(value.input)) return false;
  if (!value.input.every(isContentSpec)) return false;
  if (value.output !== undefined && (!Array.isArray(value.output) || !value.output.every(isOutputContentSpec))) {
    return false;
  }
  if (value.maxMedia !== undefined && !isNonNegativeInteger(value.maxMedia)) return false;
  if (value.minTotal !== undefined && !isNonNegativeInteger(value.minTotal)) return false;
  return true;
}

function isMetaFieldSpec(value: unknown): boolean {
  return isParameterSpec(value);
}

function isMetaTaskVariantSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.description === undefined || typeof value.description === "string") &&
    (value.required === undefined || isStringArray(value.required)) &&
    (value.requiredContent === undefined || isStringArray(value.requiredContent)) &&
    (value.sendTask === undefined || typeof value.sendTask === "boolean")
  );
}

function isMetaSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.fields === undefined ||
      (isRecord(value.fields) && Object.values(value.fields).every((field) => isMetaFieldSpec(field)))) &&
    (value.allowUnknown === undefined || typeof value.allowUnknown === "boolean") &&
    (value.disallowBlockMeta === undefined || typeof value.disallowBlockMeta === "boolean") &&
    (value.taskField === undefined || typeof value.taskField === "string") &&
    (value.taskVariants === undefined ||
      (isRecord(value.taskVariants) &&
        Object.values(value.taskVariants).every((variant) => isMetaTaskVariantSpec(variant))))
  );
}

export function isRuleCondition(value: unknown): value is GenerationRuleCondition {
  if (!isRecord(value)) return false;
  if ("all" in value) {
    return Array.isArray(value.all) && value.all.length > 0 && value.all.every(isRuleCondition);
  }
  if ("any" in value) {
    return Array.isArray(value.any) && value.any.length > 0 && value.any.every(isRuleCondition);
  }
  if ("not" in value) {
    return isRuleCondition(value.not);
  }
  if ("field" in value) {
    return (
      typeof value.field === "string" &&
      value.field.trim().length > 0 &&
      (value.in === undefined || Array.isArray(value.in)) &&
      (value.notIn === undefined || Array.isArray(value.notIn)) &&
      (value.present === undefined || typeof value.present === "boolean") &&
      (value.absent === undefined || typeof value.absent === "boolean") &&
      (value.nonEmpty === undefined || typeof value.nonEmpty === "boolean") &&
      (value.min === undefined || isFiniteNumber(value.min)) &&
      (value.max === undefined || isFiniteNumber(value.max)) &&
      (value.equalsField === undefined || typeof value.equalsField === "string")
    );
  }
  if ("contentCount" in value) {
    const cc = value.contentCount;
    if (!isRecord(cc)) return false;
    const validType =
      cc.type === undefined ||
      (typeof cc.type === "string" && CONTENT_BLOCK_TYPES.has(cc.type)) ||
      (Array.isArray(cc.type) && cc.type.every((t) => typeof t === "string" && CONTENT_BLOCK_TYPES.has(t)));
    return (
      validType &&
      (cc.role === undefined || typeof cc.role === "string") &&
      (cc.roles === undefined || isStringArray(cc.roles)) &&
      (cc.hasRole === undefined || typeof cc.hasRole === "boolean") &&
      (cc.min === undefined || isNonNegativeInteger(cc.min)) &&
      (cc.max === undefined || isNonNegativeInteger(cc.max)) &&
      (cc.equals === undefined || isNonNegativeInteger(cc.equals))
    );
  }
  if ("blockMeta" in value) {
    const bm = value.blockMeta;
    if (!isRecord(bm) || typeof bm.key !== "string" || !bm.key.trim()) return false;
    return (
      (bm.type === undefined || (typeof bm.type === "string" && CONTENT_BLOCK_TYPES.has(bm.type))) &&
      (bm.role === undefined || typeof bm.role === "string") &&
      (bm.roles === undefined || isStringArray(bm.roles)) &&
      (bm.present === undefined || typeof bm.present === "boolean") &&
      (bm.absent === undefined || typeof bm.absent === "boolean") &&
      (bm.nonEmpty === undefined || typeof bm.nonEmpty === "boolean") &&
      (bm.equalsField === undefined || typeof bm.equalsField === "string")
    );
  }
  return false;
}

function isRuleSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const hasAction =
    value.require !== undefined ||
    value.forbid !== undefined ||
    value.defaults !== undefined ||
    value.set !== undefined;
  return (
    hasAction &&
    (value.when === undefined || isRuleCondition(value.when)) &&
    (value.require === undefined || isRuleCondition(value.require)) &&
    (value.forbid === undefined || isRuleCondition(value.forbid)) &&
    (value.defaults === undefined || isRecord(value.defaults)) &&
    (value.set === undefined || isRecord(value.set)) &&
    (value.message === undefined || typeof value.message === "string")
  );
}

function isValidatorRef(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!isRecord(value)) return false;
  return (
    typeof value.type === "string" &&
    value.type.trim().length > 0 &&
    (value.options === undefined || isRecord(value.options))
  );
}

function isHttpRequestSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.path === "string" &&
    value.path.trim().length > 0 &&
    (value.method === undefined || ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(value.method))) &&
    (value.query === undefined || isRecord(value.query)) &&
    (value.headers === undefined ||
      (isRecord(value.headers) && Object.values(value.headers).every((h) => typeof h === "string"))) &&
    (value.encoding === undefined || value.encoding === "json" || value.encoding === "multipart") &&
    (value.timeoutMs === undefined || isPositiveInteger(value.timeoutMs)) &&
    (value.timeoutParam === undefined || typeof value.timeoutParam === "string")
  );
}

function isOutputBlockExtractorSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.forEach !== undefined) {
    return (
      typeof value.forEach === "string" &&
      value.forEach.trim().length > 0 &&
      Array.isArray(value.extract) &&
      value.extract.length > 0 &&
      value.extract.every(isOutputBlockExtractorSpec)
    );
  }
  if (typeof value.type !== "string" || !CONTENT_BLOCK_TYPES.has(value.type)) return false;
  return (
    (value.type === "text"
      ? value.text !== undefined || value.json !== undefined
      : value.url !== undefined || value.base64 !== undefined) &&
    (value.url === undefined || isStringOrStringArray(value.url)) &&
    (value.base64 === undefined || isStringOrStringArray(value.base64)) &&
    (value.mediaType === undefined || isStringOrStringArray(value.mediaType)) &&
    (value.text === undefined || isStringOrStringArray(value.text)) &&
    (value.json === undefined || isStringOrStringArray(value.json)) &&
    (value.optional === undefined || typeof value.optional === "boolean") &&
    (value.required === undefined || typeof value.required === "boolean") &&
    (value.meta === undefined || isRecord(value.meta))
  );
}

function isPollTimingSpec(value: unknown, allowNull: boolean): boolean {
  if (allowNull && value === null) return true;
  if (isPositiveNumber(value)) return true;
  return (
    isRecord(value) && typeof value.param === "string" && value.param.length > 0 && isPositiveNumber(value.default)
  );
}

function isResponseCheckSpec(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.format === undefined || value.format === "json" || value.format === "binary" || value.format === "auto") &&
    (value.expect === undefined || isRuleCondition(value.expect)) &&
    (value.errorMessage === undefined || isStringOrStringArray(value.errorMessage)) &&
    (value.noOutputMessage === undefined || typeof value.noOutputMessage === "string")
  );
}

function isTransientErrorsSpec(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.retryStatuses === undefined ||
      (Array.isArray(value.retryStatuses) && value.retryStatuses.every(isFiniteNumber))) &&
    (value.retryTransport === undefined || typeof value.retryTransport === "boolean") &&
    (value.maxConsecutive === undefined || isNonNegativeInteger(value.maxConsecutive))
  );
}

function isAdapterSpec(value: unknown): value is GenerationModelDeclaration["adapter"] {
  if (!isRecord(value) || typeof value.type !== "string" || !value.type.trim()) return false;
  if (value.type !== "http.request" && value.type !== "http.poll") return true;
  if (
    !Array.isArray(value.output) ||
    !value.output.length ||
    !value.output.every(isOutputBlockExtractorSpec) ||
    (value.response !== undefined && !isResponseCheckSpec(value.response)) ||
    (value.retryable !== undefined && typeof value.retryable !== "boolean")
  ) {
    return false;
  }
  if (value.type === "http.request") return isHttpRequestSpec(value.request);

  const poll = value.poll;
  return (
    isHttpRequestSpec(value.submit) &&
    isStringOrStringArray(value.taskId) &&
    (value.allowImmediateOutput === undefined || typeof value.allowImmediateOutput === "boolean") &&
    (value.missingTaskIdMessage === undefined || typeof value.missingTaskIdMessage === "string") &&
    isRecord(poll) &&
    typeof poll.path === "string" &&
    poll.path.trim().length > 0 &&
    (poll.method === undefined || poll.method === "GET" || poll.method === "POST") &&
    (poll.query === undefined || isRecord(poll.query)) &&
    (poll.headers === undefined || isStringRecord(poll.headers)) &&
    (poll.timeoutMs === undefined || isPositiveNumber(poll.timeoutMs)) &&
    (poll.response === undefined || isResponseCheckSpec(poll.response)) &&
    (poll.intervalSec === undefined || isPollTimingSpec(poll.intervalSec, false)) &&
    (poll.maxWaitSec === undefined || isPollTimingSpec(poll.maxWaitSec, true)) &&
    (poll.errorMessage === undefined || isStringOrStringArray(poll.errorMessage)) &&
    (poll.transientErrors === undefined || isTransientErrorsSpec(poll.transientErrors)) &&
    isRecord(poll.status) &&
    isStringOrStringArray(poll.status.path) &&
    (poll.status.succeeded === undefined || isStringArray(poll.status.succeeded)) &&
    (poll.status.failed === undefined || isStringArray(poll.status.failed)) &&
    (poll.status.pending === undefined || isStringArray(poll.status.pending)) &&
    (poll.status.unknownMessage === undefined || typeof poll.status.unknownMessage === "string")
  );
}

function isDecisionExample(value: unknown, modelRequired: boolean): boolean {
  if (!isRecord(value) || !isRecord(value.request)) return false;
  const model = value.request.model;
  return (
    (value.title === undefined || typeof value.title === "string") &&
    (typeof model === "string" || (!modelRequired && model === undefined)) &&
    "state" in value.request &&
    isRecord(value.request.questions)
  );
}

function isGenerationModelSchema(value: unknown): value is GenerationModelSchema {
  return typeof value === "string" && (SUPPORTED_MODEL_SCHEMAS as readonly string[]).includes(value);
}

function isGenerationModelCategory(value: unknown): value is GenerationModelCategory {
  return typeof value === "string" && (GENERATION_MODEL_CATEGORIES as readonly string[]).includes(value);
}

function isGenerationModelPricing(value: unknown): value is GenerationModelPricing {
  if (!isRecord(value)) return false;
  if (typeof value.unit !== "string" || !(GENERATION_PRICING_UNITS as readonly string[]).includes(value.unit))
    return false;
  if (value.note !== undefined && typeof value.note !== "string") return false;

  if (value.amount !== undefined) {
    if (value.min !== undefined || value.max !== undefined) return false;
    return isFiniteNonNegative(value.amount);
  }
  return isFiniteNonNegative(value.min) && isFiniteNonNegative(value.max) && value.min <= value.max;
}

function isOperationSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.title === undefined || typeof value.title === "string") &&
    (value.description === undefined || typeof value.description === "string") &&
    (value.content === undefined || isContentSection(value.content)) &&
    (value.parameters === undefined || isParameters(value.parameters)) &&
    (value.meta === undefined || isMetaSpec(value.meta)) &&
    (value.rules === undefined || (Array.isArray(value.rules) && value.rules.every(isRuleSpec))) &&
    (value.validators === undefined || (Array.isArray(value.validators) && value.validators.every(isValidatorRef))) &&
    (value.adapter === undefined || isRecord(value.adapter))
  );
}

function contentTypes(content: { input: unknown[] } | undefined): unknown[] {
  return (content?.input ?? []).map((input) => (isRecord(input) ? input.type : undefined));
}

// 参数 operation 的 enum 按顺序列出全部功能，并且请求总是会选中一个功能；功能的参数和内容类型不能与模型自己的重复。
function hasSelectableOperations({
  operations,
  parameters = {},
  content,
  adapter,
}: PublicGenerationModelDeclaration & { adapter?: GenerationModelDeclaration["adapter"] }): boolean {
  if (!operations) return true;
  const names = Object.keys(operations);
  const selector = parameters.operation;
  const modelTypes = new Set(contentTypes(content));
  return (
    names.length > 0 &&
    selector?.type === "string" &&
    (selector.optional !== true || selector.default !== undefined) &&
    Array.isArray(selector.enum) &&
    selector.enum.length === names.length &&
    names.every((name, index) => selector.enum?.[index] === name) &&
    Object.values(operations).every(
      (operation) =>
        Object.keys(operation.parameters ?? {}).every((key) => !Object.hasOwn(parameters, key)) &&
        contentTypes(operation.content).every((type) => !modelTypes.has(type)) &&
        (!adapter || !operation.adapter || isAdapterSpec({ ...adapter, ...operation.adapter })),
    )
  );
}

function hasCommonDeclarationFields(
  value: unknown,
  requireAdapter: boolean,
): value is GenerationModelDeclaration | PublicGenerationModelDeclaration {
  if (!isRecord(value)) return false;
  const adapter = value.adapter;
  const content = value.content;
  const parameters = value.parameters;
  const operations = value.operations;
  const meta = value.meta;
  const rules = value.rules;
  const validators = value.validators;
  const examples = value.examples;
  const systemOneExamples = value.systemOneExamples;
  const decisionsExamples = value.decisionsExamples;
  return (
    isGenerationModelSchema(value.schema) &&
    typeof value.model === "string" &&
    value.model.trim().length > 0 &&
    (value.title === undefined || typeof value.title === "string") &&
    (value.description === undefined || typeof value.description === "string") &&
    (value.category === undefined || isGenerationModelCategory(value.category)) &&
    (value.pricing === undefined || isGenerationModelPricing(value.pricing)) &&
    (value.hidden === undefined || typeof value.hidden === "boolean") &&
    (value.allowUnknownParameters === undefined || typeof value.allowUnknownParameters === "boolean") &&
    (requireAdapter ? isAdapterSpec(adapter) : adapter === undefined || isAdapterSpec(adapter)) &&
    isContentSection(content) &&
    (parameters === undefined || isParameters(parameters)) &&
    (operations === undefined || (isRecord(operations) && Object.values(operations).every(isOperationSpec))) &&
    (meta === undefined || isMetaSpec(meta)) &&
    (rules === undefined || (Array.isArray(rules) && rules.every(isRuleSpec))) &&
    (validators === undefined || (Array.isArray(validators) && validators.every(isValidatorRef))) &&
    (examples === undefined || Array.isArray(examples)) &&
    (systemOneExamples === undefined ||
      (Array.isArray(systemOneExamples) && systemOneExamples.every((example) => isDecisionExample(example, false)))) &&
    (decisionsExamples === undefined ||
      (Array.isArray(decisionsExamples) && decisionsExamples.every((example) => isDecisionExample(example, true))))
  );
}

export function isGenerationModelDeclaration(value: unknown): value is GenerationModelDeclaration {
  return hasCommonDeclarationFields(value, true) && hasSelectableOperations(value as GenerationModelDeclaration);
}

export function isPublicGenerationModelDeclaration(value: unknown): value is PublicGenerationModelDeclaration {
  return hasCommonDeclarationFields(value, false) && hasSelectableOperations(value as PublicGenerationModelDeclaration);
}

export function parseGenerationModelDeclaration(rawText: string, filePath = "model.yaml"): GenerationModelDeclaration {
  const parsed = filePath.toLowerCase().endsWith(".json") ? JSON.parse(rawText) : parseYaml(rawText);
  if (!isGenerationModelDeclaration(parsed)) throw new GenerationConfigError(`Invalid model declaration: ${filePath}`);
  return parsed;
}

export function stringifyGenerationModelDeclaration(
  declaration: GenerationModelDeclaration,
  options: { format?: "yaml" | "json" } = {},
): string {
  const value = cloneJson(declaration);
  if (options.format === "json") return `${JSON.stringify(value, null, 2)}\n`;
  return stringifyYaml(value, { lineWidth: 120 });
}

export function mergeGenerationModelDeclarations(
  declarations: GenerationModelDeclaration[],
): GenerationModelDeclaration[] {
  const byModel = new Map<string, GenerationModelDeclaration>();
  for (const declaration of declarations) byModel.set(declaration.model, declaration);
  return [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model));
}
