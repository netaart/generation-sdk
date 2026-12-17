import { GenerationProviderError, GenerationTimeoutError, GenerationValidationError } from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import { taskPollTicks } from "../task-poll.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  GenerationResumeInput,
  GenerationSource,
} from "../types.js";
import { compactObject, getBlockMeta, providerMeta, providerParameters } from "../utils.js";
import { mergeTextBlocks } from "../validation.js";

// Keep per-request timeout comfortably above max_wait so polling controls total wait time.
const REQUEST_TIMEOUT_MS = 1_860_000;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const DEFAULT_MAX_WAIT_SEC = 900;

type KlingImageMode = "none" | "single" | "omni" | "multi";

type KlingAdapterConfig = {
  submitPath: string;
  pollPathPrefix?: string;
  defaultModelName: string;
  imageMode: KlingImageMode;
  allowPromptlessOmni?: boolean;
};

// Legacy defaults for v1 declarations that omit explicit adapter fields in YAML.
const LEGACY_KLING_MODELS: Record<string, KlingAdapterConfig> = {
  "kling-text-to-video": {
    submitPath: "/kling/v1/videos/text2video",
    defaultModelName: "kling-v3",
    imageMode: "none",
  },
  "kling-image-to-video": {
    submitPath: "/kling/v1/videos/image2video",
    defaultModelName: "kling-v3",
    imageMode: "single",
  },
  "kling-omni-video": {
    submitPath: "/kling/v1/videos/omni-video",
    defaultModelName: "kling-v3-omni",
    imageMode: "omni",
    allowPromptlessOmni: true,
  },
  "kling-multi-image-to-video": {
    submitPath: "/kling/v1/videos/multi-image2video",
    defaultModelName: "kling-v1-6",
    imageMode: "multi",
  },
};

type CreateTaskResponse = {
  id?: unknown;
  task_id?: unknown;
  status?: unknown;
  data?: {
    id?: unknown;
    task_id?: unknown;
    status?: unknown;
    task_status?: unknown;
  };
};

type TaskStatusResponse = {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  task_status?: unknown;
  video_url?: unknown;
  result_url?: unknown;
  url?: unknown;
  progress?: unknown;
  error?: {
    message?: unknown;
  };
  metadata?: {
    url?: unknown;
  };
  data?: {
    status?: unknown;
    task_status?: unknown;
    task_status_msg?: unknown;
    result_url?: unknown;
    video_url?: unknown;
    url?: unknown;
    progress?: unknown;
    task_result?: {
      videos?: Array<{ url?: unknown; duration?: unknown }>;
    };
    data?: {
      status?: unknown;
      content?: { video_url?: unknown; first_frame?: unknown };
      progress?: unknown;
      task_result?: {
        videos?: Array<{ url?: unknown; duration?: unknown }>;
      };
    };
  };
};

type ResolvedImage = {
  url: string;
  role?: string;
};

type OmniImageReference = {
  image_url: string;
  type?: string;
};

