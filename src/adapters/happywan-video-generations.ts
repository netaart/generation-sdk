import { GenerationProviderError, GenerationTimeoutError, GenerationValidationError } from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import { taskPollTicks } from "../task-poll.js";
import type {
  GenerationAdapterInput,
  GenerationContentBlock,
  GenerationSource,
  GenerationSourceResolver,
  ResolvedGenerationRequest,
} from "../types.js";
import { compactObject, getBlockMeta } from "../utils.js";
import { mergeTextBlocks } from "../validation.js";

const REQUEST_TIMEOUT_MS = 3_660_000;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const DEFAULT_MAX_WAIT_SEC = 1800;
const MAX_PROMPT_CHARS = 25_000;
const RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const REFERENCE_TASK_TYPES = ["auto", "reference", "edit", "extend"] as const;
const OUTPUT_FORMATS = ["mp4", "mov"] as const;

type MediaKind = "image" | "video" | "audio";
type InputMedia = { kind: MediaKind; source: GenerationSource; role: string | undefined };
type ResolvedMedia = { kind: MediaKind; url: string; role: string };
type HappywanContentItem =
  | { type: "image_url"; image_url: { url: string }; role: string }
  | { type: "video_url"; video_url: { url: string }; role: string }
  | { type: "audio_url"; audio_url: { url: string }; role: string };
