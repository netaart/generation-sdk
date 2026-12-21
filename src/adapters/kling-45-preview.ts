import { GenerationProviderError, GenerationTimeoutError, GenerationValidationError } from "../errors.js";
import { fetchTextWithTimeout, joinUrl } from "../http.js";
import { KLING_PREVIEW_MODEL } from "../kling-45-preview-model.js";
import { extractGenerationResultHeaderFields } from "../response-fields.js";
import { sleep } from "../task-poll.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  GenerationPrepareInput,
  ResolvedGenerationRequest,
} from "../types.js";
import { compactObject } from "../utils.js";

const REQUEST_TIMEOUT_MS = 60_000;
const PUBLIC_TASK_ID = /^task_[A-Za-z0-9]+$/;
const FRAME_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

type Frame = Extract<GenerationContentBlock, { type: "image" }>;
type Operation = "text-to-video" | "image-to-video" | "draft-to-video";
type PendingStatus = "submitted" | "processing";
type PollInfo = { taskId: string; status: PendingStatus };

function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://") && !/[\s\\]/.test(value) && URL.canParse(value);
}

function isTaskId(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_TASK_ID.test(value);
}

function checkMeta(meta: Record<string, unknown> | undefined, ...allowed: string[]): void {
  for (const key of Object.keys(meta ?? {})) {
    if (key !== "cohub" && !allowed.includes(key)) {
      throw new GenerationValidationError(`Unsupported Kling 4.5 Preview meta field: ${key}`);
    }
  }
}

function operationName(value: unknown): Operation {
  if (value === "text-to-video" || value === "image-to-video" || value === "draft-to-video") return value;
  throw new GenerationValidationError("Unsupported Kling 4.5 Preview operation");
}

function getPrompt(content: GenerationContentBlock[]): string | undefined {
  return content.find((block) => block.type === "text")?.text;
}

function validatePrompt(prompt: string): void {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new GenerationValidationError("Kling 4.5 Preview prompt must be a non-empty string");
  }
  let weight = 0;
  for (const char of prompt) {
    weight += char.charCodeAt(0) < 128 ? 22_000 : 52_000;
    if (weight > 52_000 * 22_000) throw new GenerationValidationError("Prompt exceeds the Kling character limit");
  }
}

function validateFrameSource({ source }: Frame): void {
  if (source.type === "url" && isHttpsUrl(source.url)) return;
  if (source.type === "base64" && typeof source.data === "string") {
    const signature =
      source.mediaType === "image/png" ? "iVBORw0KGgo" : source.mediaType === "image/jpeg" ? "/9j/" : "";
    if (
      signature &&
      source.data.startsWith(signature) &&
      source.data.length <= 40 * 1024 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(source.data)
    ) {
      return;
    }
  }
  throw new GenerationValidationError("Kling frames require an HTTPS URL or bare PNG/JPEG base64");
}

function validateFrameReferences(prompt: string, frameIds: Set<string>): void {
  // 与网关保持一致：保留邮箱地址，允许紧邻中文的素材引用。
  for (const match of prompt.matchAll(/@([A-Za-z0-9_][A-Za-z0-9_-]*)/g)) {
    const id = match[1];
    const suffix = match.index + match[0].length;
    if (
      /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]/.test(prompt[match.index - 1] ?? "") &&
      prompt[suffix] === "." &&
      /[A-Za-z0-9]/.test(prompt[suffix + 1] ?? "")
    ) {
      continue;
    }
    if (!id || !frameIds.has(id)) throw new GenerationValidationError(`Unknown Kling frame reference: @${id}`);
  }
}

function orderedFrames(content: GenerationContentBlock[]): Frame[] {
  return content
    .filter((block): block is Frame => block.type === "image")
    .sort((a, b) => Number(a.meta?.role === "last_frame") - Number(b.meta?.role === "last_frame"));
}

