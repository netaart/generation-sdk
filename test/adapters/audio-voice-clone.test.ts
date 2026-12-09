import { expect, it, vi } from "vitest";
import {
  createGenerationClient,
  type GenerateRequest,
  GenerationError,
  GenerationProviderError,
  type GenerationSource,
  GenerationValidationError,
} from "../../src/index.js";

const sampleUrl = "https://example.com/reference.wav?signature=private-sample";
const voiceId = "Workspace__CaseSensitiveId";
const urlSource = { type: "url", url: sampleUrl } as const;
const request = (
  source: GenerationSource = urlSource,
  meta?: Record<string, unknown>,
  parameters?: Record<string, unknown>,
): GenerateRequest => ({
  model: "inworld-voice-clone",
  content: [{ type: "audio", source, ...(meta ? { meta } : {}) }],
  ...(parameters ? { parameters } : {}),
});

const cloneParameters = { language: "zh-CN", tags: ["managed-cache"], remove_background_noise: false };
const transcript = "Welcome to the harbor. The weather is clear today.";

it.each<{ input: string; source: GenerationSource; audio: object }>([
  { input: "URL", source: urlSource, audio: { url: sampleUrl } },
  {
    input: "inline",
    source: { type: "base64", mediaType: "audio/wav", data: "UklGRg==" },
    audio: { data: "UklGRg==" },
  },
])("maps clone options for $input audio and returns the raw active voice ID", async ({ source, audio }) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ object: "audio.voice", id: voiceId, status: "active" }),
  );
  const client = createGenerationClient({ apiKey: "test", baseUrl: "https://gateway.example", fetch });

  await expect(
    client.generateResult(
      request(source, { role: "reference_audio", text: transcript, extra: "ignored" }, cloneParameters),
    ),
  ).resolves.toEqual({
    content: [{ type: "text", text: voiceId }],
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://gateway.example/v1/audio/voices",
    expect.objectContaining({ method: "POST", redirect: "error" }),
  );
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    model: "inworld-tts-2-flash",
    type: "clone",
    audio,
    language: "zh-CN",
    tags: ["managed-cache"],
    transcription: transcript,
    provider_options: { remove_background_noise: false },
  });
});

it("maps Cohub request meta.text to the new-api transcription field", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ object: "audio.voice", id: voiceId, status: "active" }),
  );
  const client = createGenerationClient({ apiKey: "test", fetch });
  const inputs: GenerateRequest[] = [
    { ...request(), meta: { text: transcript }, parameters: cloneParameters },
    { ...request(), metadata: { text: transcript }, parameters: cloneParameters },
    {
      ...request(),
      meta: { text: transcript },
      metadata: { text: transcript },
      parameters: cloneParameters,
    },
    {
      ...request(),
      meta: { text: undefined },
      metadata: { text: transcript },
      parameters: cloneParameters,
    },
    { ...request(urlSource, { text: transcript }), parameters: cloneParameters },
    { ...request(urlSource, { text: transcript }), meta: { text: transcript }, parameters: cloneParameters },
  ];

  for (const input of inputs) await client.generateResult(input);
  expect(fetch).toHaveBeenCalledTimes(inputs.length);
  for (const call of fetch.mock.calls) {
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      model: "inworld-tts-2-flash",
      type: "clone",
      audio: { url: sampleUrl },
      language: "zh-CN",
      tags: ["managed-cache"],
      transcription: transcript,
      provider_options: { remove_background_noise: false },
    });
  }
});

it("keeps the original clone request body when optional fields are omitted", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ object: "audio.voice", id: voiceId, status: "active" }),
  );
  const client = createGenerationClient({ apiKey: "test", fetch });

  await client.generate(request());
  expect(fetch.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({ model: "inworld-tts-2-flash", type: "clone", audio: { url: sampleUrl } }),
  );
});

it("rejects invalid clone options and audio transcripts before fetch", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createGenerationClient({ apiKey: "test", fetch });
  const conflicting: GenerateRequest = {
    ...request(urlSource, { text: "Audio block transcript." }),
    meta: { text: "Request transcript." },
  };
  await expect(client.generate(conflicting)).rejects.toThrow(
    "Voice clone request-level text and audio meta.text must match",
  );
  await expect(
    client.generate({
      ...request(urlSource, { text: "Audio block transcript." }),
      metadata: { text: "Legacy request transcript." },
    }),
  ).rejects.toThrow("Voice clone request-level text and audio meta.text must match");
  await expect(
    client.generate({ ...request(), meta: { text: "Current transcript." }, metadata: { text: "Legacy transcript." } }),
  ).rejects.toThrow("Voice clone transcript in meta.text and metadata.text must match");
  for (const input of [
    request(urlSource, undefined, { tags: ['invalid"tag'] }),
    request(urlSource, undefined, { tags: Array(21).fill("managed-cache") }),
    request(urlSource, undefined, { language: "  " }),
    request(urlSource, undefined, { language: " en-US" }),
    request(urlSource, { text: "  " }),
    request(urlSource, { text: 1 }),
    { ...request(), meta: { text: "  " } },
    { ...request(), metadata: { text: "  " } },
    {
      ...request(),
      meta: { text: undefined },
      metadata: { text: null },
    },
    { ...request(), meta: { transcript } },
    { ...request(), metadata: { transcript } },
  ]) {
    await expect(client.generate(input)).rejects.toBeInstanceOf(GenerationValidationError);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each<{ failure: string; respond: typeof fetch; expected: string }>([
  {
    failure: "HTTP 502",
    respond: async () =>
      Response.json(
        { error: { code: "upstream_error", message: sampleUrl }, request_id: sampleUrl },
        { status: 502, headers: { "x-oneapi-request-id": "req-502", "x-debug": "private-debug" } },
      ),
    expected: "failed (HTTP 502) (code: upstream_error, request ID: req-502)",
  },
  {
    failure: "response body timeout",
    respond: async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error(sampleUrl)), { once: true });
          },
        }),
        { headers: { "content-type": "application/json", "x-request-id": "req-timeout" } },
      ),
    expected: "timed out (request ID: req-timeout)",
  },
  {
    failure: "inactive voice",
    respond: async () => Response.json({ object: "audio.voice", id: voiceId, status: "pending" }),
    expected: `did not return a confirmed active voice (reported voice ID: ${voiceId})`,
  },
])("returns a sanitized, non-retryable error after $failure", async ({ respond, expected }) => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn(respond);
    const client = createGenerationClient({ apiKey: "test", fetch });
    const result = client.generateResult(request()).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await result;

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(GenerationError);
    expect(error).not.toBeInstanceOf(GenerationProviderError);
    expect(error).toHaveProperty(
      "message",
      `Voice clone ${expected}. Creation was not confirmed; check before retrying.`,
    );
    expect(error).not.toHaveProperty("cause");
  } finally {
    vi.useRealTimers();
  }
});
