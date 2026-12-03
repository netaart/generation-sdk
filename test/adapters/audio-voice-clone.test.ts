import { expect, it, vi } from "vitest";
import {
  createGenerationClient,
  type GenerateRequest,
  GenerationError,
  GenerationProviderError,
} from "../../src/index.js";

const sampleUrl = "https://example.com/reference.wav?signature=private-sample";
const request: GenerateRequest = {
  model: "inworld-voice-clone",
  content: [{ type: "audio", source: { type: "url", url: sampleUrl } }],
};

it.each<{ failure: string; respond: typeof fetch }>([
  {
    failure: "HTTP 502",
    respond: async () => Response.json({ error: { message: sampleUrl, type: "upstream_error" } }, { status: 502 }),
  },
  { failure: "invalid JSON", respond: async () => new Response(sampleUrl) },
  {
    failure: "inactive voice",
    respond: async () =>
      Response.json({ object: "audio.voice", provider: "inworld", id: "fixture", status: "pending" }),
  },
  {
    failure: "unreadable response body",
    respond: async () =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new Error(sampleUrl)) })),
  },
  {
    failure: "timeout",
    respond: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(sampleUrl)), { once: true });
      }),
  },
])("does not expose a retryable provider error after $failure", async ({ respond }) => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn(respond);
    const client = createGenerationClient({ apiKey: "test", fetch });
    const failure = client.generateResult(request).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await failure;

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(GenerationError);
    expect(error).not.toBeInstanceOf(GenerationProviderError);
    expect(error).toHaveProperty("message", expect.stringContaining("A voice may have been created"));
    expect(error).not.toHaveProperty("message", expect.stringContaining(sampleUrl));
    expect(error).not.toHaveProperty("cause");
  } finally {
    vi.useRealTimers();
  }
});
