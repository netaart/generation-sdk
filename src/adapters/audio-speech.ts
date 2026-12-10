import { GenerationConfigError, GenerationProviderError, GenerationValidationError } from "../errors.js";
import { fetchWithTimeout, joinUrl } from "../http.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  ResolvedGenerationRequest,
} from "../types.js";
import { providerParameters } from "../utils.js";

const REQUEST_TIMEOUT_MS = 210_000;
const SCENE3_MAX_REFERENCES = 16;
const SCENE3_MAX_HISTORY = 1;
// The cohub CLI marks reference recordings with this role; it says nothing either model needs, so it is not sent.
const REFERENCE_AUDIO_ROLE = "reference_audio";
// An earlier turn of the same series: its recording, with the line it spoke as meta.text. Sent as metadata.history.
const HISTORY_AUDIO_ROLE = "history";
const QWEN_AUDIO_ROLES: ReadonlySet<string> = new Set([REFERENCE_AUDIO_ROLE]);
const SCENE3_AUDIO_ROLES: ReadonlySet<string> = new Set([REFERENCE_AUDIO_ROLE, HISTORY_AUDIO_ROLE]);
const NO_META_KEYS: ReadonlySet<string> = new Set();

type TextBlock = Extract<GenerationContentBlock, { type: "text" }>;
type AudioBlock = Extract<GenerationContentBlock, { type: "audio" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textBlocks(input: ResolvedGenerationRequest): TextBlock[] {
  return input.request.content.filter((block): block is TextBlock => block.type === "text");
}

function audioBlocks(input: ResolvedGenerationRequest): AudioBlock[] {
  return input.request.content.filter((block): block is AudioBlock => block.type === "audio");
}

function isHistoryBlock(block: AudioBlock): boolean {
  return block.meta?.role === HISTORY_AUDIO_ROLE;
}

function validateMetaKeys(
  label: string,
  meta: Record<string, unknown> | undefined,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(meta ?? {})) {
    if (!allowed.has(key)) throw new GenerationValidationError(`Unknown ${label} field: ${key}`);
  }
}

function validateHttpUrl(value: unknown, label: string): void {
  if (typeof value !== "string") throw new GenerationValidationError(`${label} must be a valid HTTP(S) URL`);
  const trimmed = value.trim();
  if (!trimmed) throw new GenerationValidationError(`${label} must be a non-empty HTTP(S) URL`);
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
  } catch {
    throw new GenerationValidationError(`${label} must be a valid HTTP(S) URL`);
  }
}

function validateCommonContent(input: ResolvedGenerationRequest): { text: TextBlock; audio: AudioBlock[] } {
  const texts = textBlocks(input);
  if (texts.length !== 1 || typeof texts[0]?.text !== "string" || !texts[0].text.trim()) {
    throw new GenerationValidationError(
      `${input.declaration.model} requires exactly one non-empty text content block as input`,
    );
  }

  const audio = audioBlocks(input);
  for (const [index, block] of audio.entries()) {
    if (block.source.type !== "url") {
      throw new GenerationValidationError(`${input.declaration.model} reference audio must use a URL source`);
    }
    validateHttpUrl(block.source.url, `audio content block ${index} URL`);
  }
  return { text: texts[0], audio };
}

function validateAudioRole(model: string, block: AudioBlock, roles: ReadonlySet<string>): void {
  const role = block.meta?.role;
  if (role !== undefined && !roles.has(role as string)) {
    throw new GenerationValidationError(`audio role is not supported by ${model}: ${String(role)}`);
  }
}

function declaredMetaKeys(input: ResolvedGenerationRequest, defaults: string[] = []): ReadonlySet<string> {
  const keys = Object.keys(input.declaration.meta?.fields ?? {});
  return new Set([...defaults, ...keys]);
}

