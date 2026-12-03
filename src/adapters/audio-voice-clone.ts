import {
  GenerationConfigError,
  GenerationError,
  GenerationTimeoutError,
  GenerationValidationError,
} from "../errors.js";
import { fetchTextWithTimeout, joinUrl } from "../http.js";
import type { GenerationAdapter, GenerationAdapterInput, ResolvedGenerationRequest } from "../types.js";

const REQUEST_TIMEOUT_MS = 210_000;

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
  if (source.type === "base64") {
    const data = source.data.trim();
    if (!data) throw new GenerationValidationError("Voice clone requires non-empty audio data");
    return { model, type: "clone", audio: { data } };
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
  return { model, type: "clone", audio: { url: url.href } };
}

function unconfirmedClone(reason: string): GenerationError {
  // Cohub may retry GenerationProviderError; clone creation is not idempotent.
  return new GenerationError(`Voice clone ${reason}. A voice may have been created; check before trying again.`);
}

async function generateAudioVoiceClone(input: GenerationAdapterInput) {
  const payload = buildPayload(input);
  const { response, text } = await fetchTextWithTimeout(
    input.context.fetch,
    joinUrl(input.context.baseUrl, "/v1/audio/voices"),
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${input.context.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    REQUEST_TIMEOUT_MS,
  ).catch((error: unknown) => {
    throw unconfirmedClone(error instanceof GenerationTimeoutError ? "timed out" : "could not complete the request");
  });

  if (!response.ok) {
    const reason = `failed (HTTP ${response.status})`;
    if (response.status >= 500 || response.status === 408) throw unconfirmedClone(reason);
    throw new GenerationError(`Voice clone ${reason}`);
  }

  let voice: unknown;
  try {
    voice = JSON.parse(text);
  } catch {
    throw unconfirmedClone("returned invalid JSON");
  }
  if (
    !voice ||
    typeof voice !== "object" ||
    !("object" in voice && voice.object === "audio.voice") ||
    !("provider" in voice && voice.provider === "inworld") ||
    !("status" in voice && voice.status === "active") ||
    !("id" in voice && typeof voice.id === "string" && voice.id && voice.id === voice.id.trim())
  ) {
    throw unconfirmedClone("did not return an active Inworld voice ID");
  }
  if ("models" in voice && (!Array.isArray(voice.models) || !voice.models.includes(payload.model))) {
    throw unconfirmedClone("did not confirm support for the TTS routing model");
  }
  return [{ type: "text" as const, text: voice.id }];
}

export const audioVoiceCloneAdapter: GenerationAdapter = Object.assign(generateAudioVoiceClone, {
  validate(input: ResolvedGenerationRequest): void {
    buildPayload(input);
  },
});
