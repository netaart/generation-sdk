import type { OpenRouter, SDKOptions } from "@openrouter/sdk";
import type { RequestOptions as OpenRouterRequestOptions } from "@openrouter/sdk/lib/sdks.js";
import type { DecisionsRequest, DecisionsResponse } from "@openrouter/sdk/models";
import type { CreateApiAlphaDecisionsRequest } from "@openrouter/sdk/models/operations";
import type {
  Questions,
  RequestOptions,
  SystemOneRequest,
  SystemOneResult,
  TypeSafeClient,
  TypeSafeClientConfig,
} from "@typesafe-ai/sdk";

export const MODEL_SCHEMA_V1 = "neta.generation.model.v1" as const;
export const MODEL_SCHEMA_V2 = "neta.generation.model.v2" as const;
export const MODEL_SCHEMA = MODEL_SCHEMA_V1;

export const SUPPORTED_MODEL_SCHEMAS = [MODEL_SCHEMA_V1, MODEL_SCHEMA_V2] as const;

export type GenerationModelSchema = (typeof SUPPORTED_MODEL_SCHEMAS)[number];

export const GENERATION_MODEL_CATEGORIES = ["image", "video", "audio", "3d", "decision"] as const;

export type GenerationModelCategory = (typeof GENERATION_MODEL_CATEGORIES)[number];

export const GENERATION_PRICING_UNITS = ["image", "second", "request", "1m_tokens"] as const;

export type GenerationPricingUnit = (typeof GENERATION_PRICING_UNITS)[number];

/**
 * Display-only unit price for a model catalog. `unit` names what one charge
 * covers; `amount` is the exact unit price, or a `min`/`max` pair when the
 * price depends on request parameters (resolution, duration, quality).
 */
export type GenerationModelPricing = {
  unit: GenerationPricingUnit;
  /** Short qualifier shown with the price, e.g. "std-pro". */
  note?: string;
} & ({ amount: number; min?: never; max?: never } | { amount?: never; min: number; max: number });

export type GenerationSource = { type: "url"; url: string } | { type: "base64"; mediaType: string; data: string };

export type GenerationContentBlockMeta = Record<string, unknown>;

export type GenerationContentBlock =
  | { type: "text"; text: string; meta?: GenerationContentBlockMeta }
  | { type: "image"; source: GenerationSource; meta?: GenerationContentBlockMeta }
  | { type: "video"; source: GenerationSource; meta?: GenerationContentBlockMeta }
  | { type: "audio"; source: GenerationSource; meta?: GenerationContentBlockMeta }
  /** A 3D asset file such as a GLB, FBX, OBJ, USDZ, or STL model, or an FBX/BVH motion clip. */
  | { type: "3d"; source: GenerationSource; meta?: GenerationContentBlockMeta };

export type GenerationResult = {
  content: GenerationContentBlock[];
  requestId?: string;
  cost?: number;
};

export type SystemOneResultWithMetadata<Q extends Questions = Questions> = {
  result: SystemOneResult<Q>;
  requestId?: string;
  cost?: number;
};

export type DecisionsResultWithMetadata = {
  result: DecisionsResponse;
  requestId?: string;
  cost?: number;
};

export type GenerationNumericRangeSpec = {
  min?: number;
  max?: number;
};

/**
 * validate() checks maxBytes by computing the byte size from inline base64 text and formats from its declared mediaType.
 * width, height, pixels, aspectRatio, fps, duration and totalDuration describe catalog and provider constraints,
 * as do the size and format of remote media. Validation neither downloads URLs nor decodes media streams.
 */
export type GenerationMediaConstraintSpec = {
  formats?: string[];
  maxBytes?: number;
  width?: GenerationNumericRangeSpec;
  height?: GenerationNumericRangeSpec;
  aspectRatio?: GenerationNumericRangeSpec;
  pixels?: GenerationNumericRangeSpec;
  fps?: GenerationNumericRangeSpec;
  duration?: GenerationNumericRangeSpec;
  totalDuration?: GenerationNumericRangeSpec;
};

export type GenerationUrlConstraintSpec = {
  protocols?: string[];
  allowCredentials?: boolean;
};

export type GenerationBlockMetaSpec = {
  fields?: Record<string, GenerationParameterSpec>;
  allowUnknown?: boolean;
};

export type GenerationRoleCountSpec = {
  min?: number;
  max?: number;
};

