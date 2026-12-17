import { describe, expect, it } from "vitest";
import {
  buildAudioTranscriptionPayload,
  parseAudioTranscriptionResponse,
} from "../../src/adapters/audio-transcription.js";
import {
  createGenerationClient,
  type GenerateRequest,
  type GenerationContentBlock,
  GenerationProviderError,
  GenerationValidationError,
} from "../../src/index.js";

const client = createGenerationClient();
const audio = (url: string): GenerationContentBlock => ({ type: "audio", source: { type: "url", url } });
const request = (parameters?: Record<string, unknown>): GenerateRequest => ({
  model: "volc.seedasr.auc",
  content: [audio("https://example.com/recording.WAV?signature=abc")],
  ...(parameters ? { parameters } : {}),
});

describe("audio transcription", () => {
  it("builds a JSON request from a validated declaration without an API key", () => {
    const resolved = client.validate(request({ language: "en-US" }));
    expect(resolved.parameters.max_wait).toBe(330);
    expect(buildAudioTranscriptionPayload(resolved)).toEqual({
      model: "volc.seedasr.auc",
      audio_url: "https://example.com/recording.WAV?signature=abc",
      audio_format: "wav",
      language: "en-US",
      response_format: "verbose_json",
    });
  });

  it("ignores text before and after audio without changing the provider payload", () => {
    const original = request({ language: "en-US" });
    const expected = buildAudioTranscriptionPayload(client.validate(original));
    const content: GenerationContentBlock[] = [
      { type: "text", text: "Transcribe this recording." },
      ...original.content,
      { type: "text", text: "Another prompt that must be ignored." },
    ];
    expect(buildAudioTranscriptionPayload(client.validate({ ...original, content }))).toEqual(expected);
  });

  it("rejects unsupported media even when text is present", () => {
    const original = request();
    const prompt: GenerationContentBlock = { type: "text", text: "Transcribe this recording." };
    const invalid: GenerationContentBlock[][] = [
      [prompt],
      [prompt, ...original.content, audio("https://example.com/second.wav")],
      [prompt, ...original.content, { type: "image", source: { type: "url", url: "https://example.com/image.png" } }],
      [prompt, ...original.content, { type: "video", source: { type: "url", url: "https://example.com/video.mp4" } }],
    ];
    for (const content of invalid) {
      expect(() => client.validate({ ...original, content })).toThrow(GenerationValidationError);
    }
  });

  it("accepts extensionless signed URLs with an explicit format", () => {
    const input = { ...request({ audio_format: "mp3" }), content: [audio("https://example.com/download?id=1")] };
    expect(buildAudioTranscriptionPayload(client.validate(input)).audio_format).toBe("mp3");
  });

  it.each([
    "file:///audio.wav",
    "data:audio/wav;base64,YQ==",
    "https://user:password@example.com/a.wav",
    "invalid",
    "https://example.com/download",
  ])("rejects URL %s", (url) => {
    expect(() => client.validate({ ...request(), content: [audio(url)] })).toThrow(GenerationValidationError);
  });

  it.each([
    { audio_format: "flac" },
    { language: " " },
    { max_wait: 0 },
    { max_wait: 1.5 },
    { prompt: "transcribe" },
    { stream: false },
    { temperature: 0 },
    { response_format: "text" },
  ])("rejects unsupported parameters %j", (parameters) => {
    expect(() => client.validate(request(parameters))).toThrow(GenerationValidationError);
  });

  it("rejects unsupported input blocks and metadata", () => {
    const invalid: GenerateRequest[] = [
      { ...request(), content: [] },
      { ...request(), content: [audio("https://example.com/a.wav"), audio("https://example.com/b.wav")] },
      { ...request(), content: [{ type: "text", text: "hello" }] },
      { ...request(), content: [{ type: "audio", source: { type: "base64", mediaType: "audio/wav", data: "YQ==" } }] },
      { ...request(), meta: { prompt: "ignored" } },
      { ...request(), content: [{ ...audio("https://example.com/a.wav"), meta: { role: "reference_audio" } }] },
    ];
    for (const input of invalid) expect(() => client.validate(input)).toThrow(GenerationValidationError);
  });

  it("preserves successful text, empty transcripts and second-based timestamps", () => {
    expect(
      parseAudioTranscriptionResponse({
        text: "hello",
        duration: 11,
        segments: [{ id: 0, start: 0.28, end: 10.36, text: "hello", tokens: [] }],
      }),
    ).toEqual({
      type: "text",
      text: "hello",
      meta: { duration: 11, segments: [{ start: 0.28, end: 10.36, text: "hello" }] },
    });
    expect(parseAudioTranscriptionResponse({ text: "", duration: 1 })).toEqual({
      type: "text",
      text: "",
      meta: { duration: 1, segments: [] },
    });
    expect(parseAudioTranscriptionResponse({ text: "", duration: 0 })).toEqual({
      type: "text",
      text: "",
      meta: { duration: 0, segments: [] },
    });
    expect(parseAudioTranscriptionResponse({ text: "", duration: 0, segments: [] })).toEqual({
      type: "text",
      text: "",
      meta: { duration: 0, segments: [] },
    });
    expect(parseAudioTranscriptionResponse({ task: "transcribe", duration: 29.27 })).toEqual({
      type: "text",
      text: "",
      meta: { duration: 29.27, segments: [] },
    });
    expect(parseAudioTranscriptionResponse({ task: "transcribe", duration: 29.27, segments: [] })).toEqual({
      type: "text",
      text: "",
      meta: { duration: 29.27, segments: [] },
    });
  });

  it.each([
    {},
    { duration: 0 },
    { duration: 29.27 },
    { task: "transcribe", duration: 0 },
    { task: "translate", duration: 29.27 },
    { duration: 29.27, error: { message: "transcription failed" } },
    { task: "transcribe", duration: 29.27, error: { message: "transcription failed" } },
    { text: "", duration: 0, error: { message: "transcription failed" } },
    { text: "hello", duration: 10, error: "transcription failed" },
    { text: "", duration: 10, success: false, message: "failed" },
    { text: "", duration: 10, status: "failed" },
    { text: "hello" },
    { text: "" },
    { text: 123, duration: 1 },
    { text: "hello", duration: 0 },
    { text: " ", duration: 0 },
    { text: "", duration: 0, segments: [{ text: "", start: 0, end: 0 }] },
    { text: "", duration: -1 },
    { text: "hello", duration: Number.NaN },
    { duration: 10, segments: [{ text: "hello", start: 0, end: 1 }] },
    { task: "transcribe", duration: 10, segments: [{ text: "hello", start: 0, end: 1 }] },
    { text: "hello", duration: 1, segments: {} },
    { text: "hello", duration: 1, segments: [{ text: "hello", start: -1, end: 1 }] },
    { text: "hello", duration: 1, segments: [{ text: "hello", start: 1, end: 0 }] },
  ])("rejects malformed response %j", (response) => {
    expect(() => parseAudioTranscriptionResponse(response)).toThrow(GenerationProviderError);
  });

  it("records sanitized diagnostics without leaking raw transcript text on schema validation failure", async () => {
    const rawBody = JSON.stringify({ text: "transcription-content-marker", duration: 0 });
    const mockFetch: typeof fetch = async () =>
      new Response(rawBody, {
        status: 200,
        headers: { "content-type": "application/json", "x-oneapi-request-id": "req-39307274" },
      });
    const authedClient = createGenerationClient({ apiKey: "test-key", fetch: mockFetch });
    let caught: unknown;
    try {
      await authedClient.generateResult(request());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GenerationProviderError);
    const providerError = caught as GenerationProviderError;
    expect(providerError.status).toBe(200);
    expect(providerError.body).toBeUndefined();
    expect(providerError.details).toEqual({
      requestId: "req-39307274",
      status: 200,
      reason: "Audio transcription response with zero duration requires empty text and no segments",
      fieldTypes: { text: "string", duration: "number" },
      duration: 0,
      segmentCount: 0,
    });
    const serialized = JSON.stringify({
      message: providerError.message,
      body: providerError.body,
      details: providerError.details,
    });
    expect(serialized).not.toContain("transcription-content-marker");
  });

  it("redacts segment transcript text and non-JSON 200 bodies from error records", async () => {
    const segmentErrorBody = JSON.stringify({
      text: "private-full-transcript",
      duration: 10,
      segments: [{ text: "private-segment-transcript", start: 5, end: 2 }],
    });
    const authedSegmentClient = createGenerationClient({
      apiKey: "test-key",
      fetch: async () =>
        new Response(segmentErrorBody, {
          status: 200,
          headers: { "content-type": "application/json", "x-request-id": "req-seg-1" },
        }),
    });
    await expect(authedSegmentClient.generateResult(request())).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(GenerationProviderError);
      const providerError = error as GenerationProviderError;
      expect(providerError.body).toBeUndefined();
      expect(providerError.details).toEqual({
        requestId: "req-seg-1",
        status: 200,
        reason: "Invalid transcription segment text or timestamps",
        fieldTypes: { text: "string", duration: "number", segments: "array" },
        duration: 10,
        segmentCount: 1,
        invalidSegmentIndex: 0,
        invalidSegmentFieldTypes: { text: "string", start: "number", end: "number" },
      });
      const serialized = JSON.stringify({
        message: providerError.message,
        body: providerError.body,
        details: providerError.details,
      });
      expect(serialized).not.toContain("private-full-transcript");
      expect(serialized).not.toContain("private-segment-transcript");
      return true;
    });

    const plainTextClient = createGenerationClient({
      apiKey: "test-key",
      fetch: async () =>
        new Response("private-plain-text-transcript", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "x-oneapi-request-id": "req-plain-1" },
        }),
    });
    await expect(plainTextClient.generateResult(request())).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(GenerationProviderError);
      const providerError = error as GenerationProviderError;
      expect(providerError.body).toBeUndefined();
      expect(providerError.details).toEqual({
        requestId: "req-plain-1",
        status: 200,
        reason: "Audio transcription returned invalid JSON",
        contentType: "text/plain",
        bodyLength: "private-plain-text-transcript".length,
      });
      expect(JSON.stringify(providerError)).not.toContain("private-plain-text-transcript");
      return true;
    });
  });
});
