import {
  GenerationConfigError,
  GenerationError,
  GenerationTimeoutError,
  GenerationValidationError,
} from "../errors.js";
import { fetchTextWithTimeout, joinUrl } from "../http.js";
import { extractGenerationResultFields, extractGenerationResultHeaderFields } from "../response-fields.js";
import type { GenerationAdapter, GenerationAdapterInput, ResolvedGenerationRequest } from "../types.js";
import { providerParameters } from "../utils.js";
import { validateVoiceTag } from "./audio-voice-common.js";

const REQUEST_TIMEOUT_MS = 210_000;

function cloneOptions(
  input: ResolvedGenerationRequest,
  block: Extract<ResolvedGenerationRequest["request"]["content"][number], { type: "audio" }>,
) {
  const { language, tags, remove_background_noise: removeBackgroundNoise } = providerParameters(input);
  if (language !== undefined && (typeof language !== "string" || !language || language.trim() !== language)) {
    throw new GenerationValidationError(
      "Omit language for auto-detection, or provide a language tag without surrounding whitespace",
    );
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags)) throw new GenerationValidationError("Voice clone tags must be an array");
    tags.forEach(validateVoiceTag);
  }
  for (const [source, meta] of [
    ["meta", input.request.meta],
    ["metadata", input.request.metadata],
  ] as const) {
    for (const key of Object.keys(meta ?? {})) {
      if (key !== "text") throw new GenerationValidationError(`Unknown voice clone request ${source} field: ${key}`);
    }
  }
  const currentTranscript = input.request.meta?.text;
  const legacyTranscript = input.request.metadata?.text;
  const contentTranscript = block.meta?.text;
  for (const [source, value] of [
    ["meta.text", currentTranscript],
    ["metadata.text", legacyTranscript],
    ["audio meta.text", contentTranscript],
  ] as const) {
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new GenerationValidationError(`Voice clone ${source} must be a non-empty transcript`);
    }
  }
  if (currentTranscript !== undefined && legacyTranscript !== undefined && currentTranscript !== legacyTranscript) {
    throw new GenerationValidationError("Voice clone transcript in meta.text and metadata.text must match");
  }
  const requestTranscript = currentTranscript ?? legacyTranscript;
  if (contentTranscript !== undefined && requestTranscript !== undefined && requestTranscript !== contentTranscript) {
    throw new GenerationValidationError("Voice clone request-level text and audio meta.text must match");
  }
  const transcript = requestTranscript ?? input.meta.text;
  return {
    ...(language !== undefined ? { language } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(transcript !== undefined ? { transcription: transcript } : {}),
    ...(removeBackgroundNoise !== undefined
      ? { provider_options: { remove_background_noise: removeBackgroundNoise } }
      : {}),
  };
}

function buildPayload(input: ResolvedGenerationRequest) {
  const model = input.declaration.adapter.routingModel;
  if (typeof model !== "string" || !model.trim()) {
    throw new GenerationConfigError("Voice clone requires adapter.routingModel to name a TTS routing model");
  }
  const [block] = input.request.content;
  if (input.request.content.length !== 1 || block?.type !== "audio") {
    throw new GenerationValidationError("Voice clone requires exactly one reference recording");
  }
  const { source } = block;
  const options = cloneOptions(input, block);
  if (source.type === "base64") {
    const data = source.data.trim();
    if (!data) throw new GenerationValidationError("Voice clone requires non-empty audio data");
    return { model, type: "clone", audio: { data }, ...options };
  }
  let url: URL;
  try {
    url = new URL(source.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      throw new Error();
    }
  } catch {
    throw new GenerationValidationError("Voice clone requires an HTTP(S) audio URL without embedded credentials");
  }
  return { model, type: "clone", audio: { url: url.href }, ...options };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseBody(text: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(text);
    return isRecord(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : undefined;
}

function cloneFailure(
  reason: string,
  response?: Response,
  body?: Record<string, unknown>,
  unconfirmed = true,
): GenerationError {
  const headers = response && extractGenerationResultHeaderFields(response.headers);
  const requestId =
    safeToken(extractGenerationResultFields(body)?.requestId) ??
    safeToken(headers?.requestId) ??
    safeToken(headers?.oneApiRequestId);
  const code = isRecord(body?.error) ? safeToken(body.error.code) : undefined;
  const id = safeToken(body?.id);
  const fields = [id && `reported voice ID: ${id}`, code && `code: ${code}`, requestId && `request ID: ${requestId}`]
    .filter(Boolean)
    .join(", ");
  const recovery = unconfirmed || id ? " Creation was not confirmed; check before retrying." : "";
  // Cohub may retry GenerationProviderError; clone creation is not idempotent.
  return new GenerationError(`Voice clone ${reason}${fields ? ` (${fields})` : ""}.${recovery}`);
}

async function generateAudioVoiceClone(input: GenerationAdapterInput) {
  const payload = buildPayload(input);
  let received: Response | undefined;
  const { response, text } = await fetchTextWithTimeout(
    async (url, init) => {
      received = await input.context.fetch(url, init);
      return received;
    },
    joinUrl(input.context.baseUrl, "/v1/audio/voices"),
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${input.context.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    REQUEST_TIMEOUT_MS,
  ).catch((error: unknown) => {
    const reason = error instanceof GenerationTimeoutError ? "timed out" : "could not complete the request";
    throw cloneFailure(reason, received);
  });

  const body = parseBody(text);
  if (!response.ok) {
    const unconfirmed = response.status >= 500 || response.status === 408;
    throw cloneFailure(`failed (HTTP ${response.status})`, response, body, unconfirmed);
  }
  const id = safeToken(body?.id);
  if (body?.object !== "audio.voice" || body.status !== "active" || !id) {
    throw cloneFailure("did not return a confirmed active voice", response, body);
  }
  return [{ type: "text" as const, text: id }];
}

export const audioVoiceCloneAdapter: GenerationAdapter = Object.assign(generateAudioVoiceClone, {
  validate(input: ResolvedGenerationRequest): void {
    buildPayload(input);
  },
});
