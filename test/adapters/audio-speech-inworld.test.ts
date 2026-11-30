import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createGenerationClient,
  type GenerateRequest,
  GenerationValidationError,
  getBuiltinGenerationModel,
  readGenerationModelDeclarationsFromDirectory,
} from "../../src/index.js";

const TEXT = "Welcome back! Your order shipped this morning.";

function routerSuccess(body: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      url: "https://router-files.neta.art/files/request/output.mp3",
      content_type: "audio/mpeg",
      media_type: "audio",
      size: 23424,
      usage: { cost: 0.00115 },
      ...body,
    }),
    { status: 200, headers: { "content-type": "application/json", "x-request-id": "router-request" } },
  );
}

function recordingClient(responseFactory: () => Response = () => routerSuccess()) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return responseFactory();
  };
  return { calls, client: createGenerationClient({ apiKey: "secret-key", fetch: fetchMock as typeof fetch }) };
}

function body(call: { init: RequestInit } | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init.body)) as Record<string, unknown>;
}

function request(model: string, overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return { model, content: [{ type: "text", text: TEXT }], ...overrides };
}

describe("openai.audioSpeech Inworld requests", () => {
  it.each(["inworld-tts-2", "inworld-tts-2-flash"])("%s sends the declared default voice", async (model) => {
    const { client, calls } = recordingClient();
    const output = await client.generate(request(model));

    expect(calls[0]?.url).toBe("https://router.neta.art/v1/audio/speech");
    expect(body(calls[0])).toEqual({ model, input: TEXT, voice: "Dennis" });
    expect(output).toEqual([
      {
        type: "audio",
        source: { type: "url", url: "https://router-files.neta.art/files/request/output.mp3" },
        meta: { content_type: "audio/mpeg", size: 23424, request_id: "router-request" },
      },
    ]);
  });

  it("sends voice, speed, response_format and trimmed instructions on inworld-tts-2", async () => {
    const { client, calls } = recordingClient();
    await client.generate(
      request("inworld-tts-2", {
        parameters: { voice: " Xiaoyin ", speed: 1.2, response_format: "wav", instructions: "  温柔一点。\n" },
      }),
    );
    expect(body(calls[0])).toEqual({
      model: "inworld-tts-2",
      input: TEXT,
      voice: "Xiaoyin",
      speed: 1.2,
      response_format: "wav",
      instructions: "温柔一点。",
    });
  });

  it("keeps the text exactly as written, cues included", async () => {
    const { client, calls } = recordingClient();
    const text = '  [whisper] Quiet now. <break time="1s" /> [laugh] Gotcha.\n';
    await client.generate(request("inworld-tts-2", { content: [{ type: "text", text }] }));
    expect(body(calls[0])?.input).toBe(text);
  });

  it("reports the router's usage.cost as the result cost", async () => {
    const { client } = recordingClient();
    const result = await client.generateResult(request("inworld-tts-2-flash"));
    expect(result.cost).toBe(0.00115);
    expect(result.requestId).toBe("router-request");
  });
});

describe("openai.audioSpeech Inworld validation", () => {
  const client = createGenerationClient({ apiKey: "key", fetch: vi.fn() as unknown as typeof fetch });

  it("refuses instructions on inworld-tts-2-flash, which does not declare them", () => {
    expect(() => client.validate(request("inworld-tts-2-flash", { parameters: { instructions: "slowly" } }))).toThrow(
      "Unknown parameter: instructions",
    );
  });

  it("refuses instructions on inworld-tts-2-flash in the adapter hook when a declaration adds them", () => {
    const declaration = getBuiltinGenerationModel("inworld-tts-2-flash");
    if (!declaration) throw new Error("inworld-tts-2-flash declaration is unavailable");
    declaration.parameters = { ...declaration.parameters, instructions: { type: "string", optional: true } };
    const client = createGenerationClient({ models: [declaration], includeBuiltinModels: false, apiKey: "key" });
    expect(() => client.validate(request("inworld-tts-2-flash", { parameters: { instructions: "slowly" } }))).toThrow(
      "inworld-tts-2-flash does not support instructions; use inworld-tts-2",
    );
  });

  it("refuses reference audio", () => {
    expect(() =>
      client.validate(
        request("inworld-tts-2", {
          content: [
            { type: "text", text: TEXT },
            { type: "audio", source: { type: "url", url: "https://example.com/ref.mp3" } },
          ],
        }),
      ),
    ).toThrow(GenerationValidationError);
  });

  it.each([
    { label: "voice_prompt meta", overrides: { meta: { voice_prompt: "a warm voice" } } },
    { label: "unknown parameter", overrides: { parameters: { stream_format: "sse" } } },
    { label: "speed above range", overrides: { parameters: { speed: 1.6 } } },
    { label: "speed below range", overrides: { parameters: { speed: 0.4 } } },
    { label: "pcm format", overrides: { parameters: { response_format: "pcm" } } },
    { label: "empty voice", overrides: { parameters: { voice: "  " } } },
  ])("refuses $label before fetch", ({ overrides }) => {
    expect(() => client.validate(request("inworld-tts-2", overrides as Partial<GenerateRequest>))).toThrow(
      GenerationValidationError,
    );
  });

  it("counts UTF-16 code units: 4,000 BMP characters fit and 4,001 do not", () => {
    const text = "a".repeat(4000);
    expect(() => client.validate(request("inworld-tts-2", { content: [{ type: "text", text }] }))).not.toThrow();
    expect(() => client.validate(request("inworld-tts-2", { content: [{ type: "text", text: `${text}a` }] }))).toThrow(
      "inworld-tts-2 input must be at most 4000 characters",
    );
  });

  it("counts an emoji as two UTF-16 code units, so 2,000 emoji fit and 2,001 do not", () => {
    const emoji = "😀".repeat(2000);
    expect(() => client.validate(request("inworld-tts-2", { content: [{ type: "text", text: emoji }] }))).not.toThrow();
    expect(() =>
      client.validate(request("inworld-tts-2", { content: [{ type: "text", text: `${emoji}😀` }] })),
    ).toThrow("inworld-tts-2 input must be at most 4000 characters");
  });

  it("validates every declared example", () => {
    for (const model of ["inworld-tts-2", "inworld-tts-2-flash"]) {
      const declaration = getBuiltinGenerationModel(model);
      expect(declaration?.examples?.length).toBeGreaterThan(0);
      for (const example of declaration?.examples ?? []) {
        expect(() => client.validate(example.request)).not.toThrow();
      }
    }
  });
});

describe("Inworld declarations", () => {
  it("ships models/*.yaml identical to the built-in declarations", async () => {
    const files = await readGenerationModelDeclarationsFromDirectory(join(process.cwd(), "models"));
    for (const model of ["inworld-tts-2", "inworld-tts-2-flash"]) {
      expect(files.find((declaration) => declaration.model === model)).toEqual(getBuiltinGenerationModel(model));
    }
  });

  it("declares instructions only on inworld-tts-2 and no category, like other speech models", () => {
    expect(getBuiltinGenerationModel("inworld-tts-2")?.parameters?.instructions).toBeDefined();
    expect(getBuiltinGenerationModel("inworld-tts-2-flash")?.parameters?.instructions).toBeUndefined();
    expect(getBuiltinGenerationModel("inworld-tts-2")?.category).toBeUndefined();
  });

  it("documents both models in the README", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf8");
    expect(readme).toContain("### Inworld TTS 2");
    expect(readme).toContain("- `inworld-tts-2-flash`");
  });
});