export type GenerationRoleContentSpec = {
  required?: boolean;
  min?: number;
  max?: number;
  sources?: Array<GenerationSource["type"]>;
  url?: GenerationUrlConstraintSpec;
  trim?: boolean;
  nonEmpty?: boolean;
  minChars?: number;
  maxChars?: number;
  minCodePoints?: number;
  maxCodePoints?: number;
  blockMeta?: GenerationBlockMetaSpec;
  description?: string;
};

export type GenerationContentSpec = {
  type: GenerationContentBlock["type"];
  required?: boolean;
  min?: number;
  max?: number;
  sources?: Array<GenerationSource["type"]>;
  url?: GenerationUrlConstraintSpec;
  roles?: string[];
  roleRequired?: boolean;
  roleCounts?: Record<string, GenerationRoleCountSpec>;
  roleSpecs?: Record<string, GenerationRoleContentSpec>;
  /** Require at least one block of any listed content type when this content type is present. */
  requires?: Array<GenerationContentBlock["type"]>;
  media?: GenerationMediaConstraintSpec;
  blockMeta?: GenerationBlockMetaSpec;
  merge?: "newline" | "space" | "concat";
  trim?: boolean;
  nonEmpty?: boolean;
  /** Minimum length of each text block, counted in UTF-16 code units (JavaScript `String.length`). */
  minChars?: number;
  /** Maximum length of each text block, counted in UTF-16 code units (JavaScript `String.length`). */
  maxChars?: number;
  /** Minimum length of each text block, counted in Unicode code points. */
  minCodePoints?: number;
  /** Maximum length of each text block, counted in Unicode code points. */
  maxCodePoints?: number;
  meta?: Record<string, unknown>;
  description?: string;
};

export type GenerationOutputContentSpec = {
  type: GenerationContentBlock["type"];
  optional?: boolean;
  min?: number;
  max?: number;
  sources?: Array<GenerationSource["type"]>;
  roles?: string[];
  meta?: string[] | Record<string, GenerationParameterSpec>;
  description?: string;
};

export type GenerationDimensionsSpec = {
  separator?: "x" | "*";
  min?: number;
  max?: number;
  multipleOf?: number;
  /** Additional literal tokens accepted alongside WIDTHxHEIGHT, such as "auto" or "1K". */
  allow?: string[];
  pixels?: GenerationNumericRangeSpec;
  aspectRatio?: GenerationNumericRangeSpec;
};

export type GenerationParameterSpec =
  | {
      type: "string";
      optional?: boolean;
      default?: string;
      enum?: string[];
      pattern?: string;
      minLength?: number;
      maxLength?: number;
      maxBytes?: number;
      trim?: boolean;
      nonEmpty?: boolean;
      dimensions?: GenerationDimensionsSpec;
      sdkOnly?: boolean;
      description?: string;
      examples?: string[];
    }
  | {
      type: "number";
      optional?: boolean;
      default?: number;
      min?: number;
      max?: number;
      /** Values must be whole multiples of this step, for example 0.5. */
      multipleOf?: number;
      ranges?: Array<{ min: number; max: number }>;
      values?: number[];
      disallow?: number[];
      sdkOnly?: boolean;
      description?: string;
      examples?: number[];
    }
  | {
      type: "integer";
      optional?: boolean;
      default?: number;
      min?: number;
      max?: number;
      multipleOf?: number;
      ranges?: Array<{ min: number; max: number }>;
      values?: number[];
      disallow?: number[];
      sdkOnly?: boolean;
      description?: string;
      examples?: number[];
    }
  | {
      type: "boolean";
      optional?: boolean;
      default?: boolean;
      const?: boolean;
      sdkOnly?: boolean;
      description?: string;
      examples?: boolean[];
    }
  | {
      type: "object";
      optional?: boolean;
      default?: Record<string, unknown>;
      properties?: Record<string, GenerationParameterSpec>;
      required?: string[];
      allowUnknown?: boolean;
      sdkOnly?: boolean;
      description?: string;
      examples?: Array<Record<string, unknown>>;
    }
  | {
      type: "array";
      optional?: boolean;
      default?: Array<string | number | Record<string, unknown>>;
      items: GenerationArrayItemSpec;
      /** Minimum item count. */
      min?: number;
      /** Maximum item count. */
      max?: number;
      /** Items must not repeat. */
      unique?: boolean;
      sdkOnly?: boolean;
      description?: string;
      examples?: Array<Array<string | number | Record<string, unknown>>>;
    };