function validateQwen(input: ResolvedGenerationRequest, text: TextBlock, audio: AudioBlock[]): void {
  if (audio.length > 1) {
    throw new GenerationValidationError(`${input.declaration.model} supports at most one reference audio`);
  }
  const requestMetaKeys = declaredMetaKeys(input, ["voice_prompt"]);
  if (input.declaration.meta?.allowUnknown !== true) {
    validateMetaKeys("request.metadata", input.request.metadata, requestMetaKeys);
    validateMetaKeys("request.meta", input.request.meta, requestMetaKeys);
  }
  validateMetaKeys("text content meta", text.meta, new Set());
  for (const block of audio) {
    validateMetaKeys("audio content meta", block.meta, new Set(["role"]));
    validateAudioRole(input.declaration.model, block, QWEN_AUDIO_ROLES);
  }

  const voicePrompt = input.meta.voice_prompt;
  const hasVoicePrompt = typeof voicePrompt === "string" && voicePrompt.trim().length > 0;
  if (voicePrompt !== undefined && !hasVoicePrompt) {
    throw new GenerationValidationError(`${input.declaration.model} meta.voice_prompt must be a non-empty string`);
  }
  if (audio.length > 0 && hasVoicePrompt) {
    throw new GenerationValidationError(
      `${input.declaration.model} reference audio and meta.voice_prompt are mutually exclusive`,
    );
  }
}

function validateScene3(input: ResolvedGenerationRequest, text: TextBlock, audio: AudioBlock[]): void {
  const audioSpec = input.declaration.content.input.find((s) => s.type === "audio");
  const maxRefs =
    audioSpec?.roleSpecs?.reference_audio?.max ?? audioSpec?.roleCounts?.reference_audio?.max ?? SCENE3_MAX_REFERENCES;
  const maxHistory = audioSpec?.roleSpecs?.history?.max ?? audioSpec?.roleCounts?.history?.max ?? SCENE3_MAX_HISTORY;

  const references = audio.filter((block) => !isHistoryBlock(block));
  if (references.length > maxRefs) {
    throw new GenerationValidationError(`${input.declaration.model} supports at most ${maxRefs} reference audios`);
  }
  const history = audio.filter((block) => isHistoryBlock(block));
  if (history.length > maxHistory) {
    throw new GenerationValidationError(`${input.declaration.model} supports at most ${maxHistory} history turn`);
  }
  const allowedMeta = declaredMetaKeys(input);
  if (input.declaration.meta?.allowUnknown !== true) {
    validateMetaKeys("request.metadata", input.request.metadata, allowedMeta);
    validateMetaKeys("request.meta", input.request.meta, allowedMeta);
  }
  validateMetaKeys("text content meta", text.meta, new Set());
  for (const [index, block] of audio.entries()) {
    validateMetaKeys("audio content meta", block.meta, new Set(["text", "role"]));
    validateAudioRole(input.declaration.model, block, SCENE3_AUDIO_ROLES);
    const transcript = block.meta?.text;
    if (transcript !== undefined && (typeof transcript !== "string" || !transcript.trim())) {
      throw new GenerationValidationError(`audio content block ${index} meta.text must be a non-empty string`);
    }
    if (isHistoryBlock(block) && transcript === undefined) {
      throw new GenerationValidationError(`audio content block ${index} with meta.role history needs meta.text`);
    }
  }
}

function validateStandardSpeech(input: ResolvedGenerationRequest, text: TextBlock): void {
  const allowedMeta = declaredMetaKeys(input);
  if (input.declaration.meta?.allowUnknown !== true) {
    validateMetaKeys("request.metadata", input.request.metadata, allowedMeta);
    validateMetaKeys("request.meta", input.request.meta, allowedMeta);
  }
  validateMetaKeys("text content meta", text.meta, NO_META_KEYS);
  const voice = input.parameters.voice;
  if (voice !== undefined && (typeof voice !== "string" || !voice.trim())) {
    throw new GenerationValidationError(`${input.declaration.model} parameters.voice must be a non-empty voice id`);
  }
}

function validateAudioSpeechRequest(input: ResolvedGenerationRequest): void {
  const { text, audio } = validateCommonContent(input);
  speechDialect(input).validate(input, text, audio);
}

