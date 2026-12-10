import {
  GenerationError,
  GenerationProviderError,
  GenerationTimeoutError,
  GenerationTransportError,
} from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import { taskPollTicks } from "../task-poll.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationAdapterPreset,
  GenerationContentBlock,
  GenerationHttpPollAdapterConfig,
  GenerationHttpRequestAdapterConfig,
  GenerationHttpRequestSpec,
  GenerationHttpResponseCheckSpec,
} from "../types.js";
import { compactObject } from "../utils.js";
import { evaluateRuleCondition } from "../validation.js";
import { extractOutputBlocks, resolveCandidateString } from "./output.js";
import { buildProtocolScope, evaluateTemplate, interpolateUrlPath, isRecord, type ProtocolScope } from "./template.js";

const DEFAULT_HTTP_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_HTTP_TIMEOUT_MS = 1_860_000;
const DEFAULT_POLL_INTERVAL_SEC = 2;
const DEFAULT_MAX_WAIT_SEC = 600;
const DEFAULT_SUCCEEDED_STATUSES = ["succeeded", "success", "succeed", "completed", "finished"];
const DEFAULT_FAILED_STATUSES = ["failed", "failure", "fail", "error", "cancelled", "canceled", "expired", "rejected"];

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

function buildUrlWithQuery(baseUrl: string, spec: GenerationHttpRequestSpec, scope: ProtocolScope): string {
  const path = interpolateUrlPath(spec.path, scope);
  const fullUrl = joinUrl(baseUrl, path);
  if (!spec.query) return fullUrl;
  const evaluatedQuery = evaluateTemplate(spec.query, scope);
  if (!isRecord(evaluatedQuery) || Object.keys(evaluatedQuery).length === 0) return fullUrl;
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(evaluatedQuery)) {
    if (v !== undefined && v !== null) search.set(k, String(v));
  }
  const qs = search.toString();
  if (!qs) return fullUrl;
  return `${fullUrl}${fullUrl.includes("?") ? "&" : "?"}${qs}`;
}

function resolveTimeoutMs(
  spec: { timeoutMs?: number; timeoutParam?: string },
  scope: ProtocolScope,
  fallback: number,
): number {
  if (spec.timeoutParam) {
    const paramVal = scope.allParameters[spec.timeoutParam];
    if (typeof paramVal === "number" && Number.isFinite(paramVal) && paramVal > 0) {
      return Math.round(paramVal * 1000);
    }
  }
  return spec.timeoutMs ?? fallback;
}

function buildRequestInit(
  spec: GenerationHttpRequestSpec,
  scope: ProtocolScope,
  apiKey: string,
): {
  init: RequestInit;
  evaluatedBody: unknown;
} {
  const method = spec.method ?? "POST";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    ...spec.headers,
  };

  let body: BodyInit | undefined;
  let evaluatedBody: unknown;
  if (spec.body !== undefined && method !== "GET") {
    evaluatedBody = evaluateTemplate(spec.body, scope);
    if (spec.encoding === "multipart") {
      const form = new FormData();
      if (isRecord(evaluatedBody)) {
        const appendValue = (key: string, val: unknown, multiple: boolean) => {
          if (val === undefined || val === null) return;
          if (val instanceof Blob) {
            if (multiple) form.append(key, val);
            else form.set(key, val);
          } else if (isRecord(val) && typeof val.$base64 === "string") {
            const mime = typeof val.mediaType === "string" ? val.mediaType : "application/octet-stream";
            const filename = typeof val.filename === "string" ? val.filename : "upload.bin";
            const blob = new Blob([Buffer.from(val.$base64, "base64")], { type: mime });
            if (multiple) form.append(key, blob, filename);
            else form.set(key, blob, filename);
          } else {
            if (multiple) form.append(key, String(val));
            else form.set(key, String(val));
          }
        };
        for (const [key, value] of Object.entries(evaluatedBody)) {
          if (Array.isArray(value)) {
            for (const item of value) appendValue(key, item, true);
          } else {
            appendValue(key, value, false);
          }
        }
      }
      body = form;
    } else if (evaluatedBody !== undefined) {
      headers["Content-Type"] ??= "application/json";
      body = JSON.stringify(evaluatedBody);
    }
  }

  const init: RequestInit = {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(spec.redirect ? { redirect: spec.redirect } : {}),
  };
  return { init, evaluatedBody };
}