export type GenerationArrayItemSpec =
  | {
      type: "string";
      enum?: string[];
      pattern?: string;
      minLength?: number;
      maxLength?: number;
      maxBytes?: number;
      trim?: boolean;
      nonEmpty?: boolean;
    }
  | { type: "integer"; min?: number; max?: number; multipleOf?: number }
  | { type: "number"; min?: number; max?: number; multipleOf?: number }
  | {
      type: "object";
      properties?: Record<string, GenerationParameterSpec>;
      required?: string[];
      allowUnknown?: boolean;
    };

export type GenerationMetaFieldSpec = GenerationParameterSpec;

export type GenerationMetaTaskVariantSpec = {
  description?: string;
  required?: string[];
  requiredContent?: Array<GenerationContentSpec["type"]>;
  sendTask?: boolean;
};

export type GenerationMetaSpec = {
  fields?: Record<string, GenerationMetaFieldSpec>;
  allowUnknown?: boolean;
  disallowBlockMeta?: boolean;
  taskField?: string;
  taskVariants?: Record<string, GenerationMetaTaskVariantSpec>;
};

export type GenerationFieldConditionSpec = {
  field: string;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
  notIn?: unknown[];
  present?: boolean;
  absent?: boolean;
  nonEmpty?: boolean;
  min?: number;
  max?: number;
  equalsField?: string;
};

export type GenerationContentCountConditionSpec = {
  contentCount: {
    type?: GenerationContentBlock["type"] | Array<GenerationContentBlock["type"]>;
    role?: string;
    roles?: string[];
    hasRole?: boolean;
    min?: number;
    max?: number;
    equals?: number;
  };
};

export type GenerationBlockMetaConditionSpec = {
  blockMeta: {
    type?: GenerationContentBlock["type"];
    role?: string;
    roles?: string[];
    key: string;
    present?: boolean;
    absent?: boolean;
    nonEmpty?: boolean;
    equals?: unknown;
    equalsField?: string;
  };
};

export type GenerationRuleCondition =
  | { all: GenerationRuleCondition[] }
  | { any: GenerationRuleCondition[] }
  | { not: GenerationRuleCondition }
  | GenerationFieldConditionSpec
  | GenerationContentCountConditionSpec
  | GenerationBlockMetaConditionSpec;

export type GenerationRuleSpec = {
  when?: GenerationRuleCondition;
  require?: GenerationRuleCondition;
  forbid?: GenerationRuleCondition;
  /** Fill target fields (`parameters.<key>` or `meta.<key>`) only when the caller did not supply them. */
  defaults?: Record<string, unknown>;
  /** Overwrite target fields (`parameters.<key>` or `meta.<key>`) when `when` matches. */
  set?: Record<string, unknown>;
  message?: string;
};

export type GenerationValidatorRef =
  | string
  | {
      type: string;
      options?: Record<string, unknown>;
    };

export type GenerationOutputBlockExtractorSpec = {
  type?: GenerationContentBlock["type"];
  forEach?: string;
  extract?: GenerationOutputBlockExtractorSpec[];
  url?: string | string[];
  base64?: string | string[];
  mediaType?: string | string[];
  text?: string | string[];
  json?: string | string[];
  trimCheck?: boolean;
  optional?: boolean;
  required?: boolean;
  missingMessage?: string;
  meta?: Record<string, unknown>;
};

export type GenerationHttpRequestSpec = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  encoding?: "json" | "multipart";
  body?: unknown;
  timeoutMs?: number;
  timeoutParam?: string;
  redirect?: RequestRedirect;
};

export type GenerationHttpResponseCheckSpec = {
  format?: "json" | "binary" | "auto";
  expect?: GenerationRuleCondition;
  errorMessage?: string | string[];
  noOutputMessage?: string;
};

export type GenerationHttpPollSpec = {
  method?: "GET" | "POST";
  path: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  response?: GenerationHttpResponseCheckSpec;
  intervalSec?: number | { param: string; default: number };
  maxWaitSec?: number | null | { param: string; default: number };
  transientErrors?: {
    retryStatuses?: number[];
    retryTransport?: boolean;
    maxConsecutive?: number;
  };
  status: {
    path: string | string[];
    succeeded?: string[];
    failed?: string[];
    pending?: string[];
    unknownMessage?: string;
  };
  errorMessage?: string | string[];
};

export type GenerationHttpRequestAdapterConfig = {
  type: "http.request";
  upstreamModel?: string;
  routingModel?: string;
  retryable?: boolean;
  request: GenerationHttpRequestSpec;
  response?: GenerationHttpResponseCheckSpec;
  output: GenerationOutputBlockExtractorSpec[];
};