function validateKlingPreview({ request, parameters }: ResolvedGenerationRequest): void {
  const operation = operationName(parameters.operation);
  checkMeta(request.meta);
  checkMeta(request.metadata);
  for (const block of request.content) {
    checkMeta(block.meta, ...(block.type === "image" ? ["id", "role"] : []));
  }
  if (operation === "draft-to-video") {
    if (!isTaskId(parameters.draft_id)) {
      throw new GenerationValidationError("draft_id must be the public ID from the original 480p output");
    }
    return;
  }
  const prompt = getPrompt(request.content);
  if (prompt !== undefined || operation === "text-to-video") validatePrompt(prompt ?? "");
  if (operation !== "image-to-video") return;
  const roles = new Set<unknown>();
  const ids = new Set<string>();
  for (const frame of orderedFrames(request.content)) {
    const role = frame.meta?.role;
    if (roles.has(role)) throw new GenerationValidationError(`Duplicate Kling frame role: ${String(role)}`);
    roles.add(role);
    const id = frame.meta?.id;
    if (id !== undefined) {
      if (typeof id !== "string" || !FRAME_ID.test(id) || ids.has(id)) {
        throw new GenerationValidationError("Kling frame meta.id must be a unique identifier");
      }
      ids.add(id);
    }
    validateFrameSource(frame);
  }
  if (!roles.has("first_frame")) throw new GenerationValidationError("A Kling first_frame image is required");
  ids.add("image_1");
  if (roles.has("last_frame")) ids.add("image_2");
  if (prompt) validateFrameReferences(prompt, ids);
}