function wrapNonRetryableError(error: unknown, retryable: boolean | undefined): Error {
  if (retryable !== false) return error instanceof Error ? error : new Error(String(error));
  if (error instanceof GenerationProviderError) {
    const wrapped = new GenerationError(error.message);
    wrapped.cause = error;
    return wrapped;
  }
  return error instanceof Error ? error : new GenerationError(String(error));
}

async function sendDeclarativeHttp(
  input: GenerationAdapterInput,
  spec: GenerationHttpRequestSpec,
  scope: ProtocolScope,
  fallbackTimeoutMs: number,
  retryable: boolean | undefined,
  responseFormat: "json" | "binary" | "auto" = "auto",
): Promise<{ parsed: unknown; headers: Record<string, string>; evaluatedBody: unknown }> {
  const url = buildUrlWithQuery(input.context.baseUrl, spec, scope);
  const { init, evaluatedBody } = buildRequestInit(spec, scope, input.context.apiKey);
  const timeoutMs = resolveTimeoutMs(spec, scope, fallbackTimeoutMs);

  let response: Response;
  try {
    response = await fetchWithTimeout(input.context.fetch, url, init, timeoutMs);
  } catch (error) {
    throw wrapNonRetryableError(error, retryable);
  }

  const headers = headersToRecord(response.headers);
  const contentType = (headers["content-type"] ?? "").toLowerCase();
  const isBinaryResponse =
    response.ok &&
    (responseFormat === "binary" ||
      (responseFormat === "auto" && /^(?:audio|image|video|model)\/|application\/octet-stream/.test(contentType)));

  if (isBinaryResponse) {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      throw wrapNonRetryableError(error, retryable);
    }
    const bytes = Buffer.from(buffer);
    if (bytes.byteLength === 0) {
      throw wrapNonRetryableError(
        new GenerationProviderError(`${input.declaration.model} returned an empty binary body`, {
          status: response.status,
        }),
        retryable,
      );
    }
    const mediaType = contentType.split(";")[0]?.trim() || "application/octet-stream";
    return {
      parsed: { base64: bytes.toString("base64"), mediaType, byteLength: bytes.byteLength },
      headers,
      evaluatedBody,
    };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw wrapNonRetryableError(error, retryable);
  }

  let parsed: unknown = {};
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw wrapNonRetryableError(
          new GenerationProviderError(`${input.declaration.model} request failed (HTTP ${response.status})`, {
            status: response.status,
            body: text,
          }),
          retryable,
        );
      }
      throw wrapNonRetryableError(
        new GenerationProviderError(`${input.declaration.model} returned invalid JSON`, {
          status: response.status,
          body: text,
        }),
        retryable,
      );
    }
  }

  if (!response.ok) {
    const errorScope = { ...scope, response: parsed, headers };
    const reason = resolveCandidateString(["error.message", "message", "detail", "fail_reason"], errorScope);
    throw wrapNonRetryableError(
      new GenerationProviderError(`${input.declaration.model} provider request failed${reason ? `: ${reason}` : ""}`, {
        status: response.status,
        body: text,
        ...(isRecord(parsed) ? { details: parsed } : {}),
      }),
      retryable,
    );
  }

  return { parsed, headers, evaluatedBody };
}

function verifyResponseExpectation(
  check: GenerationHttpResponseCheckSpec | undefined,
  scope: ProtocolScope,
  retryable: boolean | undefined,
): void {
  if (!check?.expect) return;
  const ok = evaluateRuleCondition(check.expect, {
    ...scope.ruleContext,
    ...(scope.response !== undefined ? { response: scope.response } : {}),
  });
  if (!ok) {
    const reason = resolveCandidateString(check.errorMessage ?? ["error.message", "message", "fail_reason"], scope);
    throw wrapNonRetryableError(
      new GenerationProviderError(reason ?? `${scope.model} provider response did not satisfy expected contract`, {
        details: compactObject({ taskId: scope.taskId, response: scope.response }),
      }),
      retryable,
    );
  }
}