export type GenerationHttpPollAdapterConfig = {
  type: "http.poll";
  upstreamModel?: string;
  routingModel?: string;
  retryable?: boolean;
  allowImmediateOutput?: boolean;
  submit: GenerationHttpRequestSpec;
  taskId: string | string[];
  missingTaskIdMessage?: string;
  poll: GenerationHttpPollSpec;
  response?: GenerationHttpResponseCheckSpec;
  output: GenerationOutputBlockExtractorSpec[];
};

/** One function of a model: the content inputs, parameters, rules, and adapter overrides it adds to the model's own. */
export type GenerationOperationSpec = {
  title?: string;
  description?: string;
  content?: {
    input: GenerationContentSpec[];
    output?: GenerationOutputContentSpec[];
    maxMedia?: number;
    minTotal?: number;
  };
  parameters?: Record<string, GenerationParameterSpec>;
  meta?: GenerationMetaSpec;
  rules?: GenerationRuleSpec[];
  validators?: GenerationValidatorRef[];
  adapter?: Record<string, unknown>;
};

export type GenerationModelDeclaration = {
  schema: GenerationModelSchema;
  model: string;
  title?: string;
  /** Product catalog class. */
  category?: GenerationModelCategory;
  /** Display-only unit price in USD, maintained per deployment. */
  pricing?: GenerationModelPricing;
  description?: string;
  /** Hide from default discovery while keeping exact-ID lookup and runtime use available. */
  hidden?: boolean;
  allowUnknownParameters?: boolean;
  adapter: {
    type: string;
  } & Record<string, unknown>;
  content: {
    input: GenerationContentSpec[];
    output?: GenerationOutputContentSpec[];
    maxMedia?: number;
    minTotal?: number;
  };
  parameters?: Record<string, GenerationParameterSpec>;
  /**
   * Functions of the model, selected by the string parameter `operation`, whose `enum` lists these keys. A request uses
   * the model's content inputs and parameters plus those of the selected operation.
   */
  operations?: Record<string, GenerationOperationSpec>;
  meta?: GenerationMetaSpec;
  /** Declarative cross-field validation and parameter normalization rules. */
  rules?: GenerationRuleSpec[];
  /** Optional named validator hooks provided by registered plugins. */
  validators?: GenerationValidatorRef[];
  examples?: Array<{
    title?: string;
    request: GenerateRequest;
  }>;
  /** Examples passed directly to systemOne(), using the official TypeSafe request type. */
  systemOneExamples?: Array<{
    title?: string;
    request: SystemOneRequest;
  }>;
  /** Examples passed as decisionsRequest to decisions(), using the official OpenRouter request type. */
  decisionsExamples?: Array<{
    title?: string;
    request: DecisionsRequest;
  }>;
};

export type PublicGenerationModelDeclaration = Omit<GenerationModelDeclaration, "adapter">;

export type GenerateRequest = {
  model: string;
  content: GenerationContentBlock[];
  parameters?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** @deprecated Use meta. */
  metadata?: Record<string, unknown>;
  apiKey?: string;
  baseUrl?: string;
};

export type ResolvedGenerationRequest = {
  declaration: GenerationModelDeclaration;
  request: GenerateRequest;
  parameters: Record<string, unknown>;
  meta: Record<string, unknown>;
};

export type GenerationSourceResolver = (source: GenerationSource) => Promise<string> | string;

export type GenerationDebugEvent =
  | {
      type: "request";
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: unknown;
    }
  | {
      type: "response";
      url: string;
      status: number;
      statusText: string;
      headers: Record<string, string>;
      trace: Record<string, string>;
      elapsedMs: number;
      body?: unknown;
    };

export type GenerationDebugLogger = (event: GenerationDebugEvent) => void;

export type GenerationDebugOptions = {
  enabled?: boolean;
  includeSensitive?: boolean;
  includeResponseBody?: boolean;
  logger?: GenerationDebugLogger;
};

export type GenerationDebugConfig = GenerationDebugOptions & {
  enabled: boolean;
  includeSensitive: boolean;
  includeResponseBody: boolean;
  logger: GenerationDebugLogger;
};

/** A task the provider accepted and will finish later. */
export type GenerationSubmission = {
  taskId: string;
};

export type GenerationAdapterContext = {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  resolveSource: GenerationSourceResolver;
  /**
   * Reports a task as soon as the provider accepts it. An adapter reports before it waits for the
   * result, and the awaited return value settles before any further request is made.
   */
  onSubmitted?: (submission: GenerationSubmission) => void | Promise<void>;
};

