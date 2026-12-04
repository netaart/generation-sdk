import {
  GenerationConfigError,
  GenerationError,
  GenerationTimeoutError,
  GenerationValidationError,
} from "../errors.js";
import { fetchTextWithTimeout, joinUrl } from "../http.js";
import { extractGenerationResultHeaderFields } from "../response-fields.js";
import type {
  GenerationAdapter,
  GenerationAdapterInput,
  GenerationContentBlock,
  ResolvedGenerationRequest,
} from "../types.js";

const VOICES_PATH = "/v1/audio/voices";
const REQUEST_TIMEOUT_MS = 210_000;

type Operation = "design" | "publish" | "list" | "get" | "capacity" | "delete";

type VoiceCall = {
  operation: Operation;
  path: string;
  method: "GET" | "POST" | "DELETE";
  id?: string;
  payload?: Record<string, unknown>;
};

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    Buffer.byteLength(value) <= 255 &&
    value !== "." &&
    value !== ".." &&
    // new-api matches the decoded path, so even an encoded slash would split the segment.
    !/[/\p{Cc}\p{Cs}]/u.test(value)
  );
}

function validateTag(tag: unknown): void {
  if (
    typeof tag !== "string" ||
    !tag ||
    tag.trim() !== tag ||
    Buffer.byteLength(tag) > 64 ||
    /["\\\p{Cc}]/u.test(tag)
  ) {
    throw new GenerationValidationError(
      "Voice tags must be 1–64 bytes with no surrounding whitespace, quotes, backslashes or control characters",
    );
  }
}

function voiceCall(input: ResolvedGenerationRequest): VoiceCall {
  const { adapter } = input.declaration;
  const { routingModel: model } = adapter;
  if (typeof model !== "string" || !model.trim()) {
    throw new GenerationConfigError("Voice management requires adapter.routingModel to name a TTS routing model");
  }
  const operation = adapter.operation ?? input.parameters.operation;
  const [block] = input.request.content;
  if (input.request.content.length !== 1 || block?.type !== "text" || !block.text.trim()) {
    throw new GenerationValidationError("Voice management requires exactly one non-empty text input");
  }
  const { text } = block;
  const query = new URLSearchParams({ model });
  switch (operation) {
    case "design": {
      const { preview_text, language, candidates, design_prompt_mode } = input.parameters;
      if (typeof preview_text !== "string" || !preview_text.trim()) {
        throw new GenerationValidationError("Voice design requires non-empty preview_text");
      }
      if (typeof language === "string" && (!language || language.trim() !== language)) {
        throw new GenerationValidationError(
          "Omit language for auto-detection, or provide a language tag without surrounding whitespace",
        );
      }
      return {
        operation,
        method: "POST",
        path: VOICES_PATH,
        payload: {
          model,
          type: "design",
          prompt: text,
          preview_text,
          language,
          candidates,
          ...(design_prompt_mode === undefined ? {} : { provider_options: { design_prompt_mode } }),
        },
      };
    }
    case "list":
    case "capacity": {
      if (text !== operation)
        throw new GenerationValidationError(`Use the literal text ${operation} for this operation`);
      if (operation === "list") {
        const { limit, page_token, tag } = input.parameters;
        if (tag !== undefined) validateTag(tag);
        if (typeof page_token === "string" && !page_token.trim()) {
          throw new GenerationValidationError("Omit page_token for the first page, or provide a non-empty token");
        }
        for (const [key, value] of Object.entries({ limit, page_token, tag })) {
          if (value !== undefined) query.set(key, String(value));
        }
      }
      const suffix = operation === "capacity" ? "/capacity" : "";
      return { operation, method: "GET", path: `${VOICES_PATH}${suffix}?${query}` };
    }
    case "publish":
    case "get":
    case "delete": {
      // `capacity` is a static GET route, not an addressable voice on that route.
      if (!validId(text) || (operation === "get" && text === "capacity")) {
        throw new GenerationValidationError("Provide the exact voice ID as a single path segment (no slash)");
      }
      const path = `${VOICES_PATH}/${encodeURIComponent(text)}`;
      if (operation === "publish") {
        const { tags } = input.parameters;
        if (Array.isArray(tags)) tags.forEach(validateTag);
        return {
          operation,
          id: text,
          method: "POST",
          path: `${path}/publish?${query}`,
          ...(tags === undefined ? {} : { payload: { tags } }),
        };
      }
      return { operation, id: text, method: operation === "get" ? "GET" : "DELETE", path: `${path}?${query}` };
    }
    default:
      throw new GenerationConfigError("Unsupported voice management operation");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseBody(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function voiceResult(value: unknown) {
  const voice = record(value);
  if (voice?.object !== "audio.voice" || !validId(voice.id)) return undefined;
  const { preview_audio, ...metadata } = voice;
  return { id: voice.id, status: voice.status, metadata, preview: record(preview_audio) };
}

function textBlock(value: unknown): GenerationContentBlock {
  return { type: "text", text: JSON.stringify(value) };
}

function parseOutput(call: VoiceCall, body: Record<string, unknown>): GenerationContentBlock[] | undefined {
  switch (call.operation) {
    case "design":
    case "list": {
      if (body.object !== "list" || !Array.isArray(body.data)) return undefined;
      if (body.next_page_token !== undefined && typeof body.next_page_token !== "string") return undefined;
      const { operation } = call;
      const previews: GenerationContentBlock[] = [];
      const ids = new Set<string>();
      const data = [];
      for (const item of body.data) {
        const voice = voiceResult(item);
        if (!voice) return undefined;
        const { id, status, metadata, preview } = voice;
        if (operation === "design") {
          const audio = preview?.data;
          const mediaType = preview?.content_type;
          if (
            status !== "draft" ||
            ids.has(id) ||
            typeof mediaType !== "string" ||
            !/^audio\/[\w.+-]+$/i.test(mediaType) ||
            typeof audio !== "string" ||
            audio.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)
          )
            return undefined;
          ids.add(id);
          previews.push({
            type: "audio",
            source: { type: "base64", mediaType, data: audio },
            meta: { role: "preview", voice_id: id },
          });
          data.push({ ...metadata, preview_output_index: previews.length });
        } else {
          data.push(metadata);
        }
      }
      if (operation === "design" && previews.length === 0) return undefined;
      return [textBlock({ object: body.object, data, next_page_token: body.next_page_token }), ...previews];
    }
    case "publish":
    case "get": {
      const voice = voiceResult(body);
      if (!voice || voice.id !== call.id || (call.operation === "publish" && voice.status !== "active"))
        return undefined;
      return [textBlock(voice.metadata)];
    }
    case "capacity": {
      const { object, provider, used, max } = body;
      const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
      if (object !== "audio.voice.capacity" || !count(used) || (max !== null && !count(max))) return undefined;
      return [textBlock({ object, provider, used, max })];
    }
    case "delete": {
      const { id, object, deleted, upstream_retained } = body;
      if (object !== "audio.voice.deleted" || id !== call.id || deleted !== true) return undefined;
      return [textBlock({ id, object, deleted, upstream_retained })];
    }
  }
}

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : undefined;
}

// Deliberately not a GenerationProviderError: callers such as the Cohub Worker retry some
// provider errors. A mutation may have succeeded (and design may have been billed) even on failure.
class VoiceManagementError extends GenerationError {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code: string | undefined,
    readonly requestId: string | undefined,
    readonly oneApiRequestId: string | undefined,
    readonly upstreamRequestId: string | undefined,
    readonly upstreamStatus: number | undefined,
  ) {
    super(message);
  }
}

function failure(call: VoiceCall, reason: string, response?: Response, body?: Record<string, unknown>) {
  const headers = response && extractGenerationResultHeaderFields(response.headers);
  const error = record(body?.error);
  const router = record(body?.new_api);
  const embeddedId =
    typeof error?.message === "string" ? /\(request id: ([\w.:-]+)\)$/.exec(error.message)?.[1] : undefined;
  const oneApiRequestId = safeToken(headers?.oneApiRequestId) ?? safeToken(embeddedId);
  const requestId =
    safeToken(body?.request_id) ?? safeToken(headers?.requestId) ?? safeToken(router?.request_id) ?? oneApiRequestId;
  const upstreamRequestId =
    safeToken(response?.headers.get("x-upstream-request-id")) ?? safeToken(router?.upstream_request_id);
  const status = response?.status;
  const upstream = router?.upstream_status;
  const upstreamStatus =
    typeof upstream === "number" && Number.isInteger(upstream) && upstream >= 100 && upstream <= 599
      ? upstream
      : undefined;
  const code = safeToken(error?.code);
  const ids = [...new Set([requestId, oneApiRequestId, upstreamRequestId].filter(Boolean))];
  const details = [
    status && `HTTP ${status}`,
    upstreamStatus !== undefined && upstreamStatus !== status && `upstream HTTP ${upstreamStatus}`,
    code && `code: ${code}`,
    ids.length && `request ID(s): ${ids.join(", ")}`,
  ]
    .filter(Boolean)
    .join("; ");
  const uncertain =
    call.method !== "GET" &&
    (status === undefined ||
      response?.ok ||
      [status, upstreamStatus].some((s) => s !== undefined && (s >= 500 || s === 408)));
  return new VoiceManagementError(
    `Voice ${call.operation} ${reason}${details ? ` (${details})` : ""}.${uncertain ? " Outcome not confirmed; check before retrying." : ""}`,
    status,
    code,
    requestId,
    oneApiRequestId,
    upstreamRequestId,
    upstreamStatus,
  );
}

async function generateVoiceManagement(input: GenerationAdapterInput): Promise<GenerationContentBlock[]> {
  const call = voiceCall(input);
  let received: Response | undefined;
  const { response, text } = await fetchTextWithTimeout(
    async (url, init) => {
      received = await input.context.fetch(url, init);
      return received;
    },
    joinUrl(input.context.baseUrl, call.path),
    {
      method: call.method,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${input.context.apiKey}`,
        ...(call.payload ? { "Content-Type": "application/json" } : {}),
      },
      ...(call.payload ? { body: JSON.stringify(call.payload) } : {}),
    },
    REQUEST_TIMEOUT_MS,
  ).catch((error: unknown) => {
    throw failure(
      call,
      error instanceof GenerationTimeoutError ? "timed out" : "could not complete the request",
      received,
    );
  });
  const body = parseBody(text);
  if (!response.ok || body?.error) throw failure(call, "failed", response, body);
  const output = body && parseOutput(call, body);
  if (!output) throw failure(call, "returned an invalid result", response, body);
  return output;
}

export const audioVoiceManagementAdapter: GenerationAdapter = Object.assign(generateVoiceManagement, {
  validate(input: ResolvedGenerationRequest): void {
    voiceCall(input);
  },
});