function resolvePollTiming(
  spec: number | { param: string; default: number } | undefined,
  scope: ProtocolScope,
  fallback: number,
): number {
  if (typeof spec === "number") return spec;
  if (spec && typeof spec === "object") {
    const val = scope.allParameters[spec.param];
    return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : spec.default;
  }
  return fallback;
}

function resolveMaxWaitMs(
  spec: number | null | { param: string; default: number } | undefined,
  scope: ProtocolScope,
): number | undefined {
  if (spec === null) return undefined;
  return resolvePollTiming(spec, scope, DEFAULT_MAX_WAIT_SEC) * 1000;
}

function isTransientError(
  error: unknown,
  config: NonNullable<GenerationHttpPollAdapterConfig["poll"]["transientErrors"]>,
): boolean {
  if (
    config.retryTransport !== false &&
    (error instanceof GenerationTransportError || error instanceof GenerationTimeoutError)
  ) {
    return true;
  }
  if (error instanceof GenerationProviderError && error.status !== undefined) {
    const retryStatuses = config.retryStatuses ?? [408, 429, 500, 502, 503, 504];
    return retryStatuses.includes(error.status) || (retryStatuses.includes(500) && error.status >= 500);
  }
  return false;
}

export async function executeHttpRequestConfig(
  input: GenerationAdapterInput,
  config: GenerationHttpRequestAdapterConfig,
): Promise<GenerationContentBlock[]> {
  const scope = await buildProtocolScope(input);
  const { parsed, headers } = await sendDeclarativeHttp(
    input,
    config.request,
    scope,
    DEFAULT_HTTP_TIMEOUT_MS,
    config.retryable,
    config.response?.format ?? "auto",
  );
  const responseScope: ProtocolScope = { ...scope, response: parsed, headers };
  verifyResponseExpectation(config.response, responseScope, config.retryable);
  try {
    return extractOutputBlocks(
      config.output,
      responseScope,
      config.response?.noOutputMessage ?? `${input.declaration.model} returned no output`,
    );
  } catch (error) {
    throw wrapNonRetryableError(error, config.retryable);
  }
}