function requestIdFromHeaders(headers: Headers): string | undefined {
  return headers.get("x-request-id")?.trim() || headers.get("x-oneapi-request-id")?.trim() || undefined;
}

function buildScene3Payload(
  input: ResolvedGenerationRequest,
  text: TextBlock,
  audio: AudioBlock[],
): Record<string, unknown> {
  const references: Array<{ url: string; text?: string }> = [];
  const history: Array<{ url: string; text?: string }> = [];
  for (const block of audio) {
    if (block.source.type !== "url") throw new GenerationValidationError("Audio speech input was not validated");
    const transcript = block.meta?.text;
    const clip = {
      url: block.source.url.trim(),
      ...(typeof transcript === "string" ? { text: transcript.trim() } : {}),
    };
    if (isHistoryBlock(block)) history.push(clip);
    else references.push(clip);
  }
  const metadata: Record<string, unknown> = {};
  if (references.length > 0) metadata.references = references;
  if (history.length > 0) metadata.history = history;
  if (input.parameters.drama_value !== undefined) metadata.drama_value = input.parameters.drama_value;
  if (input.parameters.seed !== undefined) metadata.seed = input.parameters.seed;
  if (input.parameters.normalize !== undefined) metadata.normalize = input.parameters.normalize;

  const payload: Record<string, unknown> = { model: input.declaration.model, input: text.text };
  if (Object.keys(metadata).length > 0) payload.metadata = metadata;
  return payload;
}

function buildQwenPayload(
  input: ResolvedGenerationRequest,
  text: TextBlock,
  audio: AudioBlock[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: input.declaration.model,
    input: text.text,
  };

  if (audio[0]?.source.type === "url") payload.ref_audio = audio[0].source.url.trim();
  const metadata: Record<string, unknown> = {};
  if (audio[0]?.source.type !== "url" && input.meta.voice_prompt !== undefined) {
    metadata.voice_prompt = input.meta.voice_prompt;
  }
  if (input.parameters.seed !== undefined) metadata.seed = input.parameters.seed;
  if (Object.keys(metadata).length > 0) payload.metadata = metadata;
  const instructions = input.parameters.instructions;
  if (typeof instructions === "string" && instructions.trim()) payload.instructions = instructions.trim();
  return payload;
}

function buildStandardSpeech(input: ResolvedGenerationRequest, text: TextBlock): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.parameters)) {
    if (key === "operation" || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) body[key] = trimmed;
    } else {
      body[key] = value;
    }
  }
  return { ...body, model: input.declaration.model, input: text.text };
}

type SpeechDialect = {
  validate: (input: ResolvedGenerationRequest, text: TextBlock, audio: AudioBlock[]) => void;
  build: (input: ResolvedGenerationRequest, text: TextBlock, audio: AudioBlock[]) => Record<string, unknown>;
};

const SPEECH_DIALECTS: Record<string, SpeechDialect> = {
  openai: { validate: validateStandardSpeech, build: buildStandardSpeech },
  qwen: { validate: validateQwen, build: buildQwenPayload },
  scene3: { validate: validateScene3, build: buildScene3Payload },
};

// Declarations written before adapter.dialect existed still resolve by model name. New declarations set
// adapter.dialect explicitly, so adding an OpenAI-compatible speech model needs no change here.
// The Inworld entries cover declarations exported from the temporary model-scoped SDK release (0.2.x); they keep
// working here but lose the client-side 4,000-character pre-check until regenerated with `dialect: openai` and
// `maxChars: 4000` (the provider still enforces the limit).
const LEGACY_MODEL_DIALECTS: Readonly<Record<string, string>> = {
  "qwen-audio-3.1-tts-flash": "qwen",
  scene3: "scene3",
  "inworld-tts-2": "openai",
  "inworld-tts-2-flash": "openai",
};

