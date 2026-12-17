import { GenerationProviderError, GenerationValidationError } from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import { extractGenerationResultFields, extractGenerationResultHeaderFields } from "../response-fields.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  ResolvedGenerationRequest,
} from "../types.js";
import { compactObject, providerParameters } from "../utils.js";

const FORMATS = new Set(["wav", "mp3", "ogg", "raw"]);

type TranscriptSegment = { start: number; end: number; text: string };

export type AudioTranscriptionErrorContext = {
  status?: number | undefined;
  requestId?: string | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : undefined;
}

function summarizeFieldTypes(record: Record<string, unknown>): Record<string, string> {
  const types: Record<string, string> = {};
  let redactedIndex = 0;
  for (const [key, value] of Object.entries(record).slice(0, 20)) {
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
      types[key] = valueType(value);
    } else {
      redactedIndex += 1;
      types[`[redacted_key_${redactedIndex}]`] = valueType(value);
    }
  }
  return types;
}

function hasExplicitError(raw: Record<string, unknown>): boolean {
  if (
    raw.error !== undefined &&
    raw.error !== null &&
    raw.error !== false &&
    !(typeof raw.error === "string" && raw.error.trim().length === 0)
  ) {
    return true;
  }
  if (raw.success === false) return true;
  if (typeof raw.status === "number" && raw.status >= 400) return true;
  if (typeof raw.status === "string" && /^(?:failed|error|cancelled|canceled)$/i.test(raw.status.trim())) {
    return true;
  }
  if (typeof raw.code === "number" && raw.code !== 0 && raw.code !== 200 && raw.code !== 20000000) {
    return true;
  }
  if (
    typeof raw.code === "string" &&
    raw.code.trim().length > 0 &&
    !["0", "200", "20000000", "ok", "success"].includes(raw.code.trim().toLowerCase())
  ) {
    return true;
  }
  for (const key of ["error_message", "error_msg", "err_msg", "errorMessage"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  for (const key of ["error_code", "err_code", "errorCode"] as const) {
    const val = raw[key];
    if (typeof val === "number" && val !== 0) return true;
    if (typeof val === "string" && val.trim().length > 0 && val.trim() !== "0") return true;
  }
  return false;
}

function transcriptionResponseError(
  reason: string,
  raw: unknown,
  context?: AudioTranscriptionErrorContext,
  extra?: Record<string, unknown>,
): GenerationProviderError {
  const record = isRecord(raw) ? raw : undefined;
  const requestId =
    context?.requestId ?? (record ? safeToken(extractGenerationResultFields(record)?.requestId) : undefined);
  const duration =
    record && typeof record.duration === "number"
      ? Number.isFinite(record.duration)
        ? record.duration
        : String(record.duration)
      : undefined;
  const segmentCount =
    record === undefined
      ? undefined
      : Array.isArray(record.segments)
        ? record.segments.length
        : record.segments === undefined
          ? 0
          : undefined;
  const errorRecord = record && isRecord(record.error) ? record.error : undefined;
  const errorCode =
    safeToken(errorRecord?.code) ??
    (typeof errorRecord?.code === "number" && Number.isFinite(errorRecord.code) ? errorRecord.code : undefined) ??
    safeToken(record?.error_code) ??
    (typeof record?.error_code === "number" && Number.isFinite(record.error_code) ? record.error_code : undefined);
  const errorType = safeToken(errorRecord?.type);

  const details = compactObject({
    requestId,
    status: context?.status,
    reason,
    ...(record ? { fieldTypes: summarizeFieldTypes(record) } : { responseType: valueType(raw) }),
    duration,
    segmentCount,
    errorCode,
    errorType,
    ...extra,
  });

  return new GenerationProviderError(reason, {
    ...(context?.status !== undefined ? { status: context.status } : {}),
    details,
  });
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
  context?: AudioTranscriptionErrorContext,
): GenerationContentBlock {
  if (!isRecord(raw)) {
    throw transcriptionResponseError("Audio transcription response must be a JSON object", raw, context);
  }
  if (hasExplicitError(raw)) {
    throw transcriptionResponseError("Audio transcription response contains an explicit error", raw, context);
  }
  if (typeof raw.duration !== "number" || !Number.isFinite(raw.duration) || raw.duration < 0) {
    throw transcriptionResponseError(
      "Audio transcription response requires a finite non-negative duration",
      raw,
      context,
    );
  }
  if (raw.text !== undefined && typeof raw.text !== "string") {
    throw transcriptionResponseError("Audio transcription response text must be a string", raw, context);
  }
  const segments: TranscriptSegment[] = [];
  if (raw.segments !== undefined) {
    if (!Array.isArray(raw.segments)) {
      throw transcriptionResponseError("Invalid transcription segments", raw, context);
    }
    for (const [index, segment] of raw.segments.entries()) {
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
        throw transcriptionResponseError(
          "Invalid transcription segment text or timestamps",
          raw,
          context,
          isRecord(segment)
            ? {
                invalidSegmentIndex: index,
                invalidSegmentFieldTypes: summarizeFieldTypes(segment),
              }
            : {
                invalidSegmentIndex: index,
                invalidSegmentType: valueType(segment),
              },
        );
      }
      segments.push({ start: segment.start, end: segment.end, text: segment.text });
    }
  }
  if (raw.text === undefined) {
    if (raw.task !== "transcribe" || raw.duration <= 0 || segments.length > 0) {
      throw transcriptionResponseError(
        'Audio transcription response missing text requires task "transcribe", a positive duration, and no segments',
        raw,
        context,
      );
    }
    return { type: "text", text: "", meta: { duration: raw.duration, segments } };
  }
  if (raw.duration === 0 && (raw.text !== "" || segments.length > 0)) {
    throw transcriptionResponseError(
      "Audio transcription response with zero duration requires empty text and no segments",
      raw,
      context,
    );
  }
  return { type: "text", text: raw.text, meta: { duration: raw.duration, segments } };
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
  const requestId = headers?.requestId ?? headers?.oneApiRequestId;
  if (!response.ok) {
    throw new GenerationProviderError(`Audio transcription failed (HTTP ${response.status}): ${body}`, {
      status: response.status,
      body,
      details: { requestId },
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    const reason = "Audio transcription returned invalid JSON";
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
    throw new GenerationProviderError(reason, {
      status: response.status,
      details: compactObject({
        requestId,
        status: response.status,
        reason,
        contentType,
        bodyLength: body.length,
      }),
    });
  }
  return [parseAudioTranscriptionResponse(raw, { status: response.status, requestId })];
}

export const audioTranscriptionAdapter: GenerationAdapter = Object.assign(generateAudioTranscription, {
  validate(input: ResolvedGenerationRequest): void {
    buildAudioTranscriptionPayload(input);
  },
});
