import { GenerationProviderError, GenerationValidationError } from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import { extractGenerationResultHeaderFields } from "../response-fields.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  ResolvedGenerationRequest,
} from "../types.js";
import { providerParameters } from "../utils.js";

const FORMATS = new Set(["wav", "mp3", "ogg", "raw"]);

type TranscriptSegment = { start: number; end: number; text: string };

type AudioTranscriptionErrorOptions = {
  status?: number;
  body?: string;
  details?: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function buildAudioTranscriptionPayload(input: ResolvedGenerationRequest): Record<string, unknown> {
  const media = input.request.content.filter((block) => block.type !== "text");
  const [audio] = media;
  if (media.length !== 1 || audio?.type !== "audio" || audio.source.type !== "url") {
    throw new GenerationValidationError("Audio transcription requires exactly one audio URL");
  }
  let url: URL;
  try {
    url = new URL(audio.source.url.trim());
  } catch {
    throw new GenerationValidationError("Audio transcription requires a valid HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new GenerationValidationError("Audio transcription requires an HTTP(S) URL without credentials");
  }
  for (const meta of [input.request.meta, input.request.metadata, audio.meta]) {
    if (Object.keys(meta ?? {}).length > 0) {
      throw new GenerationValidationError("Audio transcription does not accept metadata; use parameters");
    }
  }
  const formatSpec = input.declaration.parameters?.audio_format;
  const allowedFormats =
    formatSpec?.type === "string" && formatSpec.enum && formatSpec.enum.length > 0 ? new Set(formatSpec.enum) : FORMATS;
  const extension = url.pathname.split("/").at(-1)?.split(".").slice(1).at(-1)?.toLowerCase();
  const format = input.parameters.audio_format ?? extension;
  if (typeof format !== "string" || !allowedFormats.has(format)) {
    throw new GenerationValidationError(
      `Specify audio_format as ${[...allowedFormats].join(", ")} when the URL has no supported extension`,
    );
  }
  const parameters = providerParameters(input);
  const language = parameters.language;
  if (language !== undefined && (typeof language !== "string" || language.trim().length === 0)) {
    throw new GenerationValidationError("language must be a non-empty Volcengine language code, for example zh-CN");
  }
  const extraParams: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parameters)) {
    if (val !== undefined && !["audio_format", "language", "max_wait", "poll_interval", "operation"].includes(key)) {
      extraParams[key] = val;
    }
  }
  return {
    ...extraParams,
    model: input.declaration.model,
    audio_url: url.href,
    ...(formatSpec?.sdkOnly ? {} : { audio_format: format }),
    ...(language !== undefined ? { language } : {}),
    response_format: "verbose_json",
  };
}

export function parseAudioTranscriptionResponse(
  raw: unknown,
  errorOptions?: AudioTranscriptionErrorOptions,
): GenerationContentBlock {
  if (
    !isRecord(raw) ||
    (raw.text !== undefined && typeof raw.text !== "string") ||
    typeof raw.duration !== "number" ||
    !Number.isFinite(raw.duration) ||
    raw.duration < 0
  ) {
    throw new GenerationProviderError(
      "Audio transcription response requires text and a non-negative duration",
      errorOptions,
    );
  }
  const segments: TranscriptSegment[] = [];
  if (raw.segments !== undefined) {
    if (!Array.isArray(raw.segments)) {
      throw new GenerationProviderError("Invalid transcription segments", errorOptions);
    }
    for (const segment of raw.segments) {
      if (
        !isRecord(segment) ||
        typeof segment.text !== "string" ||
        typeof segment.start !== "number" ||
        !Number.isFinite(segment.start) ||
        segment.start < 0 ||
        typeof segment.end !== "number" ||
        !Number.isFinite(segment.end) ||
        segment.end < segment.start
      ) {
        throw new GenerationProviderError("Invalid transcription segment text or timestamps", errorOptions);
      }
      segments.push({ start: segment.start, end: segment.end, text: segment.text });
    }
  }
  if (raw.text === undefined && segments.length > 0) {
    throw new GenerationProviderError(
      "Audio transcription response requires text when segments are present",
      errorOptions,
    );
  }
  const text = raw.text ?? "";
  if (raw.duration === 0 && (text.length > 0 || segments.length > 0)) {
    throw new GenerationProviderError(
      "Audio transcription response with non-empty transcript requires a positive duration",
      errorOptions,
    );
  }
  return { type: "text", text, meta: { duration: raw.duration, segments } };
}

async function generateAudioTranscription(input: GenerationAdapterInput): Promise<GenerationContentBlock[]> {
  const payload = buildAudioTranscriptionPayload(input);
  const response = await fetchWithTimeout(
    input.context.fetch,
    joinUrl(input.context.baseUrl, "/v1/audio/transcriptions"),
    {
      method: "POST",
      headers: { Authorization: `Bearer ${input.context.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    Number(input.parameters.max_wait) * 1000,
  );
  const body = await response.text();
  const headers = extractGenerationResultHeaderFields(response.headers);
  const details = { requestId: headers?.requestId ?? headers?.oneApiRequestId };
  if (!response.ok) {
    throw new GenerationProviderError(`Audio transcription failed (HTTP ${response.status}): ${body}`, {
      status: response.status,
      body,
      details,
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new GenerationProviderError("Audio transcription returned invalid JSON", {
      status: response.status,
      body,
      details,
    });
  }
  return [parseAudioTranscriptionResponse(raw, { status: response.status, body, details })];
}

export const audioTranscriptionAdapter: GenerationAdapter = Object.assign(generateAudioTranscription, {
  validate(input: ResolvedGenerationRequest): void {
    buildAudioTranscriptionPayload(input);
  },
});
