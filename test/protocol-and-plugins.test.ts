import { describe, expect, it, vi } from "vitest";
import {
  createGenerationClient,
  GenerationError,
  GenerationProviderError,
  GenerationTimeoutError,
  GenerationValidationError,
  parseGenerationModelDeclaration,
} from "../src/index.js";
import { createAdapterFromPreset, defineGenerationPlugin } from "../src/plugin.js";
import { isPublicGenerationModelDeclaration } from "../src/validation-entry.js";

describe("YAML declarative HTTP protocol drivers and plugins", () => {
  it("executes a pure-YAML http.request JSON model and strips sdkOnly parameters from wire body", async () => {
    const yaml = `
schema: neta.generation.model.v1
model: custom-flux-pro
category: image
adapter:
  type: http.request
  upstreamModel: flux-pro-1.1-ultra
  request:
    method: POST
    path: /v1/custom/images
    headers:
      X-Provider-Feature: ultra
    body:
      $spread:
        - $parameters
        - $meta
      model: $upstreamModel
      prompt: $prompt
      reference_urls:
        $mapMedia:
          types: [image]
          omitEmpty: true
          item: $item.url
  response:
    expect:
      field: response.code
      equals: 0
    errorMessage: message
  output:
    - forEach: data.images[]
      extract:
        - type: image
          url: url
          meta:
            seed: root.data.seed
            width: width
content:
  input:
    - type: text
      required: true
      min: 1
      max: 4
    - type: image
      required: false
      max: 4
      sources: [url]
parameters:
  aspect_ratio:
    type: string
    optional: true
    default: "16:9"
    enum: ["16:9", "1:1", "9:16"]
  internal_hint:
    type: string
    optional: true
    default: fast
    sdkOnly: true
meta:
  fields:
    safety_tolerance:
      type: integer
      optional: true
      min: 1
      max: 6
`;
    const declaration = parseGenerationModelDeclaration(yaml, "custom-flux-pro.yaml");
    const { adapter: _adapter, ...publicDecl } = declaration;
    expect(isPublicGenerationModelDeclaration(publicDecl)).toBe(true);

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              seed: 42,
              images: [{ url: "https://cdn.example.com/1.png", width: 1920 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-99" } },
        );
      }) as typeof fetch,
    });

    const validated = client.validate({
      model: "custom-flux-pro",
      content: [
        { type: "text", text: "cinematic mountain sunrise" },
        { type: "image", source: { type: "url", url: "https://cdn.example.com/ref.png" } },
      ],
      meta: { safety_tolerance: 4 },
    });
    expect(validated.parameters).toEqual({ aspect_ratio: "16:9", internal_hint: "fast" });

    const result = await client.generateResult({
      model: "custom-flux-pro",
      content: [
        { type: "text", text: "cinematic mountain sunrise" },
        { type: "image", source: { type: "url", url: "https://cdn.example.com/ref.png" } },
      ],
      meta: { safety_tolerance: 4 },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://router.neta.art/v1/custom/images");
    const sentBody = JSON.parse(String(calls[0]?.init.body));
    expect(sentBody).toEqual({
      aspect_ratio: "16:9",
      safety_tolerance: 4,
      model: "flux-pro-1.1-ultra",
      prompt: "cinematic mountain sunrise",
      reference_urls: ["https://cdn.example.com/ref.png"],
    });
    expect(sentBody).not.toHaveProperty("internal_hint");
    expect(result.requestId).toBe("req-99");
    expect(result.content).toEqual([
      {
        type: "image",
        source: { type: "url", url: "https://cdn.example.com/1.png" },
        meta: { seed: 42, width: 1920 },
      },
    ]);
  });

  it("auto-detects binary HTTP responses for synchronous TTS or image endpoints in YAML", async () => {
    const yaml = `
schema: neta.generation.model.v1
model: custom-binary-tts
adapter:
  type: http.request
  request:
    method: POST
    path: /v1/audio/speech
    body:
      model: $model
      input: $firstText
      voice: $parameters.voice
  output:
    - type: audio
      base64: base64
      mediaType: mediaType
content:
  input:
    - type: text
      required: true
      min: 1
      max: 1
      maxChars: 500
parameters:
  voice:
    type: string
    optional: true
    default: alloy
`;
    const declaration = parseGenerationModelDeclaration(yaml, "custom-binary-tts.yaml");
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]);
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async () =>
        new Response(audioBytes, {
          status: 200,
          headers: { "content-type": "audio/mpeg; charset=binary" },
        })) as typeof fetch,
    });

    const output = await client.generate({
      model: "custom-binary-tts",
      content: [{ type: "text", text: "Hello declarative audio" }],
    });
    expect(output).toEqual([
      {
        type: "audio",
        source: {
          type: "base64",
          mediaType: "audio/mpeg",
          data: Buffer.from(audioBytes).toString("base64"),
        },
      },
    ]);
  });

  it("supports multipart FormData encoding with arrays and base64 blobs in http.request", async () => {
    const yaml = `
schema: neta.generation.model.v1
model: custom-multipart-edit
adapter:
  type: http.request
  request:
    method: POST
    path: /v1/images/edits
    encoding: multipart
    body:
      model: $model
      prompt: $prompt
      tags: ["portrait", "studio"]
      image:
        $base64: $media.first.data
        mediaType: $media.first.mediaType
        filename: input.png
  output:
    - type: image
      url: data.0.url
content:
  input:
    - type: text
      required: true
    - type: image
      required: true
      max: 1
      sources: [base64]
`;
    const declaration = parseGenerationModelDeclaration(yaml, "custom-multipart-edit.yaml");
    let capturedForm: FormData | undefined;
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedForm = init?.body as FormData;
        return new Response(JSON.stringify({ data: [{ url: "https://cdn.example.com/edited.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const output = await client.generate({
      model: "custom-multipart-edit",
      content: [
        { type: "text", text: "relight warmly" },
        { type: "image", source: { type: "base64", mediaType: "image/png", data: "aGVsbG8=" } },
      ],
    });

    expect(capturedForm).toBeInstanceOf(FormData);
    expect(capturedForm?.get("prompt")).toBe("relight warmly");
    expect(capturedForm?.getAll("tags")).toEqual(["portrait", "studio"]);
    const uploaded = capturedForm?.get("image");
    expect(uploaded).toBeInstanceOf(File);
    expect((uploaded as File).name).toBe("input.png");
    expect(output).toEqual([{ type: "image", source: { type: "url", url: "https://cdn.example.com/edited.png" } }]);
  });

  it("executes http.poll with transient poll error recovery and task timeout metadata", async () => {
    vi.useFakeTimers();
    const yaml = `
schema: neta.generation.model.v1
model: custom-video-poll
category: video
adapter:
  type: http.poll
  submit:
    method: POST
    path: /v1/videos/tasks
    body:
      model: $model
      prompt: $prompt
      duration: $parameters.duration
  taskId: [data.task_id, task_id]
  poll:
    method: GET
    path: /v1/videos/tasks/\${taskId}
    intervalSec:
      param: poll_interval
      default: 1
    maxWaitSec:
      param: max_wait
      default: 30
    transientErrors:
      retryStatuses: [429, 502, 503]
      maxConsecutive: 3
    status:
      path: data.status
      succeeded: [succeeded]
      failed: [failed]
  output:
    - type: video
      url: data.video_url
      meta:
        task_id: $taskId
content:
  input:
    - type: text
      required: true
parameters:
  duration:
    type: integer
    optional: true
    default: 5
    values: [5, 10]
  poll_interval:
    type: integer
    optional: true
    default: 1
    sdkOnly: true
  max_wait:
    type: integer
    optional: true
    default: 30
    sdkOnly: true
`;
    const declaration = parseGenerationModelDeclaration(yaml, "custom-video-poll.yaml");
    let pollCount = 0;
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/v1/videos/tasks")) {
          return new Response(JSON.stringify({ data: { task_id: "vid-123" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ message: "gateway busy" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        if (pollCount === 2) {
          return new Response(JSON.stringify({ data: { status: "processing" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ data: { status: "succeeded", video_url: "https://cdn.example.com/vid.mp4" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    try {
      const promise = client.generate({
        model: "custom-video-poll",
        content: [{ type: "text", text: "ocean waves" }],
        parameters: { duration: 10 },
      });
      await vi.advanceTimersByTimeAsync(3500);
      const output = await promise;
      expect(pollCount).toBe(3);
      expect(output).toEqual([
        {
          type: "video",
          source: { type: "url", url: "https://cdn.example.com/vid.mp4" },
          meta: { task_id: "vid-123" },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws base GenerationError (not GenerationProviderError) when retryable is false", async () => {
    const yaml = `
schema: neta.generation.model.v1
model: non-retryable-action
adapter:
  type: http.request
  retryable: false
  request:
    method: POST
    path: /v1/billing-sensitive-op
    body:
      prompt: $prompt
  output:
    - type: text
      text: result
content:
  input:
    - type: text
      required: true
`;
    const declaration = parseGenerationModelDeclaration(yaml, "non-retryable.yaml");
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: "upstream non-idempotent failure" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    let caught: unknown;
    try {
      await client.generate({
        model: "non-retryable-action",
        content: [{ type: "text", text: "run once" }],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GenerationError);
    expect(caught).not.toBeInstanceOf(GenerationProviderError);
    expect(caught).not.toBeInstanceOf(GenerationTimeoutError);
    expect((caught as Error).message).toContain("upstream non-idempotent failure");
  });

  it("registers custom presets, adapters, validators, and sourceResolver via GenerationPlugin", async () => {
    const customPlugin = defineGenerationPlugin({
      name: "acme-provider-plugin",
      presets: {
        "acme.simpleImage": (adapterCfg, decl) => ({
          type: "http.request",
          request: {
            method: "POST",
            path: typeof adapterCfg.endpoint === "string" ? adapterCfg.endpoint : "/v1/acme/image",
            body: {
              model: decl.model,
              prompt: "$prompt",
              image_url: "$media.first.url",
            },
          },
          output: [{ type: "image", url: "result_url" }],
        }),
      },
      validators: {
        "acme.forbidWord": (resolved, options) => {
          const banned = typeof options?.word === "string" ? options.word : "forbidden";
          const text = resolved.request.content
            .filter((b): b is Extract<(typeof resolved.request.content)[number], { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join(" ");
          if (text.includes(banned)) {
            throw new GenerationValidationError(`Prompt contains banned word: ${banned}`);
          }
        },
      },
      sourceResolver: async (source) =>
        source.type === "url" ? source.url.replace("s3://bucket/", "https://signed.example.com/") : source.data,
    });

    expect(typeof createAdapterFromPreset).toBe("function");

    const yaml = `
schema: neta.generation.model.v2
model: acme-v1
adapter:
  type: acme.simpleImage
  endpoint: /v2/acme/render
validators:
  - type: acme.forbidWord
    options:
      word: spoiler
content:
  input:
    - type: text
      required: true
    - type: image
      required: false
      max: 1
      sources: [url]
`;
    const declaration = parseGenerationModelDeclaration(yaml, "acme-v1.yaml");
    let capturedBody: Record<string, unknown> | undefined;
    const client = createGenerationClient({
      apiKey: "key",
      models: [declaration],
      includeBuiltinModels: false,
      plugins: [customPlugin],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result_url: "https://cdn.example.com/acme.png" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    expect(() =>
      client.validate({
        model: "acme-v1",
        content: [{ type: "text", text: "contains spoiler text" }],
      }),
    ).toThrow("Prompt contains banned word: spoiler");

    const out = await client.generate({
      model: "acme-v1",
      content: [
        { type: "text", text: "clean prompt" },
        { type: "image", source: { type: "url", url: "s3://bucket/input.png" } },
      ],
    });
    expect(capturedBody).toEqual({
      model: "acme-v1",
      prompt: "clean prompt",
      image_url: "https://signed.example.com/input.png",
    });
    expect(out).toEqual([{ type: "image", source: { type: "url", url: "https://cdn.example.com/acme.png" } }]);
  });
});
