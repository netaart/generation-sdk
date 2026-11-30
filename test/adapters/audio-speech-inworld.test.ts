import { describe, expect, it, vi } from "vitest";
import {
  createGenerationClient,
  type GenerateRequest,
  GenerationConfigError,
  type GenerationModelDeclaration,
  MODEL_SCHEMA,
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

function customClient(models: GenerationModelDeclaration[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = createGenerationClient({
    models,
    includeBuiltinModels: false,
    apiKey: "key",
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return routerSuccess();
    }) as typeof fetch,
  });
  return { calls, client };
}

function body(call: { init: RequestInit } | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init.body)) as Record<string, unknown>;
}

function request(model: string, overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return { model, content: [{ type: "text", text: TEXT }], ...overrides };
}

// What the temporary model-scoped release exported: no adapter.dialect and no maxChars.
function legacyInworldDeclaration(model: string): GenerationModelDeclaration {
  return {
    schema: MODEL_SCHEMA,
    model,
    adapter: { type: "openai.audioSpeech" },
    content: { input: [{ type: "text", required: true, min: 1, max: 1 }] },
    parameters: { voice: { type: "string", default: "Dennis" } },
  };
}

// Prod platform declarations for qwen/scene3 predate adapter.dialect.
function legacyQwenDeclaration(): GenerationModelDeclaration {
  return {
    schema: MODEL_SCHEMA,
    model: "qwen-audio-3.1-tts-flash",
    adapter: { type: "openai.audioSpeech" },
    content: {
      input: [
        { type: "text", required: true, min: 1, max: 1 },
        { type: "audio", required: false, max: 1, sources: ["url"] },
      ],
    },
    meta: { fields: { voice_prompt: { type: "string", optional: true } } },
    parameters: {
      instructions: { type: "string", optional: true },
      seed: { type: "integer", optional: true },
    },
  };
}

function legacyScene3Declaration(): GenerationModelDeclaration {
  return {
    schema: MODEL_SCHEMA,
    model: "scene3",
    adapter: { type: "openai.audioSpeech" },
    content: { input: [{ type: "text", required: true, min: 1, max: 1 }] },
    parameters: {
      drama_value: { type: "number", optional: true, default: 0.5 },
      seed: { type: "integer", optional: true },
      normalize: { type: "boolean", optional: true },
    },
  };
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
});

describe("openai.audioSpeech openai dialect", () => {
  const declaration = {
    schema: MODEL_SCHEMA,
    model: "my-openai-tts",
    adapter: { type: "openai.audioSpeech", dialect: "openai" },
    content: { input: [{ type: "text", required: true, min: 1, max: 1, maxChars: 10 }] },
    parameters: {
      voice: { type: "string", default: "alloy" },
      speed: { type: "number", optional: true, min: 0.25, max: 4 },
      response_format: { type: "string", optional: true, enum: ["mp3", "opus"] },
      instructions: { type: "string", optional: true },
    },
  } satisfies GenerationModelDeclaration;

  it("sends the OpenAI speech shape from the declaration alone", async () => {
    const { client, calls } = customClient([declaration]);

    await client.generate({
      model: "my-openai-tts",
      content: [{ type: "text", text: "hello" }],
      parameters: { speed: 1.1, response_format: "opus", instructions: "  calm  " },
    });

    expect(body(calls[0])).toMatchObject({
      model: "my-openai-tts",
      input: "hello",
      voice: "alloy",
      speed: 1.1,
      response_format: "opus",
      instructions: "calm",
    });
  });

  it("does not send the internal operation selector to the speech provider", async () => {
    const operationDeclaration = {
      ...declaration,
      parameters: {
        ...declaration.parameters,
        operation: { type: "string", enum: ["speak"], default: "speak" },
      },
      operations: {
        speak: { parameters: { speed: { type: "number", default: 1 } } },
      },
    } satisfies GenerationModelDeclaration;
    const { client, calls } = customClient([operationDeclaration]);

    await client.generate({
      model: "my-openai-tts",
      content: [{ type: "text", text: "hello" }],
      parameters: { operation: "speak" },
    });

    expect(body(calls[0])).toEqual({ model: "my-openai-tts", input: "hello", voice: "alloy", speed: 1 });
  });

  it("enforces maxChars from the declaration", () => {
    const client = createGenerationClient({ models: [declaration], includeBuiltinModels: false, apiKey: "key" });
    const validate = (text: string) => () =>
      client.validate({ model: "my-openai-tts", content: [{ type: "text", text }] });
    expect(validate("a".repeat(10))).not.toThrow();
    expect(validate("a".repeat(11))).toThrow(/10/);
  });

  it("rejects an unknown dialect", () => {
    const client = createGenerationClient({
      models: [{ ...declaration, adapter: { type: "openai.audioSpeech", dialect: "bogus" } }],
      includeBuiltinModels: false,
      apiKey: "key",
    });
    expect(() => client.validate({ model: "my-openai-tts", content: [{ type: "text", text: "hello" }] })).toThrow(
      GenerationConfigError,
    );
  });
});