type MultiImageReference = {
  image: string;
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeStatus(value: unknown): string {
  const status = String(value ?? "")
    .trim()
    .toLowerCase();
  if (status === "success" || status === "succeed" || status === "succeeded" || status === "completed") {
    return "succeeded";
  }
  if (
    status === "queued" ||
    status === "processing" ||
    status === "in_progress" ||
    status === "not_start" ||
    status === "submitted"
  ) {
    return "processing";
  }
  if (status === "failure" || status === "failed" || status === "error") return "failed";
  if (status === "cancelled" || status === "canceled") return "cancelled";
  return status || "unknown";
}

function getImageRole(block: Extract<GenerationContentBlock, { type: "image" }>): string | undefined {
  const role = getBlockMeta(block)?.role;
  return typeof role === "string" && role.trim() ? role.trim() : undefined;
}

async function resolveKlingImageSource(input: GenerationAdapterInput, source: GenerationSource): Promise<string> {
  if (source.type === "base64") return source.data;
  return input.context.resolveSource(source);
}

async function resolveImages(input: GenerationAdapterInput): Promise<ResolvedImage[]> {
  const imageBlocks = input.request.content.filter(
    (block): block is Extract<GenerationContentBlock, { type: "image" }> => block.type === "image",
  );
  return Promise.all(
    imageBlocks.map(async (block) => {
      const role = getImageRole(block);
      const url = await resolveKlingImageSource(input, block.source);
      return role ? { url, role } : { url };
    }),
  );
}

function hasOfficialOmniMedia(meta: Record<string, unknown>): boolean {
  return ["image_list", "element_list", "video_list"].some((key) => {
    const value = meta[key];
    return Array.isArray(value) ? value.length > 0 : value !== undefined;
  });
}

function hasPlainImagePayload(meta: Record<string, unknown>): boolean {
  return typeof meta.image === "string" && meta.image.trim().length > 0;
}

function hasMultiImagePayload(meta: Record<string, unknown>): boolean {
  return Array.isArray(meta.image_list) && meta.image_list.length > 0;
}

function hasPromptlessOmniPayload(meta: Record<string, unknown>, images: ResolvedImage[]): boolean {
  return images.length > 0 || hasOfficialOmniMedia(meta) || hasPlainImagePayload(meta);
}

function omniImageType(image: ResolvedImage, index: number): string | undefined {
  if (image.role === "first_frame" || image.role === "end_frame") return image.role;
  if (image.role === "last_frame") return "end_frame";
  if (!image.role) return index === 0 ? "first_frame" : "end_frame";
  return undefined;
}

function buildOmniImageList(images: ResolvedImage[]): OmniImageReference[] {
  return images.map((image, index) => {
    const type = omniImageType(image, index);
    return type ? { image_url: image.url, type } : { image_url: image.url };
  });
}

function buildMultiImageList(images: ResolvedImage[]): MultiImageReference[] {
  return images.map((image) => ({ image: image.url }));
}

function isKlingImageMode(value: unknown): value is KlingImageMode {
  return value === "none" || value === "single" || value === "omni" || value === "multi";
}

function resolveKlingModel(input: GenerationAdapterInput): KlingAdapterConfig {
  const adapter = input.declaration.adapter;
  const legacy = LEGACY_KLING_MODELS[input.declaration.model];
  const submitPath = asString(adapter.submitPath) ?? legacy?.submitPath;
  const defaultModelName =
    asString(adapter.upstreamModel) ??
    asString(adapter.modelName) ??
    legacy?.defaultModelName ??
    input.declaration.model;
  const imageMode = isKlingImageMode(adapter.imageMode)
    ? adapter.imageMode
    : (legacy?.imageMode ?? (input.declaration.content.input.some((s) => s.type === "image") ? "single" : "none"));
  const allowPromptlessOmni =
    typeof adapter.allowPromptless === "boolean" ? adapter.allowPromptless : (legacy?.allowPromptlessOmni ?? false);
  const pollPathPrefix = asString(adapter.pollPathPrefix);

  if (!submitPath) {
    throw new GenerationValidationError(`Unsupported Kling generation model: ${input.declaration.model}`);
  }
  return {
    submitPath,
    ...(pollPathPrefix ? { pollPathPrefix } : {}),
    defaultModelName,
    imageMode,
    allowPromptlessOmni,
  };
}

function buildPayload(
  input: GenerationAdapterInput,
  model: KlingAdapterConfig,
  prompt: string,
  images: ResolvedImage[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...providerMeta(input.meta),
    model_name: model.defaultModelName,
  };

  const parameters = providerParameters(input, {
    ...input.parameters,
    duration: String(asInteger(input.parameters.duration, 5)),
    mode: asString(input.parameters.mode) ?? "std",
    cfg_scale: asNumber(input.parameters.cfg_scale) ?? 0.5,
    aspect_ratio: asString(input.parameters.aspect_ratio) ?? "16:9",
  });
  if (prompt) payload.prompt = prompt;
  if (!payload.duration && parameters.duration !== undefined) payload.duration = parameters.duration;
  if (!payload.mode && parameters.mode !== undefined) payload.mode = parameters.mode;
  if (payload.cfg_scale === undefined && parameters.cfg_scale !== undefined) payload.cfg_scale = parameters.cfg_scale;
  if (!payload.aspect_ratio && parameters.aspect_ratio !== undefined) payload.aspect_ratio = parameters.aspect_ratio;
  if (payload.negative_prompt === undefined && asString(parameters.negative_prompt)) {
    payload.negative_prompt = parameters.negative_prompt;
  }
  if (payload.sound === undefined && asString(parameters.sound)) payload.sound = parameters.sound;
  if (model.imageMode === "single" && images[0] && !hasPlainImagePayload(payload)) {
    payload.image = images[0].url;
    if (images[1] && payload.image_tail === undefined) payload.image_tail = images[1].url;
  }
  if (
    model.imageMode === "omni" &&
    images.length > 0 &&
    !hasOfficialOmniMedia(payload) &&
    !hasPlainImagePayload(payload)
  ) {
    payload.image_list = buildOmniImageList(images);
  }
  if (model.imageMode === "multi" && images.length > 0 && !hasMultiImagePayload(payload)) {
    payload.image_list = buildMultiImageList(images);
  }
  if (payload.seed === undefined && parameters.seed !== undefined) payload.seed = parameters.seed;

  for (const [key, val] of Object.entries(parameters)) {
    if (
      val !== undefined &&
      ![
        "duration",
        "mode",
        "cfg_scale",
        "aspect_ratio",
        "negative_prompt",
        "sound",
        "seed",
        "poll_interval",
        "max_wait",
        "operation",
      ].includes(key) &&
      payload[key] === undefined
    ) {
      payload[key] = val;
    }
  }

  return payload;
}

function extractTaskId(response: CreateTaskResponse): string {
  const taskId =
    asString(response.task_id) ??
    asString(response.id) ??
    asString(response.data?.task_id) ??
    asString(response.data?.id);
  if (!taskId) {
    throw new GenerationProviderError("Kling video provider did not return a task id", { details: { response } });
  }
  return taskId;
}

function extractStatus(response: TaskStatusResponse) {
  const wrapper = response.data;
  const native = wrapper?.data;
  const status = normalizeStatus(
    native?.status ?? wrapper?.task_status ?? wrapper?.status ?? response.task_status ?? response.status,
  );
  const firstVideo = wrapper?.task_result?.videos?.[0] ?? native?.task_result?.videos?.[0];
  const videoUrl =
    asString(firstVideo?.url) ??
    asString(wrapper?.result_url) ??
    asString(wrapper?.video_url) ??
    asString(wrapper?.url) ??
    asString(native?.content?.video_url) ??
    asString(response.metadata?.url) ??
    asString(response.result_url) ??
    asString(response.video_url) ??
    asString(response.url);
  const message = asString(wrapper?.task_status_msg) ?? asString(response.error?.message) ?? asString(response.message);
  return {
    status,
    videoUrl,
    message,
    metadata: compactObject({
      progress: wrapper?.progress ?? native?.progress ?? response.progress,
      duration: firstVideo?.duration,
      task_status_msg: message,
      code: response.code,
    }),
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
    throw new GenerationProviderError("Kling video provider returned invalid JSON", { status: response.status, body });
  }
  if (!response.ok) {
    const details = isRecord(parsed) ? { details: parsed } : {};
    throw new GenerationProviderError("Kling video provider request failed", {
      status: response.status,
      body,
      ...details,
    });
  }
  return parsed;
}

async function runKlingVideoGenerations(input: GenerationAdapterInput): Promise<GenerationContentBlock[]> {
  const model = resolveKlingModel(input);
  const prompt = mergeTextBlocks(input.declaration, input.request.content);
  const images = await resolveImages(input);
  const meta = providerMeta(input.meta);

  if (!prompt && !model.allowPromptlessOmni) throw new GenerationValidationError("Prompt text is required");
  if (!prompt && model.allowPromptlessOmni && !hasPromptlessOmniPayload(meta, images)) {
    throw new GenerationValidationError("Prompt text or Omni media input is required");
  }
  if (model.imageMode === "single" && images.length === 0 && !hasPlainImagePayload(meta)) {
    throw new GenerationValidationError("Image input is required");
  }
  if (model.imageMode === "multi" && images.length === 0 && !hasMultiImagePayload(meta)) {
    throw new GenerationValidationError("Multi-image input is required");
  }

  const task = (await requestJson(input, model.submitPath, {
    method: "POST",
    body: JSON.stringify(buildPayload(input, model, prompt, images)),
  })) as CreateTaskResponse;
  const taskId = extractTaskId(task);
  await input.context.onSubmitted?.({ taskId });
  return pollKlingTask(input, model, taskId);
}

async function pollKlingTask(
  input: GenerationAdapterInput,
  model: KlingAdapterConfig,
  taskId: string,
): Promise<GenerationContentBlock[]> {
  const pollIntervalSec = asInteger(input.parameters.poll_interval, DEFAULT_POLL_INTERVAL_SEC);
  const maxWaitSec = asInteger(input.parameters.max_wait, DEFAULT_MAX_WAIT_SEC);
  const pollPrefix = model.pollPathPrefix ?? model.submitPath;

  for await (const _ of taskPollTicks(maxWaitSec * 1000, pollIntervalSec * 1000)) {
    const rawStatus = (await requestJson(input, `${pollPrefix}/${encodeURIComponent(taskId)}`, {
      method: "GET",
    })) as TaskStatusResponse;
    const status = extractStatus(rawStatus);

    if (status.status === "succeeded") {
      if (!status.videoUrl) {
        throw new GenerationProviderError("Kling video generation succeeded but returned no video URL", {
          details: compactObject({ taskId, rawStatus, metadata: status.metadata }),
        });
      }
      return [
        {
          type: "video",
          source: { type: "url", url: status.videoUrl },
          meta: { task_id: taskId, status: status.status, ...status.metadata },
        },
      ];
    }
    if (status.status === "failed" || status.status === "cancelled" || status.status === "expired") {
      throw new GenerationProviderError(`Kling video generation ${status.status}`, {
        details: compactObject({ taskId, message: status.message, rawStatus }),
      });
    }
  }

  throw new GenerationTimeoutError("Timed out waiting for Kling video generation", { taskId });
}

export const klingVideoGenerationsAdapter: GenerationAdapter = Object.assign(runKlingVideoGenerations, {
  resume: (input: GenerationResumeInput) => pollKlingTask(input, resolveKlingModel(input), input.taskId),
});