type HappywanTaskResult = {
  status: "succeeded" | "failed" | "processing";
  videoUrl?: string | undefined;
  lastFrameUrl?: string | undefined;
  failReason?: string | undefined;
  usage?: Record<string, unknown> | undefined;
  resolution?: string | undefined;
  ratio?: string | undefined;
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function getMediaRole(block: GenerationContentBlock): string | undefined {
  const role = getBlockMeta(block)?.role;
  return typeof role === "string" && role.trim() ? role.trim() : undefined;
}

function getInputMedia(input: ResolvedGenerationRequest): InputMedia[] {
  return input.request.content
    .filter(
      (block): block is Extract<GenerationContentBlock, { type: "image" | "video" | "audio" }> =>
        block.type === "image" || block.type === "video" || block.type === "audio",
    )
    .map((block) => ({ kind: block.type, source: block.source, role: getMediaRole(block) }));
}

function validateMedia(media: InputMedia[]): { hasFrames: boolean; hasReferences: boolean } {
  let firstFrames = 0;
  let lastFrames = 0;
  let referenceImages = 0;
  let referenceVideos = 0;
  let referenceAudio = 0;

  for (const item of media) {
    if (!item.role) {
      throw new GenerationValidationError(`${item.kind} input must specify a HappyWan media role`);
    }
    if (item.kind === "image") {
      if (item.role === "first_frame") firstFrames += 1;
      else if (item.role === "last_frame") lastFrames += 1;
      else if (item.role === "reference_image") referenceImages += 1;
      else {
        throw new GenerationValidationError(
          `HappyWan image role must be first_frame, last_frame, or reference_image; received ${item.role}`,
        );
      }
    } else if (item.kind === "video") {
      if (item.role !== "reference_video") {
        throw new GenerationValidationError("HappyWan video role must be reference_video");
      }
      referenceVideos += 1;
    } else {
      if (item.role !== "reference_audio") {
        throw new GenerationValidationError("HappyWan audio role must be reference_audio");
      }
      referenceAudio += 1;
    }
  }

  if (firstFrames > 1 || lastFrames > 1) {
    throw new GenerationValidationError("HappyWan supports at most one first_frame and one last_frame image");
  }
  if (referenceImages > 50) {
    throw new GenerationValidationError("HappyWan supports at most 50 reference_image inputs");
  }
  if (referenceVideos > 10) {
    throw new GenerationValidationError("HappyWan supports at most 10 reference_video inputs");
  }
  if (referenceAudio > 10) {
    throw new GenerationValidationError("HappyWan supports at most 10 reference_audio inputs");
  }

  const hasFrames = firstFrames + lastFrames > 0;
  const hasReferences = referenceImages + referenceVideos + referenceAudio > 0;
  if (hasFrames && hasReferences) {
    throw new GenerationValidationError("HappyWan first_frame/last_frame images cannot be mixed with reference media");
  }
  return { hasFrames, hasReferences };
}

async function resolveMedia(resolveSource: GenerationSourceResolver, media: InputMedia[]): Promise<ResolvedMedia[]> {
  return Promise.all(
    media.map(async (item) => ({
      kind: item.kind,
      role: item.role as string,
      url: await resolveSource(item.source),
    })),
  );
}

function resolveTaskType(input: ResolvedGenerationRequest, hasFrames: boolean, hasReferences: boolean): string {
  const taskType = asString(input.parameters.task_type) ?? "auto";
  if (!(REFERENCE_TASK_TYPES as readonly string[]).includes(taskType)) {
    throw new GenerationValidationError(`HappyWan task_type must be one of: ${REFERENCE_TASK_TYPES.join(", ")}`);
  }
  if ((!hasReferences || hasFrames) && taskType !== "auto") {
    throw new GenerationValidationError("HappyWan text and first/last-frame modes require task_type=auto");
  }
  if (taskType === "extend") {
    const hasNonVideoReference = getInputMedia(input).some((item) => item.role !== "reference_video");
    if (hasNonVideoReference) {
      throw new GenerationValidationError("HappyWan extend mode only accepts reference_video media");
    }
  }
  return taskType;
}

function resolveRatio(input: ResolvedGenerationRequest, taskType: string): string {
  const requested = asString(input.parameters.ratio) ?? "adaptive";
  if (!(RATIOS as readonly string[]).includes(requested)) {
    throw new GenerationValidationError(`HappyWan ratio must be one of: ${RATIOS.join(", ")}`);
  }
  const explicitRatio = input.request.parameters?.ratio;
  if ((taskType === "edit" || taskType === "extend") && explicitRatio !== undefined && requested !== "adaptive") {
    throw new GenerationValidationError(`HappyWan ${taskType} mode requires ratio=adaptive`);
  }
  return taskType === "edit" || taskType === "extend" ? "adaptive" : requested;
}

function resolveDuration(input: ResolvedGenerationRequest, taskType: string): number {
  const duration = asInteger(input.parameters.duration, 5);
  if (duration !== -1 && (duration < 2 || duration > 45)) {
    throw new GenerationValidationError("HappyWan duration must be -1 (automatic) or an integer from 2 to 45");
  }
  const explicitlySet = input.request.parameters?.duration !== undefined;
  if (taskType === "edit" && explicitlySet && duration !== -1) {
    throw new GenerationValidationError("HappyWan edit mode requires duration=-1");
  }
  return taskType === "edit" ? -1 : duration;
}

function buildContent(media: ResolvedMedia[]): HappywanContentItem[] {
  return media.map((item) => {
    if (item.kind === "image") return { type: "image_url", image_url: { url: item.url }, role: item.role };
    if (item.kind === "video") return { type: "video_url", video_url: { url: item.url }, role: item.role };
    return { type: "audio_url", audio_url: { url: item.url }, role: item.role };
  });
}

export async function buildHappywanVideoPayload(
  input: ResolvedGenerationRequest,
  resolveSource: GenerationSourceResolver,
): Promise<Record<string, unknown>> {
  const prompt = mergeTextBlocks(input.declaration, input.request.content);
  const inputMedia = getInputMedia(input);
  if (!prompt && inputMedia.length === 0) {
    throw new GenerationValidationError("HappyWan requires a prompt or at least one media input");
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new GenerationValidationError(`HappyWan prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  }

  const { hasFrames, hasReferences } = validateMedia(inputMedia);
  const taskType = resolveTaskType(input, hasFrames, hasReferences);
  const ratio = resolveRatio(input, taskType);
  const duration = resolveDuration(input, taskType);
  const resolution = asString(input.parameters.resolution) ?? "720P";
  if (!(RESOLUTIONS as readonly string[]).includes(resolution)) {
    throw new GenerationValidationError(`HappyWan resolution must be one of: ${RESOLUTIONS.join(", ")}`);
  }
  const outputFormat = asString(input.parameters.output_format) ?? "mp4";
  if (!(OUTPUT_FORMATS as readonly string[]).includes(outputFormat)) {
    throw new GenerationValidationError(`HappyWan output_format must be one of: ${OUTPUT_FORMATS.join(", ")}`);
  }
  const media = await resolveMedia(resolveSource, inputMedia);
  const payload: Record<string, unknown> = {
    model: input.declaration.model,
    ...(prompt ? { prompt } : {}),
    content: buildContent(media),
    resolution,
    ratio,
    duration,
    audio: asBoolean(input.parameters.audio, true),
    watermark: false,
    return_last_frame: asBoolean(input.parameters.return_last_frame, false),
    metadata: { reference_task_type: taskType, output_format: outputFormat },
  };
  return payload;
}

function extractTaskId(response: unknown): string {
  const root = isRecord(response) ? response : {};
  const data = isRecord(root.data) ? root.data : undefined;
  const taskId = asString(root.task_id) ?? asString(root.id) ?? asString(data?.task_id) ?? asString(data?.id);
  if (!taskId) {
    throw new GenerationProviderError("HappyWan provider did not return a task id", { details: { response: root } });
  }
  return taskId;
}

function normalizeStatus(value: unknown): HappywanTaskResult["status"] {
  const status = String(value ?? "")
    .trim()
    .toLowerCase();
  if (["success", "succeed", "succeeded", "completed"].includes(status)) return "succeeded";
  if (["failure", "failed", "error", "cancelled", "canceled", "expired"].includes(status)) return "failed";
  return "processing";
}

export function parseHappywanTaskResult(response: unknown): HappywanTaskResult {
  const root = isRecord(response) ? response : {};
  const data = isRecord(root.data) ? root.data : undefined;
  const nested = isRecord(data?.data) ? data.data : undefined;
  const output = isRecord(nested?.output) ? nested.output : undefined;
  const metadata = isRecord(root.metadata) ? root.metadata : undefined;
  const dataMetadata = isRecord(data?.metadata) ? data.metadata : undefined;
  const error = isRecord(root.error) ? root.error : isRecord(data?.error) ? data.error : undefined;
  const usage = isRecord(nested?.usage) ? nested.usage : undefined;
  const failReason =
    asString(root.fail_reason) ?? asString(data?.fail_reason) ?? asString(error?.message) ?? asString(root.message);

  return {
    status: normalizeStatus(data?.status ?? root.status),
    videoUrl:
      asString(metadata?.url) ??
      asString(dataMetadata?.url) ??
      asString(data?.result_url) ??
      asString(root.result_url) ??
      asString(output?.video_url),
    lastFrameUrl:
      asString(metadata?.last_frame_url) ?? asString(dataMetadata?.last_frame_url) ?? asString(output?.last_frame_url),
    failReason,
    usage,
    resolution: asString(nested?.resolution) ?? asString(output?.resolution) ?? asString(data?.resolution),
    ratio: asString(nested?.ratio) ?? asString(output?.ratio) ?? asString(data?.ratio),
  };
}

async function requestJson(input: GenerationAdapterInput, path: string, init: RequestInit): Promise<unknown> {
  const response = await fetchWithTimeout(
    input.context.fetch,
    joinUrl(input.context.baseUrl, path),
    {
      ...init,
      headers: {
        Authorization: `Bearer ${input.context.apiKey}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    },
    REQUEST_TIMEOUT_MS,
  );
  const body = await response.text();
  let parsed: unknown = {};
  try {
    parsed = body ? JSON.parse(body) : {};
  } catch {
    throw new GenerationProviderError("HappyWan provider returned invalid JSON", { status: response.status, body });
  }
  if (!response.ok) {
    throw new GenerationProviderError("HappyWan provider request failed", {
      status: response.status,
      body,
      ...(isRecord(parsed) ? { details: parsed } : {}),
    });
  }
  return parsed;
}

export async function happywanVideoGenerationsAdapter(
  input: GenerationAdapterInput,
): Promise<GenerationContentBlock[]> {
  const payload = await buildHappywanVideoPayload(input, input.context.resolveSource);
  const pollIntervalSec = Math.max(1, asInteger(input.parameters.poll_interval, DEFAULT_POLL_INTERVAL_SEC));
  const maxWaitSec = Math.min(3600, Math.max(1, asInteger(input.parameters.max_wait, DEFAULT_MAX_WAIT_SEC)));
  const task = await requestJson(input, "/v1/video/generations", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const taskId = extractTaskId(task);

  for await (const _ of taskPollTicks(maxWaitSec * 1000, pollIntervalSec * 1000)) {
    const rawStatus = await requestJson(input, `/v1/video/generations/${encodeURIComponent(taskId)}`, {
      method: "GET",
    });
    const status = parseHappywanTaskResult(rawStatus);

    if (status.status === "succeeded") {
      if (!status.videoUrl) {
        throw new GenerationProviderError("HappyWan generation succeeded but returned no video URL", {
          details: compactObject({ taskId, rawStatus }),
        });
      }
      const videoMeta = compactObject({
        task_id: taskId,
        status: status.status,
        usage: status.usage,
        resolution: status.resolution ?? asString(status.usage?.SR) ?? payload.resolution,
        ratio: status.ratio ?? asString(status.usage?.ratio) ?? payload.ratio,
        duration: status.usage?.duration ?? payload.duration,
      });
      const result: GenerationContentBlock[] = [
        { type: "video", source: { type: "url", url: status.videoUrl }, meta: videoMeta },
      ];
      if (status.lastFrameUrl) {
        result.push({
          type: "image",
          source: { type: "url", url: status.lastFrameUrl },
          meta: { role: "last_frame", task_id: taskId },
        });
      }
      return result;
    }
    if (status.status === "failed") {
      throw new GenerationProviderError(
        `HappyWan generation failed${status.failReason ? `: ${status.failReason}` : ""}`,
        {
          details: compactObject({ taskId, rawStatus }),
        },
      );
    }
  }

  throw new GenerationTimeoutError("Timed out waiting for HappyWan video generation", { task_id: taskId });
}