describe("openai.audioSpeech legacy declarations without adapter.dialect", () => {
  it.each(["inworld-tts-2", "inworld-tts-2-flash"])("keeps %s working", async (model) => {
    const { client, calls } = customClient([legacyInworldDeclaration(model)]);

    await client.generate({ model, content: [{ type: "text", text: TEXT }] });
    expect(body(calls[0])).toMatchObject({ model, input: TEXT, voice: "Dennis" });
  });

  it("keeps qwen on the qwen payload", async () => {
    const { client, calls } = customClient([legacyQwenDeclaration()]);

    await client.generate({
      model: "qwen-audio-3.1-tts-flash",
      content: [{ type: "text", text: TEXT }],
      meta: { voice_prompt: "a warm voice" },
    });
    expect(body(calls[0])).toMatchObject({ metadata: { voice_prompt: "a warm voice" } });
  });

  it("keeps scene3 on the scene3 payload", async () => {
    const { client, calls } = customClient([legacyScene3Declaration()]);

    await client.generate({
      model: "scene3",
      content: [{ type: "text", text: TEXT }],
      parameters: { drama_value: 0.8 },
    });
    expect(body(calls[0])).toMatchObject({ metadata: { drama_value: 0.8 } });
  });
});

describe("openai.audioSpeech Inworld validation", () => {
  const client = createGenerationClient({ apiKey: "key", fetch: vi.fn() as unknown as typeof fetch });

  it("rejects instructions on inworld-tts-2-flash, which does not declare them", () => {
    expect(() => client.validate(request("inworld-tts-2-flash", { parameters: { instructions: "slowly" } }))).toThrow(
      /instructions/,
    );
  });

  it("rejects request metadata, which the Inworld payload does not use", () => {
    expect(() => client.validate(request("inworld-tts-2", { meta: { voice_prompt: "a warm voice" } }))).toThrow(
      /request\.meta/,
    );
  });

  it("rejects an empty voice", () => {
    expect(() => client.validate(request("inworld-tts-2", { parameters: { voice: "  " } }))).toThrow(/voice/);
  });

  it.each([
    ["accepts 4,000 BMP characters", "a".repeat(4000), true],
    ["rejects 4,001 BMP characters", "a".repeat(4001), false],
    ["accepts 2,000 emoji (4,000 UTF-16 code units)", "😀".repeat(2000), true],
    ["rejects 2,001 emoji", "😀".repeat(2001), false],
  ])("%s", (_label, text, accepted) => {
    const validate = () => client.validate(request("inworld-tts-2", { content: [{ type: "text", text }] }));
    if (accepted) expect(validate).not.toThrow();
    else expect(validate).toThrow(/4000/);
  });
});