export async function executeHttpPollConfig(
  input: GenerationAdapterInput,
  config: GenerationHttpPollAdapterConfig,
): Promise<GenerationContentBlock[]> {
  const baseScope = await buildProtocolScope(input);
  const {
    parsed: submitted,
    headers: submitHeaders,
    evaluatedBody,
  } = await sendDeclarativeHttp(input, config.submit, baseScope, DEFAULT_POLL_HTTP_TIMEOUT_MS, config.retryable);

  const submitScope: ProtocolScope = {
    ...baseScope,
    response: submitted,
    headers: submitHeaders,
    ...(isRecord(evaluatedBody) ? { submitPayload: evaluatedBody } : {}),
  };
  verifyResponseExpectation(config.response, submitScope, config.retryable);

  const taskId = resolveCandidateString(config.taskId, submitScope);
  if (!taskId) {
    if (config.allowImmediateOutput) {
      return extractOutputBlocks(
        config.output,
        submitScope,
        config.response?.noOutputMessage ?? `${input.declaration.model} returned no output`,
      );
    }
    throw wrapNonRetryableError(
      new GenerationProviderError(
        config.missingTaskIdMessage ?? `${input.declaration.model} provider did not return a task id`,
        { details: { response: submitted } },
      ),
      config.retryable,
    );
  }

  const intervalMs = resolvePollTiming(config.poll.intervalSec, baseScope, DEFAULT_POLL_INTERVAL_SEC) * 1000;
  const maxWaitMs = resolveMaxWaitMs(config.poll.maxWaitSec, baseScope);
  const succeededSet = new Set(
    (config.poll.status.succeeded ?? DEFAULT_SUCCEEDED_STATUSES).map((s) => s.toLowerCase()),
  );
  const failedSet = new Set((config.poll.status.failed ?? DEFAULT_FAILED_STATUSES).map((s) => s.toLowerCase()));
  const pendingSet = config.poll.status.pending
    ? new Set(config.poll.status.pending.map((s) => s.toLowerCase()))
    : undefined;

  const pollRequestSpec: GenerationHttpRequestSpec = {
    method: config.poll.method ?? "GET",
    path: config.poll.path,
    ...(config.poll.query ? { query: config.poll.query } : {}),
    ...(config.poll.headers ? { headers: config.poll.headers } : {}),
    ...(config.poll.body !== undefined ? { body: config.poll.body } : {}),
    ...(config.poll.timeoutMs !== undefined ? { timeoutMs: config.poll.timeoutMs } : {}),
  };

  const pollBaseScope: ProtocolScope = {
    ...baseScope,
    taskId,
    ...(isRecord(evaluatedBody) ? { submitPayload: evaluatedBody } : {}),
  };

  let consecutiveFailures = 0;
  const maxConsecutive = config.poll.transientErrors?.maxConsecutive ?? 0;

  for await (const _ of taskPollTicks(maxWaitMs, intervalMs)) {
    let rawStatus: unknown;
    let pollHeaders: Record<string, string>;
    try {
      const res = await sendDeclarativeHttp(
        input,
        pollRequestSpec,
        pollBaseScope,
        DEFAULT_POLL_HTTP_TIMEOUT_MS,
        config.retryable,
      );
      rawStatus = res.parsed;
      pollHeaders = res.headers;
      consecutiveFailures = 0;
    } catch (error) {
      if (
        config.poll.transientErrors &&
        maxConsecutive > 0 &&
        consecutiveFailures + 1 < maxConsecutive &&
        isTransientError(error, config.poll.transientErrors)
      ) {
        consecutiveFailures += 1;
        continue;
      }
      throw error;
    }

    const pollScope: ProtocolScope = {
      ...pollBaseScope,
      response: rawStatus,
      headers: pollHeaders,
    };
    const rawStatusValue = resolveCandidateString(config.poll.status.path, pollScope) ?? "";
    const normalizedStatus = rawStatusValue.toLowerCase();

    if (succeededSet.has(normalizedStatus)) {
      return extractOutputBlocks(
        config.output,
        pollScope,
        config.response?.noOutputMessage ?? `${input.declaration.model} task succeeded but returned no output`,
      );
    }

    if (failedSet.has(normalizedStatus)) {
      const reason = resolveCandidateString(
        config.poll.errorMessage ?? [
          "data.fail_reason",
          "fail_reason",
          "data.task_status_msg",
          "error.message",
          "data.error.message",
          "task_error.message",
          "message",
        ],
        pollScope,
      );
      throw wrapNonRetryableError(
        new GenerationProviderError(
          `${input.declaration.model} generation ${normalizedStatus}${reason ? `: ${reason}` : ""}`,
          {
            details: compactObject({ taskId, task_id: taskId, message: reason, rawStatus }),
          },
        ),
        config.retryable,
      );
    }

    if (pendingSet && !pendingSet.has(normalizedStatus)) {
      throw wrapNonRetryableError(
        new GenerationProviderError(
          config.poll.status.unknownMessage ??
            `${input.declaration.model} task returned unknown status: ${rawStatusValue || "empty"}`,
          { details: { taskId, task_id: taskId, rawStatus } },
        ),
        config.retryable,
      );
    }
  }

  throw new GenerationTimeoutError(`Timed out waiting for ${input.declaration.model} task`, {
    taskId,
    task_id: taskId,
  });
}

export const httpRequestAdapter: GenerationAdapter = async (input) => {
  return executeHttpRequestConfig(input, input.declaration.adapter as unknown as GenerationHttpRequestAdapterConfig);
};

export const httpPollAdapter: GenerationAdapter = async (input) => {
  return executeHttpPollConfig(input, input.declaration.adapter as unknown as GenerationHttpPollAdapterConfig);
};

export function createAdapterFromPreset(preset: GenerationAdapterPreset): GenerationAdapter {
  return async (input) => {
    const config = preset(input.declaration.adapter, input.declaration);
    if (config.type === "http.request") return executeHttpRequestConfig(input, config);
    return executeHttpPollConfig(input, config);
  };
}
