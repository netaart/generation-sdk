import {
  GenerationError,
  GenerationProviderError,
  GenerationResumeUnsupportedError,
  GenerationTimeoutError,
  GenerationTransportError,
} from "../errors.js";
import { fetchBodyWithTimeout, joinUrl } from "../http.js";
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
  GenerationResumeInput,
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
  const headers: Record<string, string> = { ...spec.headers };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let body: BodyInit | undefined;
  let evaluatedBody: unknown;
  if (spec.body !== undefined && method !== "GET") {
    evaluatedBody = evaluateTemplate(spec.body, scope);
    if (spec.encoding === "multipart") {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "content-type") delete headers[key];
      }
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
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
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

function wrapNonRetryableError(error: unknown, retryable: boolean | undefined): unknown {
  if (retryable === false && error instanceof GenerationProviderError) {
    const wrapped = new GenerationError(error.message);
    wrapped.cause = error;
    return wrapped;
  }
  return error;
}

async function sendDeclarativeHttp(
  input: GenerationAdapterInput,
  spec: GenerationHttpRequestSpec,
  scope: ProtocolScope,
  fallbackTimeoutMs: number,
  responseFormat: "json" | "binary" | "auto" = "auto",
): Promise<{ parsed: unknown; headers: Record<string, string>; evaluatedBody: unknown }> {
  const url = buildUrlWithQuery(input.context.baseUrl, spec, scope);
  const { init, evaluatedBody } = buildRequestInit(spec, scope, input.context.apiKey);
  const timeoutMs = resolveTimeoutMs(spec, scope, fallbackTimeoutMs);

  const { response, body } = await fetchBodyWithTimeout(input.context.fetch, url, init, timeoutMs, responseFormat);
  const headers = headersToRecord(response.headers);
  if (typeof body !== "string") {
    const bytes = Buffer.from(body);
    if (bytes.byteLength === 0) {
      throw new GenerationProviderError(`${input.declaration.model} returned an empty binary body`, {
        status: response.status,
      });
    }
    const mediaType = headers["content-type"]?.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
    return {
      parsed: { base64: bytes.toString("base64"), mediaType, byteLength: bytes.byteLength },
      headers,
      evaluatedBody,
    };
  }

  let parsed: unknown = {};
  if (body.trim().length > 0) {
    try {
      parsed = JSON.parse(body);
    } catch {
      const message = response.ok ? "returned invalid JSON" : `request failed (HTTP ${response.status})`;
      throw new GenerationProviderError(`${input.declaration.model} ${message}`, { status: response.status, body });
    }
  }

  if (!response.ok) {
    const errorScope = { ...scope, response: parsed, headers };
    const reason = resolveCandidateString(["error.message", "message", "detail", "fail_reason"], errorScope);
    const message = `${input.declaration.model} provider request failed${reason ? `: ${reason}` : ""}`;
    throw new GenerationProviderError(message, {
      status: response.status,
      body,
      ...(isRecord(parsed) ? { details: parsed } : {}),
    });
  }

  return { parsed, headers, evaluatedBody };
}

