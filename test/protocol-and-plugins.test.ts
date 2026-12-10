import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join, resolve } from "node:path";
import { arrayBuffer, json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { addUniqueRequiredMediaRoles, createCliMediaBlock } from "../src/cli/media-content.js";
import { writeOutputFiles } from "../src/cli/output-files.js";
import { resolvePluginSpecifier } from "../src/cli/plugin-specifier.js";
import { resolveThreeDOutputExtension } from "../src/cli/three-d-output.js";
import {
  createGenerationClient,
  GenerationConfigError,
  type GenerationContentBlock,
  GenerationError,
  GenerationProviderError,
  GenerationTimeoutError,
  GenerationTransportError,
  GenerationValidationError,
  parseGenerationModelDeclaration,
} from "../src/index.js";
import { createAdapterFromPreset, defineGenerationPlugin } from "../src/plugin.js";
import { isPublicGenerationModelDeclaration } from "../src/validation-entry.js";

async function withHttpServer(handler: RequestListener, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected HTTP port");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

describe("YAML declarative HTTP protocol drivers and plugins", () => {
  it("resolves local CLI plugins from the working directory and preserves package specifiers", () => {
    const path = join(process.cwd(), "plugin #1.mjs");
    for (const specifier of ["./plugin #1.mjs", "../plugin #1.mjs", path]) {
      expect(fileURLToPath(resolvePluginSpecifier(specifier))).toBe(resolve(specifier));
    }
    expect(resolvePluginSpecifier("@acme/gen-plugin")).toBe("@acme/gen-plugin");
  });

  it.each([
    ["model/gltf-binary", undefined, "glb"],
    ["model/gltf+json", undefined, "gltf"],
    ["model/vnd.usdz+zip", undefined, "usdz"],
    ["model/obj", undefined, "obj"],
    ["model/stl", undefined, "stl"],
    ["application/octet-stream", "GLB", "glb"],
  ])("maps 3D output format %s / %s to .%s", (mediaType, format, extension) => {
    expect(resolveThreeDOutputExtension(mediaType, format)).toBe(extension);
  });

  it("writes base64 3D output using its declared format", async () => {
    const temporaryRoot = join(process.cwd(), "coverage", "temp");
    await mkdir(temporaryRoot, { recursive: true });
    const directory = await mkdtemp(join(temporaryRoot, "cli-output-"));
    try {
      await writeOutputFiles(directory, [
        {
          type: "3d",
          source: { type: "base64", mediaType: "application/octet-stream", data: "AQID" },
          meta: { format: "glb" },
        },
      ]);
      expect(await readdir(directory)).toEqual(["01.glb"]);
      expect(await readFile(join(directory, "01.glb"))).toEqual(Buffer.from([1, 2, 3]));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("parses CLI media roles and fills unique roles from the selected operation", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: cli-media-roles
adapter: { type: custom }
content:
  input:
    - { type: image, roleRequired: true, roles: [first_frame] }
parameters:
  operation: { type: string, enum: [edit], trim: true }
operations:
  edit:
    content:
      input:
        - { type: video, roleRequired: true, roles: [reference_video] }
        - { type: audio, roleRequired: true, roles: [reference_audio] }
`);
    expect(createCliMediaBlock("image", "first_frame=https://example.com/frame.png")).toEqual({
      type: "image",
      source: { type: "url", url: "https://example.com/frame.png" },
      meta: { role: "first_frame" },
    });
    expect(createCliMediaBlock("audio", "https://example.com/audio.wav")).toEqual({
      type: "audio",
      source: { type: "url", url: "https://example.com/audio.wav" },
    });

    const content: GenerationContentBlock[] = [
      { type: "image", source: { type: "url", url: "https://example.com/frame.png" } },
      { type: "video", source: { type: "url", url: "https://example.com/reference.mp4" } },
      { type: "audio", source: { type: "url", url: "https://example.com/audio.wav" } },
    ];
    expect(
      addUniqueRequiredMediaRoles(declaration, { operation: " edit " }, content).map((block) => block.meta?.role),
    ).toEqual(["first_frame", "reference_video", "reference_audio"]);
  });

  it("allows an empty-content model through the CLI generation path", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: cli-empty-content
adapter:
  type: http.request
  request: { path: /generate, body: { model: $model } }
  output: [{ type: text, text: result }]
content: { input: [] }
`);
    let requests = 0;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async () => {
        requests += 1;
        return new Response(JSON.stringify({ result: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const content = addUniqueRequiredMediaRoles(declaration, {}, []);
    expect(content).toEqual([]);
    await expect(client.generate({ model: declaration.model, content })).resolves.toEqual([
      { type: "text", text: "done" },
    ]);
    expect(requests).toBe(1);
  });

  it("applies block metadata defaults to protocol templates and rule conditions", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: block-meta-defaults
adapter:
  type: http.request
  request:
    path: /generate
    body:
      image_quality: $media.role.reference_image.first.meta.quality
      video_format: $media.role.reference_video.first.meta.format
      matched: $meta.matched
  output: [{ type: text, text: result }]
content:
  input:
    - type: image
      roleRequired: true
      roles: [reference_image]
      blockMeta:
        fields:
          quality: { type: string, default: "  high  ", trim: true }
    - type: video
      roleRequired: true
      roles: [reference_video]
      roleSpecs:
        reference_video:
          blockMeta:
            fields:
              format: { type: string, default: "  glb  ", trim: true }
meta:
  fields:
    matched: { type: boolean, optional: true }
rules:
  - when:
      blockMeta:
        type: image
        role: reference_image
        key: quality
        equals: high
    set: { meta.matched: true }
`);
    const content: GenerationContentBlock[] = [
      {
        type: "image",
        source: { type: "url", url: "https://example.com/reference.png" },
        meta: { role: "reference_image" },
      },
      {
        type: "video",
        source: { type: "url", url: "https://example.com/reference.mp4" },
        meta: { role: "reference_video", format: "  glb  " },
      },
    ];
    let requestBody: Record<string, unknown> | undefined;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ result: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await expect(client.generate({ model: declaration.model, content })).resolves.toEqual([
      { type: "text", text: "done" },
    ]);
    expect(requestBody).toEqual({ image_quality: "high", video_format: "glb", matched: true });
    expect(content).toEqual([
      {
        type: "image",
        source: { type: "url", url: "https://example.com/reference.png" },
        meta: { role: "reference_image" },
      },
      {
        type: "video",
        source: { type: "url", url: "https://example.com/reference.mp4" },
        meta: { role: "reference_video", format: "  glb  " },
      },
    ]);
  });

  it("merges normalized block metadata into request meta with caller values taking precedence", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: merged-block-meta
adapter:
  type: http.request
  request:
    path: /generate
    body:
      quality: $meta.quality
  output: [{ type: text, text: result }]
content:
  input:
    - type: image
      roles: [reference_image]
      roleRequired: true
      blockMeta:
        fields:
          quality: { type: string, trim: true, default: "  block default  " }
meta:
  fields:
    quality: { type: string, optional: true, trim: true }
rules:
  - defaults: { meta.quality: "  rule default  " }
`);
    const requestBodies: unknown[] = [];
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ result: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const generate = (quality?: string, requestMeta?: Record<string, unknown>) =>
      client.generate({
        model: declaration.model,
        content: [
          {
            type: "image",
            source: { type: "url", url: "https://example.com/reference.png" },
            meta: { role: "reference_image", ...(quality !== undefined ? { quality } : {}) },
          },
        ],
        ...(requestMeta !== undefined ? { meta: requestMeta } : {}),
      });

    await generate();
    await generate("  block value  ");
    await generate("  block value  ", { quality: "  request value  " });
    expect(requestBodies).toEqual([
      { quality: "rule default" },
      { quality: "block value" },
      { quality: "request value" },
    ]);
  });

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
          url: [image, image.url]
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
  render_options:
    type: object
    properties:
      quality: { type: string }
      local_note: { type: string, sdkOnly: true }
      nested:
        type: object
        properties:
          mode: { type: string }
          local_token: { type: string, sdkOnly: true }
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
              images: [{ image: { url: "https://cdn.example.com/1.png" }, width: 1920 }],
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
      parameters: {
        render_options: {
          quality: "high",
          local_note: "private",
          nested: { mode: "fast", local_token: "private" },
        },
      },
      meta: { safety_tolerance: 4 },
    });
    expect(validated.parameters).toEqual({
      aspect_ratio: "16:9",
      internal_hint: "fast",
      render_options: {
        quality: "high",
        local_note: "private",
        nested: { mode: "fast", local_token: "private" },
      },
    });

    const result = await client.generateResult({
      model: "custom-flux-pro",
      content: [
        { type: "text", text: "cinematic mountain sunrise" },
        { type: "image", source: { type: "url", url: "https://cdn.example.com/ref.png" } },
      ],
      parameters: {
        render_options: {
          quality: "high",
          local_note: "private",
          nested: { mode: "fast", local_token: "private" },
        },
      },
      meta: { safety_tolerance: 4 },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://router.neta.art/v1/custom/images");
    const sentBody = JSON.parse(String(calls[0]?.init.body));
    expect(sentBody).toEqual({
      aspect_ratio: "16:9",
      render_options: { quality: "high", nested: { mode: "fast" } },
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

  it("preserves lowercase authorization and content-type headers", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: custom-header-case
content: { input: [{ type: text, required: true }] }
adapter:
  type: http.request
  request:
    path: /result
    headers:
      authorization: Token custom
      content-type: application/custom
    body: { prompt: $prompt }
  output: [{ type: text, text: result }]
`);
    let sentHeaders: Record<string, string> | undefined;
    const client = createGenerationClient({
      apiKey: "default-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        sentHeaders = init?.headers as Record<string, string>;
        return new Response(JSON.stringify({ result: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await expect(
      client.generate({ model: declaration.model, content: [{ type: "text", text: "hello" }] }),
    ).resolves.toEqual([{ type: "text", text: "ok" }]);
    expect(sentHeaders).toEqual({ authorization: "Token custom", "content-type": "application/custom" });
  });

  it("filters nested sdkOnly fields from built-in adapter parameters", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: nested-provider-parameters
content: { input: [{ type: text, required: true }] }
adapter: { type: openai.images, dialect: openai }
parameters:
  options:
    type: object
    properties:
      quality: { type: string }
      local_note: { type: string, sdkOnly: true }
      nested:
        type: object
        properties:
          mode: { type: string }
          local_token: { type: string, sdkOnly: true }
      layers:
        type: array
        items:
          type: object
          properties:
            name: { type: string }
            local_id: { type: string, sdkOnly: true }
`);
    const options = {
      quality: "high",
      local_note: "private",
      nested: { mode: "fast", local_token: "private" },
      layers: [{ name: "foreground", local_id: "private" }],
    };
    let sentBody: Record<string, unknown> | undefined;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ data: [{ url: "https://cdn.example.com/image.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const request = {
      model: declaration.model,
      content: [{ type: "text" as const, text: "hello" }],
      parameters: { options },
    };

    expect(client.validate(request).parameters.options).toEqual(options);
    await client.generate(request);
    expect(sentBody?.options).toEqual({
      quality: "high",
      nested: { mode: "fast" },
      layers: [{ name: "foreground" }],
    });
  });

  it.each([
    {
      response: { data: { object: { value: 1 }, array: [1], empty: "   ", flag: false, number: 17 } },
      trimCheck: false,
      expected: "   ",
    },
    {
      response: { data: { object: { value: 1 }, array: [1], empty: "   ", flag: false, number: 17 } },
      trimCheck: true,
      expected: "false",
    },
    {
      response: { data: { object: { value: 1 }, array: [1], empty: "   ", flag: null, number: 17 } },
      trimCheck: true,
      expected: "17",
    },
  ])("tries later scalar output candidates and honors trimCheck", async ({ response, trimCheck, expected }) => {
    const declaration = parseGenerationModelDeclaration(
      JSON.stringify({
        schema: "neta.generation.model.v2",
        model: "text-candidate-fallback",
        content: { input: [] },
        adapter: {
          type: "http.request",
          request: { path: "/result" },
          output: [
            {
              type: "text",
              text: ["data.object", "data.array", "data.empty", "data.flag", "data.number"],
              trimCheck,
            },
          ],
        },
      }),
    );
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async () =>
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    await expect(client.generate({ model: declaration.model, content: [] })).resolves.toEqual([
      { type: "text", text: expected },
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
    let sentBody: unknown;
    await withHttpServer(
      async (req, res) => {
        sentBody = await json(req);
        res.writeHead(200, { "content-type": "audio/mpeg; charset=binary" }).end(audioBytes);
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        const output = await client.generate({
          model: declaration.model,
          content: [{ type: "text", text: "Hello declarative audio" }],
        });
        expect(sentBody).toMatchObject({ input: "Hello declarative audio" });
        expect(output).toEqual([
          {
            type: "audio",
            source: { type: "base64", mediaType: "audio/mpeg", data: Buffer.from(audioBytes).toString("base64") },
          },
        ]);
      },
    );
  });

  it("skips invalid output URL candidates until it finds a string or finite number", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v1
model: output-url-candidates
adapter:
  type: http.request
  request: { path: /result }
  output:
    - type: image
      url: [object_url, array_url, flag_url, empty_url, number_url]
content: { input: [] }
`);
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      fetch: (async () =>
        new Response(
          JSON.stringify({
            object_url: { url: "https://example.com/object.png" },
            array_url: [],
            flag_url: true,
            empty_url: "  ",
            number_url: 17,
          }),
          { headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    await expect(client.generate({ model: declaration.model, content: [] })).resolves.toEqual([
      { type: "image", source: { type: "url", url: "17" } },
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
    headers:
      Content-Type: application/json
      content-type: text/plain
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
    let capturedHeaders: Record<string, string> | undefined;
    const client = createGenerationClient({
      apiKey: "secret-key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedForm = init?.body as FormData;
        capturedHeaders = init?.headers as Record<string, string>;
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
    expect(Object.keys(capturedHeaders ?? {}).filter((key) => key.toLowerCase() === "content-type")).toEqual([]);
    expect(capturedForm?.get("prompt")).toBe("relight warmly");
    expect(capturedForm?.getAll("tags")).toEqual(["portrait", "studio"]);
    const uploaded = capturedForm?.get("image");
    expect(uploaded).toBeInstanceOf(File);
    expect((uploaded as File).name).toBe("input.png");
    expect(output).toEqual([{ type: "image", source: { type: "url", url: "https://cdn.example.com/edited.png" } }]);
  });

  it("recovers from a transient 503 without resubmitting a non-retryable task", async () => {
    const yaml = `
schema: neta.generation.model.v1
model: custom-video-poll
category: video
adapter:
  type: http.poll
  retryable: false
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
      default: 0.001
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
    type: number
    optional: true
    default: 0.001
    sdkOnly: true
  max_wait:
    type: integer
    optional: true
    default: 30
    sdkOnly: true
`;
    const declaration = parseGenerationModelDeclaration(yaml, "custom-video-poll.yaml");
    const paths: string[] = [];
    await withHttpServer(
      (req, res) => {
        paths.push(`${req.method} ${req.url}`);
        if (req.method === "POST") res.end(JSON.stringify({ data: { task_id: "vid-123" } }));
        else if (paths.length === 2) res.writeHead(503).end("gateway busy");
        else if (paths.length === 3) res.end(JSON.stringify({ data: { status: "processing" } }));
        else res.end(JSON.stringify({ data: { status: "succeeded", video_url: "https://cdn.example.com/vid.mp4" } }));
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        const output = await client.generate({
          model: declaration.model,
          content: [{ type: "text", text: "ocean waves" }],
          parameters: { duration: 10 },
        });
        const poll = "GET /v1/videos/tasks/vid-123";
        expect(paths).toEqual(["POST /v1/videos/tasks", poll, poll, poll]);
        expect(output).toEqual([
          {
            type: "video",
            source: { type: "url", url: "https://cdn.example.com/vid.mp4" },
            meta: { task_id: "vid-123" },
          },
        ]);
      },
    );
  });

  it.each(["immediate", "succeeded", "pending"])("preserves the cause of non-retryable %s tasks", async (status) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-output
content: { input: [] }
adapter:
  type: http.poll
  retryable: false
  allowImmediateOutput: true
  submit: { path: /tasks }
  taskId: id
  poll: { path: "/tasks/{taskId}", intervalSec: 0.01, maxWaitSec: 0.05, status: { path: status } }
  output: [{ type: text, text: result }]
`);
    await withHttpServer(
      (req, res) => {
        const body = req.method === "POST" && status !== "immediate" ? { id: "job-1" } : { status };
        res.end(JSON.stringify(body));
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        const cause =
          status === "pending"
            ? { constructor: GenerationTimeoutError, details: { taskId: "job-1" } }
            : { constructor: GenerationProviderError, message: expect.stringContaining("no output") };
        await expect(client.generate({ model: declaration.model, content: [] })).rejects.toMatchObject({
          constructor: GenerationError,
          cause,
        });
      },
    );
  });

  it.each([
    ["application/json", "stall", GenerationTimeoutError],
    ["audio/mpeg", "stall", GenerationTimeoutError],
    ["audio/mpeg", "disconnect", GenerationTransportError],
  ] as const)("classifies a %s response body on %s", async (contentType, failure, cause) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: read-body
content: { input: [] }
adapter:
  type: http.request
  retryable: false
  request: { path: /body, timeoutMs: 300 }
  output: [{ type: text, text: result }]
`);
    let startedBody = false;
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": contentType, "content-length": 200 });
        res.write("partial", () => {
          startedBody = true;
          if (failure === "disconnect") res.destroy();
        });
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        await expect(client.generate({ model: declaration.model, content: [] })).rejects.toMatchObject({
          constructor: GenerationError,
          cause: expect.any(cause),
        });
        expect(startedBody).toBe(true);
      },
    );
  });

  it.each([
    ["inherits top-level response checks", "", false],
    ["allows poll-specific response checks to override", "    response: {}", true],
  ])("%s for a successful poll response", async (_label, pollResponse, succeeds) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-response-contract
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: task_id
  response:
    expect: { field: response.allowed, equals: true }
  poll:
    path: /tasks/{taskId}
    intervalSec: 0.001
    maxWaitSec: 1
${pollResponse}
    status: { path: status }
  output: [{ type: text, text: result }]
`);
    let pollRequests = 0;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ task_id: "task-1", allowed: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        pollRequests += 1;
        return new Response(JSON.stringify({ status: "succeeded", allowed: false, result: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const generation = client.generate({ model: declaration.model, content: [] });
    if (succeeds) {
      await expect(generation).resolves.toEqual([{ type: "text", text: "done" }]);
    } else {
      await expect(generation).rejects.toMatchObject({
        name: "GenerationProviderError",
        message: expect.stringContaining("did not satisfy expected contract"),
      });
    }
    expect(pollRequests).toBe(1);
  });

  it.each([
    [
      "checks successful poll responses",
      { status: "succeeded", code: 42, contract_error: "contract mismatch" },
      "contract mismatch",
    ],
    [
      "rejects business error envelopes without a status",
      { code: 404, contract_error: "task not found" },
      "task not found",
    ],
    [
      "keeps the configured failed-status message",
      { status: "failed", code: 404, message: "provider failure" },
      "provider failure",
    ],
  ])("%s before continuing the poll loop", async (_label, pollResponse, expectedMessage) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-response-validation-order
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: task_id
  poll:
    path: /tasks/{taskId}
    intervalSec: 0.001
    maxWaitSec: 0.2
    errorMessage: message
    response:
      format: json
      expect: { field: response.code, equals: 200 }
      errorMessage: contract_error
    status:
      path: status
      succeeded: [succeeded]
      failed: [failed]
  output: [{ type: text, text: result }]
`);
    let pollRequests = 0;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ task_id: "task-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        pollRequests += 1;
        return new Response(JSON.stringify(pollResponse), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await expect(client.generate({ model: declaration.model, content: [] })).rejects.toThrow(expectedMessage);
    expect(pollRequests).toBe(1);
  });

  it.each([
    ["uses the poll-specific no-output message", "      noOutputMessage: poll output missing", "poll output missing"],
    ["falls back to the top-level no-output message", "", "top-level output missing"],
  ])("%s when poll content has no output", async (_label, pollMessage, expectedMessage) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-response-format
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: task_id
  response:
    noOutputMessage: top-level output missing
  poll:
    path: /tasks/{taskId}
    intervalSec: 0.001
    maxWaitSec: 1
    response:
      format: json
${pollMessage}
    status: { path: status }
  output: [{ type: text, text: result }]
`);
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ task_id: "task-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ status: "succeeded" }), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      },
    });

    await expect(client.generate({ model: declaration.model, content: [] })).rejects.toMatchObject({
      name: "GenerationProviderError",
      message: expectedMessage,
    });
  });

  it("honors explicit retry status lists without broadening them to all 5xx responses", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: explicit-retry-statuses
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: task_id
  poll:
    path: /tasks/{taskId}
    intervalSec: 0.001
    maxWaitSec: 1
    transientErrors: { retryStatuses: [500], retryTransport: false, maxConsecutive: 2 }
    status: { path: status }
  output: [{ type: text, text: result }]
`);
    let pollRequests = 0;
    const client = createGenerationClient({
      apiKey: "test",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ task_id: "task-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        pollRequests += 1;
        return new Response(JSON.stringify({ error: "busy" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await expect(client.generate({ model: declaration.model, content: [] })).rejects.toMatchObject({
      name: "GenerationProviderError",
      status: 503,
    });
    expect(pollRequests).toBe(1);
  });

  it("aborts a stalled status query at the task deadline with the submitted task ID", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-deadline
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: [task, task.id]
  poll:
    path: "/tasks/{taskId}"
    maxWaitSec: 0.25
    timeoutMs: 10000
    transientErrors: { maxConsecutive: 3, retryTransport: true }
    status: { path: status }
  output: [{ type: text, text: result }]
`);
    const paths: string[] = [];
    await withHttpServer(
      (req, res) => {
        paths.push(`${req.method} ${req.url}`);
        if (req.method === "POST") res.end(JSON.stringify({ task: { id: 42 } }));
        else res.write("{");
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        await expect(client.generate({ model: declaration.model, content: [] })).rejects.toMatchObject({
          constructor: GenerationTimeoutError,
          message: "Timed out waiting for poll-deadline task",
          details: { taskId: "42", task_id: "42" },
        });
        expect(paths).toEqual(["POST /tasks", "GET /tasks/42"]);
      },
    );
  });

  it.each([
    "openai.images",
    "openai.imageEdits",
    "openai.audioSpeech",
    "meshy.tasks",
  ])("keeps sdkOnly parameters out of %s requests", async (type) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: parameter-filter
adapter: { type: ${type}, dialect: openai }
content: { input: [{ type: text }, { type: image }] }
parameters:
  operation: { type: string, default: text-to-3d, sdkOnly: true }
  local_hint: { type: string, sdkOnly: true }
  wire_hint: { type: string }
`);
    const content: GenerationContentBlock[] = [{ type: "text", text: "sample" }];
    if (type === "openai.imageEdits") {
      content.push({ type: "image", source: { type: "url", url: "https://example.com/in.png" } });
    }
    let sent: unknown;
    await withHttpServer(
      async (req, res) => {
        if (type === "openai.imageEdits") {
          const headers = { "content-type": String(req.headers["content-type"]) };
          const form = await new Response(await arrayBuffer(req), { headers }).formData();
          const fields: Record<string, FormDataEntryValue> = {};
          form.forEach((value, key) => {
            fields[key] = value;
          });
          sent = fields;
        } else if (req.method === "POST") sent = await json(req);
        if (type === "openai.audioSpeech") {
          const audio = { url: "https://example.com/out.wav", media_type: "audio", content_type: "audio/wav" };
          res.end(JSON.stringify(audio));
        } else if (type === "meshy.tasks") {
          const task = { status: "SUCCEEDED", model_urls: { glb: "https://example.com/out.glb" } };
          res.end(JSON.stringify(req.method === "POST" ? { result: "task-42" } : task));
        } else res.end(JSON.stringify({ data: [{ url: "https://example.com/out.png" }] }));
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        const request = { model: declaration.model, content, parameters: { local_hint: "local", wire_hint: "wire" } };
        expect(client.validate(request).parameters).toMatchObject(request.parameters);
        await client.generate(request);
        expect(sent).toHaveProperty("wire_hint", "wire");
        expect(sent).not.toHaveProperty("local_hint");
        expect(sent).not.toHaveProperty("operation");
      },
    );
  });

  it("keeps custom Kling sdkOnly parameters local during generation", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: custom-kling
content: { input: [{ type: text }] }
adapter: { type: kling.videoGenerations, submitPath: /tasks }
parameters:
  duration: { type: integer, sdkOnly: true }
  internal_hint: { type: string, sdkOnly: true }
  provider_hint: { type: string }
`);
    const parameters = { duration: 8, internal_hint: "local", provider_hint: "remote" };
    let sentBody: unknown;
    await withHttpServer(
      async (req, res) => {
        if (req.method === "POST") {
          sentBody = await json(req);
          res.end(JSON.stringify({ task_id: "job-1" }));
        } else res.end(JSON.stringify({ status: "completed", url: "https://example.com/video.mp4" }));
      },
      async (baseUrl) => {
        const client = createGenerationClient({ baseUrl, apiKey: "test", models: [declaration] });
        const request = { model: declaration.model, parameters, content: [{ type: "text" as const, text: "sunrise" }] };
        expect(client.validate(request).parameters).toEqual(parameters);
        await client.generate(request);
        expect(sentBody).toHaveProperty("provider_hint", "remote");
        expect(sentBody).not.toHaveProperty("internal_hint");
        expect(sentBody).not.toHaveProperty("duration");
      },
    );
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
    expect(caught).toMatchObject({ cause: expect.any(GenerationProviderError) });
    expect((caught as Error).message).toContain("upstream non-idempotent failure");
  });

  it("registers custom presets, adapters, validators, and sourceResolver via GenerationPlugin", async () => {
    const customPlugin = defineGenerationPlugin({
      name: "acme-provider-plugin",
      presets: {
        "acme.simpleImage": (adapterCfg) => ({
          type: "http.request",
          upstreamModel: "acme-render",
          request: {
            method: "POST",
            path: typeof adapterCfg.endpoint === "string" ? adapterCfg.endpoint : "/v1/acme/image",
            body: {
              model: "$upstreamModel",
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
  upstreamModel: declaration-model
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

    const unconfigured = createGenerationClient({ models: [declaration] });
    expect(() =>
      unconfigured.validate({ model: declaration.model, content: [{ type: "text", text: "clean prompt" }] }),
    ).toThrow(new GenerationConfigError("Validator acme.forbidWord required by acme-v1 is not registered"));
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
      model: "acme-render",
      prompt: "clean prompt",
      image_url: "https://signed.example.com/input.png",
    });
    expect(out).toEqual([{ type: "image", source: { type: "url", url: "https://cdn.example.com/acme.png" } }]);
  });
});