export type GenerationAdapterInput = ResolvedGenerationRequest & {
  context: GenerationAdapterContext;
};

export type GenerationResumeInput = GenerationAdapterInput & GenerationSubmission;

export type GenerationAdapter = ((input: GenerationAdapterInput) => Promise<GenerationContentBlock[]>) & {
  validate?: (input: ResolvedGenerationRequest) => void;
  /** Waits for a reported submission without submitting the request again. */
  resume?: (input: GenerationResumeInput) => Promise<GenerationContentBlock[]>;
};

export type GenerateOptions = {
  /** Receives each task the provider accepts for the request. */
  onSubmitted?: GenerationAdapterContext["onSubmitted"];
  /** Waits for an earlier submission instead of submitting the request again. */
  resume?: GenerationSubmission;
};

export type GenerationCustomValidator = (input: ResolvedGenerationRequest, options?: Record<string, unknown>) => void;

export type GenerationAdapterPreset = (
  adapterConfig: Record<string, unknown>,
  declaration: GenerationModelDeclaration,
) => GenerationHttpRequestAdapterConfig | GenerationHttpPollAdapterConfig;

export type GenerationPlugin = {
  name: string;
  adapters?: Record<string, GenerationAdapter>;
  presets?: Record<string, GenerationAdapterPreset>;
  validators?: Record<string, GenerationCustomValidator>;
  sourceResolver?: GenerationSourceResolver;
};

export type CreateGenerationClientOptions = {
  apiKey?: string;
  baseUrl?: string;
  models?: GenerationModelDeclaration[];
  includeBuiltinModels?: boolean;
  fetch?: typeof fetch;
  sourceResolver?: GenerationSourceResolver;
  adapters?: Record<string, GenerationAdapter>;
  plugins?: GenerationPlugin[];
  debug?: boolean | GenerationDebugOptions;
  /** Official TypeSafe SDK settings. Uses apiKey and fetch from this generation client. */
  systemOne?: Omit<TypeSafeClientConfig, "apiKey" | "fetch">;
  /** Official OpenRouter SDK settings for decisions(). Uses apiKey and fetch from this generation client; serverURL is the Decisions API root and defaults to `${baseUrl}/openrouter`. */
  decisions?: Omit<SDKOptions, "apiKey" | "httpClient" | "server">;
};

export type GenerationClient = {
  /** Evaluates state and typed questions with the official TypeSafe SDK. */
  systemOne: TypeSafeClient["systemOne"];
  /** Evaluates state and questions with the official OpenRouter SDK's Decisions API. */
  decisions: OpenRouter["alpha"]["decisions"]["create"];
  /** Validates the request and sends it to the model adapter. */
  generate(request: GenerateRequest, options?: GenerateOptions): Promise<GenerationContentBlock[]>;
  /** Resolves model defaults and all available validation rules without requiring an API key or making a network request. */
  validate(request: GenerateRequest): ResolvedGenerationRequest;
  /** Returns cloned, machine-readable declarations for every available model. */
  listModels(): GenerationModelDeclaration[];
  /** Returns a cloned model declaration, including content constraints and request examples, or null when unavailable. */
  getModel(model: string): GenerationModelDeclaration | null;
  /** Serializes one available model declaration for agents and external tools. */
  stringifyModelConfig(model: string, options?: { format?: "yaml" | "json" }): string;
  /** Writes one available model declaration to a YAML file. */
  exportModelConfig(model: string, filePath: string): Promise<void>;
  /** Writes every available model declaration to a directory as YAML files. */
  exportModelConfigs(directory: string): Promise<void>;
};

export type GenerationClientWithResult = GenerationClient & {
  /** 返回官方答案及响应中提供的费用和请求标识。 */
  systemOneResult<const Q extends Questions>(
    request: SystemOneRequest<Q>,
    options?: RequestOptions,
  ): Promise<SystemOneResultWithMetadata<Q>>;
  /** 返回官方 Decisions 答案及响应中提供的费用和请求标识。 */
  decisionsResult(
    request: CreateApiAlphaDecisionsRequest,
    options?: OpenRouterRequestOptions,
  ): Promise<DecisionsResultWithMetadata>;
  /** Generates content and returns observed request metadata such as requestId and cost when available. */
  generateResult(request: GenerateRequest, options?: GenerateOptions): Promise<GenerationResult>;
};