async function submitBody(input: GenerationPrepareInput, operation: Operation): Promise<Record<string, unknown>> {
  const { parameters, request, context } = input;
  const options =
    parameters.watermark === undefined ? undefined : { watermark_info: { enabled: parameters.watermark } };
  if (operation === "draft-to-video") {
    return { draft_id: parameters.draft_id, settings: { resolution: parameters.resolution }, options };
  }
  const settings = {
    resolution: parameters.resolution,
    duration: parameters.duration,
    prompt_mode: parameters.prompt_mode,
    ...(operation === "text-to-video" ? { aspect_ratio: parameters.aspect_ratio } : {}),
  };
  const prompt = getPrompt(request.content);
  if (operation === "text-to-video") return { prompt, settings, options };
  const frames = await Promise.all(
    orderedFrames(request.content).map(async (frame) => {
      const url = frame.source.type === "base64" ? frame.source.data : await context.resolveSource(frame.source);
      if (frame.source.type === "url" && !isHttpsUrl(url)) {
        throw new GenerationValidationError("Kling frame source resolver must return an HTTPS URL");
      }
      return { type: frame.meta?.role, url, id: frame.meta?.id };
    }),
  );
  const contents = prompt === undefined ? frames : [{ type: "prompt", text: prompt }, ...frames];
  return { contents, settings, options };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function message(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function duration(value: unknown): string | undefined {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? value : undefined;
}

function pollTimeout(poll: PollInfo): GenerationTimeoutError {
  return new GenerationTimeoutError("Timed out waiting for Kling 4.5 Preview task", poll);
}

async function requestGateway(
  input: GenerationAdapterInput,
  path: string,
  timeoutMs: number,
  request: { body: Record<string, unknown> } | PollInfo,
) {
  const { context } = input;
  const poll = "taskId" in request ? request : undefined;
  const { response, text } = await fetchTextWithTimeout(
    context.fetch,
    joinUrl(context.baseUrl, path),
    {
      redirect: "error",
      method: poll ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${context.apiKey}`,
        Accept: "application/json",
        ...("body" in request ? { "Content-Type": "application/json" } : {}),
      },
      ...("body" in request ? { body: JSON.stringify(request.body) } : {}),
    },
    timeoutMs,
  ).catch((cause: unknown) => {
    if (poll && cause instanceof GenerationTimeoutError) throw pollTimeout(poll);
    if (poll && cause instanceof GenerationProviderError) {
      throw Object.assign(
        new GenerationProviderError("Kling 4.5 Preview task query failed", { details: { ...cause.details, ...poll } }),
        { cause },
      );
    }
    throw cause;
  });
  const requestIds = extractGenerationResultHeaderFields(response.headers);
  const requestId = requestIds?.requestId ?? requestIds?.oneApiRequestId;
  let payload: Record<string, unknown> | undefined;
  try {
    payload = record(JSON.parse(text));
  } catch {
    throw new GenerationProviderError("Kling 4.5 Preview gateway returned invalid JSON", {
      status: response.status,
      details: compactObject({ ...poll, requestId }),
    });
  }
  if (response.status !== (poll ? 200 : 202) || payload?.code !== 0) {
    const id = record(payload?.data)?.id;
    const error = record(payload?.error);
    throw new GenerationProviderError("Kling 4.5 Preview gateway request failed", {
      status: response.status,
      details: compactObject({
        ...poll,
        taskId: poll?.taskId ?? (isTaskId(id) ? id : undefined),
        requestId,
        code: payload?.code,
        message: message(error?.message) ?? message(payload?.message),
      }),
    });
  }
  return { payload, requestId };
}

function videoResult(
  task: Record<string, unknown>,
  taskId: string,
  input: GenerationAdapterInput,
  requestId: string | undefined,
): GenerationContentBlock[] {
  const output = Array.isArray(task.outputs) && task.outputs.length === 1 ? record(task.outputs[0]) : undefined;
  const usage = record(task.usage);
  const inputDuration = duration(usage?.input_duration);
  const outputDuration = duration(usage?.output_duration);
  const draft = input.parameters.resolution === "480p";
  const expiresAt = timestamp(output?.expires_at);
  const watermarkUrl = isHttpsUrl(output?.watermark_url) ? output.watermark_url : undefined;
  if (
    output?.type !== "video" ||
    !isTaskId(output.id) ||
    !isHttpsUrl(output.url) ||
    !inputDuration ||
    !outputDuration ||
    (draft && !expiresAt) ||
    (input.parameters.watermark === true && !watermarkUrl)
  ) {
    throw new GenerationProviderError("Kling 4.5 Preview task succeeded with invalid video output or usage", {
      details: compactObject({ taskId, status: task.status, requestId }),
    });
  }
  return [
    {
      type: "video",
      source: { type: "url", url: output.url },
      meta: compactObject({
        task_id: taskId,
        status: task.status,
        create_time: timestamp(task.create_time),
        update_time: timestamp(task.update_time),
        output_id: output.id,
        draft_id: draft ? output.id : undefined,
        expires_at: expiresAt,
        duration: duration(output.duration),
        watermark_url: watermarkUrl,
        message: message(task.message),
        usage: { input_duration: inputDuration, output_duration: outputDuration },
      }),
    },
  ];
}

async function preparePreview(input: GenerationPrepareInput) {
  const operation = operationName(input.parameters.operation);
  return { path: `/kling/${operation}/${KLING_PREVIEW_MODEL}`, payload: await submitBody(input, operation) };
}

export const klingPreviewAdapter: GenerationAdapter = Object.assign(
  async (input: GenerationAdapterInput): Promise<GenerationContentBlock[]> => {
    const { path: submitPath, payload: body } = await preparePreview(input);
    const submitted = await requestGateway(input, submitPath, REQUEST_TIMEOUT_MS, { body });
    const taskId = record(submitted.payload.data)?.id;
    if (!isTaskId(taskId)) {
      throw new GenerationProviderError("Kling 4.5 Preview gateway did not return a public task ID", {
        status: 202,
        details: compactObject({ requestId: submitted.requestId }),
      });
    }
    const deadline = performance.now() + Number(input.parameters.max_wait) * 1000;
    const pollIntervalMs = Number(input.parameters.poll_interval) * 1000;
    const path = `/kling/tasks/${encodeURIComponent(taskId)}`;
    let status: PendingStatus = "submitted";
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw pollTimeout({ taskId, status });
      const { payload, requestId } = await requestGateway(input, path, Math.min(REQUEST_TIMEOUT_MS, remaining), {
        taskId,
        status,
      });
      const task = Array.isArray(payload.data) && payload.data.length === 1 ? record(payload.data[0]) : undefined;
      if (!task || task.id !== taskId) {
        throw new GenerationProviderError("Kling 4.5 Preview gateway returned a mismatched task", {
          details: compactObject({ taskId, status, requestId }),
        });
      }
      switch (task.status) {
        case "succeeded":
          return videoResult(task, taskId, input, requestId);
        case "failed":
          throw new GenerationProviderError("Kling 4.5 Preview task failed", {
            details: compactObject({
              taskId,
              status: task.status,
              requestId,
              message: message(task.message) ?? message(payload.message),
            }),
          });
        case "submitted":
        case "processing": {
          status = task.status;
          const untilDeadline = deadline - performance.now();
          await sleep(Math.min(pollIntervalMs, untilDeadline));
          if (pollIntervalMs >= untilDeadline) throw pollTimeout({ taskId, status });
          break;
        }
        default:
          throw new GenerationProviderError("Kling 4.5 Preview gateway returned an unknown task status", {
            details: compactObject({ taskId, status: message(task.status), requestId }),
          });
      }
    }
  },
  { validate: validateKlingPreview, prepare: preparePreview },
);