function verifyResponseExpectation(check: GenerationHttpResponseCheckSpec | undefined, scope: ProtocolScope): void {
  if (!check?.expect) return;
  const ok = evaluateRuleCondition(check.expect, {
    ...scope.ruleContext,
    ...(scope.response !== undefined ? { response: scope.response } : {}),
  });
  if (!ok) {
    const reason = resolveCandidateString(check.errorMessage ?? ["error.message", "message", "fail_reason"], scope);
    throw new GenerationProviderError(reason ?? `${scope.model} provider response did not satisfy expected contract`, {
      details: compactObject({ taskId: scope.taskId, response: scope.response }),
    });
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
    if (config.retryStatuses !== undefined) return config.retryStatuses.includes(error.status);
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return false;
}

export async function executeHttpRequestConfig(
  input: GenerationAdapterInput,
  config: GenerationHttpRequestAdapterConfig,
): Promise<GenerationContentBlock[]> {
  try {
    const scope = await buildProtocolScope(input, config);
    const { parsed, headers } = await sendDeclarativeHttp(
      input,
      config.request,
      scope,
      DEFAULT_HTTP_TIMEOUT_MS,
      config.response?.format,
    );
    const responseScope: ProtocolScope = { ...scope, response: parsed, headers };
    verifyResponseExpectation(config.response, responseScope);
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
  try {
    const baseScope = await buildProtocolScope(input, config);
    const { parsed, headers, evaluatedBody } = await sendDeclarativeHttp(
      input,
      config.submit,
      baseScope,
      DEFAULT_POLL_HTTP_TIMEOUT_MS,
      config.response?.format,
    );
    const taskScope = { ...baseScope, ...(isRecord(evaluatedBody) ? { submitPayload: evaluatedBody } : {}) };
    const submitScope: ProtocolScope = { ...taskScope, response: parsed, headers };
    verifyResponseExpectation(config.response, submitScope);

    const taskId = resolveCandidateString(config.taskId, submitScope);
    if (!taskId) {
      if (config.allowImmediateOutput) {
        return extractOutputBlocks(
          config.output,
          submitScope,
          config.response?.noOutputMessage ?? `${input.declaration.model} returned no output`,
        );
      }
      throw new GenerationProviderError(
        config.missingTaskIdMessage ?? `${input.declaration.model} provider did not return a task id`,
        { details: { response: parsed } },
      );
    }

    await input.context.onSubmitted?.({ taskId });
    return await pollForOutput(input, config, { ...taskScope, taskId });
  } catch (error) {
    throw wrapNonRetryableError(error, config.retryable);
  }
}

/** Waits for a task from an earlier submit; poll templates only see the request scope and the task ID. */
export async function resumeHttpPollConfig(
  input: GenerationResumeInput,
  config: GenerationHttpPollAdapterConfig,
): Promise<GenerationContentBlock[]> {
  try {
    const baseScope = await buildProtocolScope(input, config);
    return await pollForOutput(input, config, { ...baseScope, taskId: input.taskId });
  } catch (error) {
    throw wrapNonRetryableError(error, config.retryable);
  }
}

async function pollForOutput(
  input: GenerationAdapterInput,
  config: GenerationHttpPollAdapterConfig,
  pollBaseScope: ProtocolScope,
): Promise<GenerationContentBlock[]> {
  const pollResponseSpec = config.poll.response ?? config.response;
  const { taskId } = pollBaseScope;
  const intervalMs = resolvePollTiming(config.poll.intervalSec, pollBaseScope, DEFAULT_POLL_INTERVAL_SEC) * 1000;
  const maxWaitMs = resolveMaxWaitMs(config.poll.maxWaitSec, pollBaseScope);
  const deadlineMs = maxWaitMs === undefined ? undefined : Date.now() + maxWaitMs;
  const pollTimeoutMs = config.poll.timeoutMs ?? DEFAULT_POLL_HTTP_TIMEOUT_MS;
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
  };

  let consecutiveFailures = 0;
  const maxConsecutive = config.poll.transientErrors?.maxConsecutive ?? 0;

  for await (const _ of taskPollTicks(maxWaitMs, intervalMs)) {
    const remainingMs = deadlineMs === undefined ? undefined : deadlineMs - Date.now();
    if (remainingMs !== undefined && remainingMs <= 0) break;
    const timeoutMs = remainingMs === undefined ? pollTimeoutMs : Math.max(1, Math.min(pollTimeoutMs, remainingMs));
    let rawStatus: unknown;
    let pollHeaders: Record<string, string>;
    try {
      const res = await sendDeclarativeHttp(input, pollRequestSpec, pollBaseScope, timeoutMs, pollResponseSpec?.format);
      rawStatus = res.parsed;
      pollHeaders = res.headers;
      consecutiveFailures = 0;
    } catch (error) {
      if (error instanceof GenerationTimeoutError && deadlineMs !== undefined && Date.now() >= deadlineMs) break;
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
      throw new GenerationProviderError(
        `${input.declaration.model} generation ${normalizedStatus}${reason ? `: ${reason}` : ""}`,
        { details: compactObject({ taskId, task_id: taskId, message: reason, rawStatus }) },
      );
    }

    verifyResponseExpectation(pollResponseSpec, pollScope);
    if (succeededSet.has(normalizedStatus)) {
      return extractOutputBlocks(
        config.output,
        pollScope,
        pollResponseSpec?.noOutputMessage ??
          config.response?.noOutputMessage ??
          `${input.declaration.model} task succeeded but returned no output`,
      );
    }

    if (pendingSet && !pendingSet.has(normalizedStatus)) {
      throw new GenerationProviderError(
        config.poll.status.unknownMessage ??
          `${input.declaration.model} task returned unknown status: ${rawStatusValue || "empty"}`,
        { details: { taskId, task_id: taskId, rawStatus } },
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

const pollConfigOf = (input: GenerationAdapterInput) =>
  input.declaration.adapter as unknown as GenerationHttpPollAdapterConfig;

export const httpPollAdapter: GenerationAdapter = Object.assign(
  async (input: GenerationAdapterInput) => executeHttpPollConfig(input, pollConfigOf(input)),
  { resume: (input: GenerationResumeInput) => resumeHttpPollConfig(input, pollConfigOf(input)) },
);

export function createAdapterFromPreset(preset: GenerationAdapterPreset): GenerationAdapter {
  const configOf = (input: GenerationAdapterInput) => preset(input.declaration.adapter, input.declaration);
  return Object.assign(
    async (input: GenerationAdapterInput) => {
      const config = configOf(input);
      return config.type === "http.request"
        ? executeHttpRequestConfig(input, config)
        : executeHttpPollConfig(input, config);
    },
    {
      resume: async (input: GenerationResumeInput) => {
        const config = configOf(input);
        if (config.type === "http.request") throw new GenerationResumeUnsupportedError("http.request");
        return resumeHttpPollConfig(input, config);
      },
    },
  );
}