function speechDialect(input: ResolvedGenerationRequest): SpeechDialect {
  const configured = input.declaration.adapter.dialect;
  if (configured !== undefined) {
    const dialect = typeof configured === "string" ? SPEECH_DIALECTS[configured] : undefined;
    if (!dialect) {
      throw new GenerationConfigError(
        `Unsupported audio speech dialect for ${input.declaration.model}: ${String(configured)}`,
      );
    }
    return dialect;
  }
  const legacy = LEGACY_MODEL_DIALECTS[input.declaration.model];
  if (legacy) {
    const dialect = SPEECH_DIALECTS[legacy];
    if (dialect) return dialect;
  }
  throw new GenerationValidationError(`Unsupported audio speech model: ${input.declaration.model}`);
}

function buildPayload(input: ResolvedGenerationRequest): Record<string, unknown> {
  const text = textBlocks(input)[0];
  if (!text) throw new GenerationValidationError("Audio speech input was not validated");
  return speechDialect(input).build({ ...input, parameters: providerParameters(input) }, text, audioBlocks(input));
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function providerError(response: Response, rawBody: string): GenerationProviderError {
  const requestId = requestIdFromHeaders(response.headers);
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const parsed =
    contentType.includes("application/json") || contentType.includes("+json") ? parseJson(rawBody) : undefined;
  const parsedRecord = isRecord(parsed) ? parsed : undefined;
  const errorRecord = isRecord(parsedRecord?.error) ? parsedRecord.error : undefined;
  const message =
    nonEmptyString(errorRecord?.message) ??
    (rawBody.trim() ? rawBody : undefined) ??
    (response.statusText.trim() ? response.statusText : undefined) ??
    "Audio speech provider request failed";
  const code = nonEmptyString(errorRecord?.code);

  return new GenerationProviderError(message, {
    status: response.status,
    body: rawBody,
    details: {
      requestId,
      code,
      ...(parsedRecord ? { error: parsedRecord } : {}),
    },
  });
}

function unsupportedSuccessResponse(response: Response, rawBody: string): GenerationProviderError {
  const statusText = response.statusText.trim();
  const message =
    response.status === 204 && statusText
      ? statusText
      : "Audio speech provider returned an unsupported success response";
  return new GenerationProviderError(message, {
    status: response.status,
    body: rawBody,
    details: { requestId: requestIdFromHeaders(response.headers) },
  });
}

function parseSuccessResponse(response: Response, rawBody: string): GenerationContentBlock {
  const parsed = parseJson(rawBody);
  if (!isRecord(parsed)) throw unsupportedSuccessResponse(response, rawBody);

  const urlValue = nonEmptyString(parsed.url);
  const contentType = nonEmptyString(parsed.content_type);
  if (
    !urlValue ||
    parsed.media_type !== "audio" ||
    !contentType ||
    !/^audio\/[^\s/;]+(?:\s*;.*)?$/i.test(contentType)
  ) {
    throw unsupportedSuccessResponse(response, rawBody);
  }
  try {
    const url = new URL(urlValue.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
  } catch {
    throw unsupportedSuccessResponse(response, rawBody);
  }

  const size = parsed.size;
  if (
    size !== undefined &&
    (typeof size !== "number" || !Number.isFinite(size) || !Number.isInteger(size) || size < 0)
  ) {
    throw unsupportedSuccessResponse(response, rawBody);
  }

  const requestId = requestIdFromHeaders(response.headers);
  return {
    type: "audio",
    source: { type: "url", url: urlValue.trim() },
    meta: {
      content_type: contentType,
      ...(size !== undefined ? { size } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

async function generateAudioSpeech(input: GenerationAdapterInput): Promise<GenerationContentBlock[]> {
  const response = await fetchWithTimeout(
    input.context.fetch,
    joinUrl(input.context.baseUrl, "/v1/audio/speech"),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.context.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildPayload(input)),
    },
    REQUEST_TIMEOUT_MS,
  );
  const rawBody = await response.text().catch(() => "");
  if (!response.ok) throw providerError(response, rawBody);
  return [parseSuccessResponse(response, rawBody)];
}

export const audioSpeechAdapter: GenerationAdapter = Object.assign(generateAudioSpeech, {
  validate: validateAudioSpeechRequest,
});
