import { describe, expect, it } from "vitest";
import {
  createGenerationClient,
  GenerationConfigError,
  type GenerationContentBlock,
  GenerationValidationError,
  parseGenerationModelDeclaration,
} from "../src/index.js";
import { defineGenerationPlugin, type GenerationAdapter } from "../src/plugin.js";
import { resolveContentBlockMeta } from "../src/validation.js";
import { isPublicGenerationModelDeclaration } from "../src/validation-entry.js";

describe("declarative YAML validation engine and online conflict regressions", () => {
  it("validates operation adapter overrides against their inherited protocol", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: operation-adapter
content: { input: [] }
adapter: { type: http.request, request: { path: /generate }, output: [{ type: text, text: result }] }
parameters: { operation: { type: string, enum: [generate], trim: true } }
operations: { generate: { adapter: { request: { path: /override } } } }
`);
    const request = { model: declaration.model, content: [], parameters: { operation: " generate " } };
    expect(createGenerationClient({ models: [declaration] }).validate(request).declaration.adapter).toEqual({
      ...declaration.adapter,
      request: { path: "/override" },
    });
    const operations = { generate: { adapter: { request: { method: "POST" } } } };
    expect(() => parseGenerationModelDeclaration(JSON.stringify({ ...declaration, operations }))).toThrow(
      GenerationConfigError,
    );
    const { adapter: _adapter, ...publicDeclaration } = declaration;
    expect(isPublicGenerationModelDeclaration({ ...publicDeclaration, operations })).toBe(true);
  });

  it.each(["defaults", "set"])("rejects rules that target the operation selector via %s", (action) => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: operation-rule
adapter: { type: custom }
content: { input: [] }
parameters: { operation: { type: string, enum: [first, second], default: first } }
operations: { first: {}, second: {} }
rules: [{ ${action}: { parameters.operation: second } }]
`);
    const client = createGenerationClient({ models: [declaration] });
    expect(() =>
      client.validate({ model: declaration.model, content: [], parameters: { operation: "first" } }),
    ).toThrow(new GenerationConfigError("Rules cannot target parameters.operation"));
  });

  it("rejects Promise-returning custom validators synchronously", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: synchronous-validator
adapter: { type: custom }
content: { input: [] }
validators: [async.check]
`);
    const plugin = defineGenerationPlugin({
      name: "async-validator-plugin",
      validators: {
        "async.check": () => Promise.reject(new Error("validator rejection")),
      },
    });
    const client = createGenerationClient({ models: [declaration], plugins: [plugin] });

    expect(() => client.validate({ model: declaration.model, content: [] })).toThrow(
      new GenerationConfigError("Validator async.check for synchronous-validator must be synchronous"),
    );
    await Promise.resolve();
  });

  it("rejects Promise-returning adapter validators synchronously", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: synchronous-adapter-validator
adapter: { type: async.validate }
content: { input: [] }
`);
    const adapter: GenerationAdapter = Object.assign(async () => [], {
      validate: () => Promise.reject(new Error("adapter validator rejection")),
    });
    const client = createGenerationClient({
      models: [declaration],
      adapters: { "async.validate": adapter },
    });

    expect(() => client.validate({ model: declaration.model, content: [] })).toThrow(
      new GenerationConfigError("Adapter async.validate validate() must be synchronous"),
    );
    await Promise.resolve();
  });

  it("requires output extractors to declare a text or media source", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: required-output-source
content: { input: [] }
adapter:
  type: http.request
  request: { path: /generate }
  output: [{ type: text, text: result }]
`);
    const adapter = JSON.parse(JSON.stringify(declaration.adapter)) as Record<string, unknown>;
    for (const type of ["text", "image", "video", "audio", "3d"]) {
      const invalidDeclaration = { ...declaration, adapter: { ...adapter, output: [{ type }] } };
      expect(() => parseGenerationModelDeclaration(JSON.stringify(invalidDeclaration))).toThrow(GenerationConfigError);
    }
  });

  it("validates poll request options in the declarative adapter schema", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-request-options
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: task_id
  poll:
    path: /tasks/{taskId}
    status: { path: status }
  output: [{ type: text, text: result }]
`);
    const adapter = JSON.parse(JSON.stringify(declaration.adapter)) as Record<string, unknown>;
    const poll = adapter.poll as Record<string, unknown>;
    for (const invalidPollFields of [
      { method: "PUT" },
      { query: "invalid" },
      { headers: { authorization: 1 } },
      { timeoutMs: 0 },
      { response: { format: "invalid" } },
    ]) {
      const invalidDeclaration = {
        ...declaration,
        adapter: { ...adapter, poll: { ...poll, ...invalidPollFields } },
      };
      expect(() => parseGenerationModelDeclaration(JSON.stringify(invalidDeclaration))).toThrow(GenerationConfigError);
    }
  });

  it("normalizes parameter, nested property, and metadata defaults before evaluating rules", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: normalized-defaults
adapter: { type: custom }
content: { input: [] }
parameters:
  quality: { type: string, optional: true, trim: true, enum: [fast], default: "  fast  " }
  render:
    type: object
    default: {}
    properties:
      layout: { type: string, trim: true, enum: [wide], default: "  wide  " }
meta:
  allowUnknown: false
  fields:
    style: { type: string, trim: true, enum: [soft], default: "  soft  " }
    parameter_default: { type: boolean, optional: true }
    nested_default: { type: boolean, optional: true }
    metadata_default: { type: boolean, optional: true }
rules:
  - when: { field: parameters.quality, equals: fast }
    set: { meta.parameter_default: true }
  - when: { field: parameters.render.layout, equals: wide }
    set: { meta.nested_default: true }
  - when: { field: meta.style, equals: soft }
    set: { meta.metadata_default: true }
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [],
    });
    expect(validated.parameters).toEqual({ quality: "fast", render: { layout: "wide" } });
    expect(validated.meta).toEqual({
      style: "soft",
      parameter_default: true,
      nested_default: true,
      metadata_default: true,
    });
  });

  it("normalizes rule writes before later rules evaluate fields", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: normalized-rule-writes
adapter: { type: custom }
content: { input: [] }
parameters:
  trigger: { type: boolean, optional: true }
  label: { type: string, optional: true, trim: true, enum: [fast] }
meta:
  allowUnknown: false
  fields:
    label: { type: string, optional: true, trim: true, enum: [fast] }
    matched: { type: boolean, optional: true }
rules:
  - when: { field: parameters.trigger, equals: true }
    set:
      parameters.label: "  fast  "
      meta.label: "  fast  "
  - when:
      all:
        - { field: parameters.label, equals: fast }
        - { field: meta.label, equals: fast }
    set: { meta.matched: true }
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [],
      parameters: { trigger: true },
    });
    expect(validated.parameters).toEqual({ trigger: true, label: "fast" });
    expect(validated.meta).toEqual({ label: "fast", matched: true });
  });

  it("prefers explicit metadata from any content block over earlier block defaults", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: prioritized-block-meta
adapter: { type: custom }
content:
  input:
    - type: image
      roles: [reference_image]
      roleRequired: true
      blockMeta:
        fields:
          quality: { type: string, trim: true, enum: [standard, high], default: standard }
meta:
  fields:
    quality: { type: string, optional: true, trim: true, enum: [standard, high] }
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [
        {
          type: "image",
          source: { type: "url", url: "https://example.com/first.png" },
          meta: { role: "reference_image" },
        },
        {
          type: "image",
          source: { type: "url", url: "https://example.com/second.png" },
          meta: { role: "reference_image", quality: "high" },
        },
      ],
    });
    expect(validated.meta.quality).toBe("high");
  });

  it("defers task variant content requirements until rules select the final task", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: task-variant-content
adapter: { type: custom }
content:
  input:
    - type: image
      roles: [reference_image]
      roleRequired: true
meta:
  taskField: task
  fields:
    task: { type: string, optional: true, default: edit, enum: [edit, generate] }
  taskVariants:
    edit:
      requiredContent: [audio]
    generate:
      requiredContent: [image]
rules:
  - when:
      contentCount:
        type: image
        roles: [reference_image]
        min: 1
    set: { meta.task: generate }
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [
        {
          type: "image",
          source: { type: "url", url: "https://example.com/reference.png" },
          meta: { role: "reference_image" },
        },
      ],
    });
    expect(validated.meta.task).toBe("generate");
  });

  it("checks array uniqueness after normalizing items", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: normalized-unique-array
adapter: { type: custom }
content: { input: [] }
parameters:
  labels:
    type: array
    optional: true
    unique: true
    items: { type: string, trim: true }
`);
    const client = createGenerationClient({ models: [declaration] });
    expect(
      client.validate({ model: declaration.model, content: [], parameters: { labels: [" first ", "second"] } })
        .parameters.labels,
    ).toEqual(["first", "second"]);
    expect(() =>
      client.validate({ model: declaration.model, content: [], parameters: { labels: ["hi", " hi "] } }),
    ).toThrow("Parameter labels must not contain duplicate items");
  });

  it("normalizes block metadata values and validates field defaults", () => {
    const createDeclaration = (defaultValue: string) =>
      parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: normalized-block-meta
adapter: { type: custom }
content:
  input:
    - type: image
      roles: [reference_image]
      roleRequired: true
      blockMeta:
        allowUnknown: false
        fields:
          quality:
            type: string
            trim: true
            enum: [high]
            default: ${JSON.stringify(defaultValue)}
`);
    const declaration = createDeclaration("  high  ");
    const block: GenerationContentBlock = {
      type: "image",
      source: { type: "url", url: "https://example.com/image.png" },
      meta: { role: "reference_image", quality: "  high  " },
    };
    expect(resolveContentBlockMeta(declaration, block, 0)).toEqual({ role: "reference_image", quality: "high" });
    expect(resolveContentBlockMeta(declaration, { ...block, meta: { role: "reference_image" } })).toEqual({
      role: "reference_image",
      quality: "high",
    });
    expect(() =>
      resolveContentBlockMeta(declaration, { ...block, meta: { role: "reference_image", quality: "low" } }),
    ).toThrow("image content block meta.quality must be one of: high");

    const invalidDefault = createDeclaration("low");
    expect(() =>
      createGenerationClient({ models: [invalidDefault] }).validate({
        model: invalidDefault.model,
        content: [{ ...block, meta: { role: "reference_image" } }],
      }),
    ).toThrow("image content block 0 meta.quality must be one of: high");
  });

  it("normalizes nested object and array parameters", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: nested-value-normalization
adapter: { type: custom }
content: { input: [] }
parameters:
  payload:
    type: object
    required: [sections]
    properties:
      sections:
        type: array
        min: 1
        items:
          type: object
          required: [name]
          properties:
            name: { type: string, trim: true }
            labels:
              type: array
              items: { type: string, trim: true }
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [],
      parameters: { payload: { sections: [{ name: " intro ", labels: [" first ", " second "] }] } },
    });
    expect(validated.parameters.payload).toEqual({
      sections: [{ name: "intro", labels: ["first", "second"] }],
    });
  });

  it("compares JSON values structurally in rule conditions and unique arrays", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: json-structural-equality
adapter: { type: custom }
content: { input: [] }
parameters:
  value: { type: object, optional: true }
  other: { type: object, optional: true }
  items:
    type: array
    optional: true
    unique: true
    items: { type: object }
meta:
  allowUnknown: false
  fields:
    equal_match: { type: boolean, optional: true }
    in_match: { type: boolean, optional: true }
    field_match: { type: boolean, optional: true }
    not_equal_match: { type: boolean, optional: true }
    not_in_match: { type: boolean, optional: true }
rules:
  - when: { field: parameters.value, equals: { a: 1, b: [1, 2] } }
    set: { meta.equal_match: true }
  - when: { field: parameters.value, in: [{ a: 1, b: [1, 2] }] }
    set: { meta.in_match: true }
  - when: { field: parameters.value, equalsField: parameters.other }
    set: { meta.field_match: true }
  - when: { field: parameters.value, notEquals: { a: 1, b: [1, 2] } }
    set: { meta.not_equal_match: true }
  - when: { field: parameters.value, notIn: [{ a: 1, b: [1, 2] }] }
    set: { meta.not_in_match: true }
`);
    const client = createGenerationClient({ models: [declaration] });
    const parameters = { value: { b: [1, 2], a: 1 }, other: { a: 1, b: [1, 2] } };
    const validated = client.validate({ model: declaration.model, content: [], parameters });
    expect(validated.meta).toEqual({ equal_match: true, in_match: true, field_match: true });

    expect(() =>
      client.validate({
        model: declaration.model,
        content: [],
        parameters: {
          ...parameters,
          items: [
            { left: 1, right: 2 },
            { right: 2, left: 1 },
          ],
        },
      }),
    ).toThrow("Parameter items must not contain duplicate items");
    expect(() =>
      client.validate({
        model: declaration.model,
        content: [],
        parameters: { ...parameters, items: [{ sequence: [1, 2] }, { sequence: [2, 1] }] },
      }),
    ).not.toThrow();
  });

  it("allows rule targets for undeclared metadata when allowUnknown is omitted", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: open-rule-meta
adapter: { type: custom }
content: { input: [] }
meta:
  fields:
    known: { type: boolean, optional: true }
rules: [{ set: { meta.generated: true } }]
`);
    const validated = createGenerationClient({ models: [declaration] }).validate({
      model: declaration.model,
      content: [],
    });
    expect(validated.meta.generated).toBe(true);
  });

  it("gives explicit request and block metadata precedence over rule and schema defaults", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: meta-defaults
adapter: { type: custom }
content: { input: [{ type: text }] }
meta: { fields: { metadata_params: { type: string, default: schema } } }
rules: [{ defaults: { meta.metadata_params: rule } }]
`);
    const client = createGenerationClient({ models: [declaration] });
    const request = { model: declaration.model, content: [{ type: "text" as const, text: "hi" }] };
    const content = [{ type: "text" as const, text: "hi", meta: { metadataParams: "block" } }];
    expect(client.validate(request).meta.metadata_params).toBe("rule");
    expect(client.validate({ ...request, content }).meta.metadata_params).toBe("block");
    const legacy = { ...request, metadata: { metadataParams: "legacy" } };
    expect(client.validate(legacy).meta.metadata_params).toBe("legacy");
    expect(client.validate({ ...legacy, meta: { metadataParams: "current" } }).meta.metadata_params).toBe("current");
    expect(client.validate({ ...request, content, meta: { metadata_params: "" } }).meta.metadata_params).toBe("");
  });

  it("enforces object required keys independently of property declarations", () => {
    const yaml = `
schema: neta.generation.model.v2
model: required-keys
adapter: { type: custom }
content: { input: [] }
parameters:
  options: { type: object, required: [token] }
`;
    const declaration = parseGenerationModelDeclaration(yaml);
    const client = createGenerationClient({ models: [declaration] });
    const validate = (options: Record<string, unknown>) =>
      client.validate({ model: declaration.model, content: [], parameters: { options } });
    expect(() => validate({})).toThrow("Missing required field: Parameter options.token");
    expect(validate({ token: false }).parameters.options).toEqual({ token: false });
    const closed = { type: "object", allowUnknown: false, properties: {}, required: ["token"] };
    const invalid = JSON.stringify({ ...declaration, parameters: { options: closed } });
    expect(() => parseGenerationModelDeclaration(invalid)).toThrow(GenerationConfigError);
  });

  it("validates rule targets and resolved fields on both sides of conditional defaults", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: conditional-fields
adapter: { type: custom }
content: { input: [{ type: text }] }
parameters:
  duration: { type: integer, ranges: [{ min: 1, max: 5 }] }
meta:
  allowUnknown: false
  fields: { mode: { type: string, enum: [fast] } }
rules:
  - when: { field: prompt, equals: fill }
    defaults: { parameters.duration: 3, meta.mode: fast }
  - when: { field: prompt, equals: override }
    set: { parameters.duration: 7 }
  - when: { field: prompt, equals: invalid-meta }
    defaults: { meta.mode: slow }
`);
    const client = createGenerationClient({ models: [declaration] });
    const request = (text: string) => ({
      model: declaration.model,
      content: [{ type: "text" as const, text, meta: { role: "prompt" } }],
    });
    expect(client.validate(request("fill"))).toMatchObject({
      parameters: { duration: 3 },
      meta: { mode: "fast", role: "prompt" },
    });
    const validateDuration = (text: string, duration: number) =>
      client.validate({ ...request(text), parameters: { duration } });
    expect(() => client.validate(request("skip"))).toThrow("Missing required parameter: duration");
    expect(() => validateDuration("skip", 2)).toThrow("Missing required meta: mode");
    expect(() => validateDuration("fill", 0)).toThrow("Parameter duration must be within 1..5");
    expect(() => validateDuration("override", 2)).toThrow("Parameter duration must be within 1..5");
    expect(() => validateDuration("invalid-meta", 2)).toThrow("meta.mode must be one of: fast");

    for (const target of ["parameters.typo", "meta.typo"]) {
      const invalid = createGenerationClient({ models: [{ ...declaration, rules: [{ set: { [target]: true } }] }] });
      expect(() => invalid.validate(request("fill"))).toThrow(
        new GenerationConfigError(`Unknown rule target: ${target}`),
      );
    }
  });

  it("validates explicit base64 formats and accepts signed URLs without an extension", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: media-formats
adapter: { type: custom }
content:
  input:
    - { type: audio, media: { formats: [MP3, audio/wav] } }
    - { type: image, media: { formats: [jpg, png] } }
    - { type: 3d, media: { formats: [glb] } }
`);
    const client = createGenerationClient({ models: [declaration] });
    const validate = (block: GenerationContentBlock) => client.validate({ model: declaration.model, content: [block] });
    for (const [type, mediaType] of [
      ["audio", "Audio/MPEG; charset=binary"],
      ["audio", "audio/x-wav"],
      ["image", "image/jpeg"],
      ["image", "image/png"],
      ["3d", "model/gltf-binary"],
    ] as const) {
      expect(() => validate({ type, source: { type: "base64", mediaType, data: "YQ==" } })).not.toThrow();
    }
    for (const mediaType of ["audio/ogg", "video/mpeg"]) {
      expect(() => validate({ type: "audio", source: { type: "base64", mediaType, data: "YQ==" } })).toThrow(
        GenerationValidationError,
      );
    }
    const url = "https://cdn.example.com/asset?sig=abcd";
    expect(() => validate({ type: "audio", source: { type: "url", url } })).not.toThrow();
  });

  it("rejects malformed poll status lists while parsing the declaration", () => {
    const yaml = `
schema: neta.generation.model.v2
model: bad-status
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: id
  poll: { path: /status, status: { path: status, succeeded: success } }
  output: [{ type: text, text: result }]
`;
    expect(() => parseGenerationModelDeclaration(yaml)).toThrow(GenerationConfigError);
  });

  it("allows size=auto when auto is listed in default or examples alongside dimensions", () => {
    const yaml = `
schema: neta.generation.model.v1
model: seedream-size-auto-compat
adapter:
  type: openai.images
content:
  input:
    - type: text
      required: true
parameters:
  size:
    type: string
    optional: true
    default: auto
    dimensions:
      min: 512
      max: 4096
      multipleOf: 16
    examples:
      - auto
      - 1024x1024
      - 2048x2048
`;
    const declaration = parseGenerationModelDeclaration(yaml, "seedream.yaml");
    const client = createGenerationClient({ models: [declaration], includeBuiltinModels: false });

    expect(
      client.validate({
        model: "seedream-size-auto-compat",
        content: [{ type: "text", text: "watercolor landscape" }],
      }).parameters.size,
    ).toBe("auto");

    expect(
      client.validate({
        model: "seedream-size-auto-compat",
        content: [{ type: "text", text: "watercolor landscape" }],
        parameters: { size: "auto" },
      }).parameters.size,
    ).toBe("auto");

    expect(
      client.validate({
        model: "seedream-size-auto-compat",
        content: [{ type: "text", text: "watercolor landscape" }],
        parameters: { size: "2048x1024" },
      }).parameters.size,
    ).toBe("2048x1024");

    expect(() =>
      client.validate({
        model: "seedream-size-auto-compat",
        content: [{ type: "text", text: "watercolor landscape" }],
        parameters: { size: "300x1024" },
      }),
    ).toThrow("Parameter size dimensions must be >= 512");
  });

  it("rejects zero width or height when validating dimensions", () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v1
model: positive-dimensions-only
adapter: { type: custom }
content: { input: [] }
parameters:
  size:
    type: string
    optional: true
    dimensions:
      aspectRatio:
        min: 0
        max: 10
`);
    const client = createGenerationClient({ models: [declaration], includeBuiltinModels: false });
    for (const size of ["512x0", "0x512"]) {
      expect(() => client.validate({ model: declaration.model, content: [], parameters: { size } })).toThrow(
        "Parameter size dimensions must be > 0",
      );
    }
  });

  it("allows Seedance 2.5 up to 10 reference audios, multiple reference videos, and audio-only input", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = createGenerationClient({
      apiKey: "test-key",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/v1/video/generations")) {
          calls.push({ url: urlStr, body: JSON.parse(String(init?.body ?? "{}")) });
          return new Response(JSON.stringify({ task_id: "sd25-task-1" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ data: { status: "succeeded", result_url: "https://cdn.example.com/sd25.mp4" } }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    // 1. Audio-only input on seedance-2-5 succeeds (whereas seedance-2-0-fast rejects via YAML rule)
    const audioOnlyOut = await client.generate({
      model: "seedance-2-5",
      content: [
        { type: "text", text: "music visualizer driven purely by soundtrack" },
        {
          type: "audio",
          source: { type: "url", url: "https://cdn.example.com/a1.mp3" },
          meta: { role: "reference_audio" },
        },
      ],
      parameters: { poll_interval: 1, max_wait: 30 },
    });
    expect(audioOnlyOut[0]).toMatchObject({ type: "video" });
    expect((calls[0]?.body.metadata as Record<string, unknown>).content).toEqual([
      { type: "audio_url", audio_url: { url: "https://cdn.example.com/a1.mp3" }, role: "reference_audio" },
    ]);

    // 2. 5 reference audios + 3 reference videos on seedance-2-5 succeeds
    const multiMediaContent = [
      { type: "text" as const, text: "multi-angle rhythm cut" },
      ...Array.from({ length: 3 }, (_, i) => ({
        type: "video" as const,
        source: { type: "url" as const, url: `https://cdn.example.com/v${i + 1}.mp4` },
        meta: { role: "reference_video" },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        type: "audio" as const,
        source: { type: "url" as const, url: `https://cdn.example.com/a${i + 1}.mp3` },
        meta: { role: "reference_audio" },
      })),
    ];
    expect(() => client.validate({ model: "seedance-2-5", content: multiMediaContent })).not.toThrow();

    // Exceeding YAML max (11 audios > max 10) still rejects via YAML content spec
    const elevenAudios = [
      { type: "text" as const, text: "too many audios" },
      ...Array.from({ length: 11 }, (_, i) => ({
        type: "audio" as const,
        source: { type: "url" as const, url: `https://cdn.example.com/a${i + 1}.mp3` },
        meta: { role: "reference_audio" },
      })),
    ];
    expect(() => client.validate({ model: "seedance-2-5", content: elevenAudios })).toThrow(
      "Expected at most 10 audio content block(s)",
    );
  });

  it("enforces ranges, values, roleSpecs, blockMeta, maxMedia, and cross-field rules", () => {
    const yaml = `
schema: neta.generation.model.v1
model: declarative-video-v2
category: video
adapter:
  type: ark.videoGenerations
content:
  maxMedia: 4
  input:
    - type: text
      required: true
      minLength: 3
      maxLength: 100
    - type: image
      required: false
      max: 4
      sources: [url, base64]
      media:
        maxBytes: 16
      roles: [first_frame, last_frame, reference_image]
      roleSpecs:
        first_frame:
          max: 1
        last_frame:
          max: 1
        reference_image:
          max: 3
    - type: audio
      required: false
      max: 2
      sources: [url]
      roles: [reference_audio, history]
      roleSpecs:
        history:
          max: 1
          blockMeta:
            fields:
              text:
                type: string
                nonEmpty: true
parameters:
  duration:
    type: integer
    optional: true
    default: 5
    ranges:
      - min: -1
        max: -1
      - min: 4
        max: 15
  fps:
    type: integer
    optional: true
    default: 24
    values: [24, 30, 60]
  ratio:
    type: string
    optional: true
    default: "16:9"
    enum: ["16:9", "9:16", "adaptive"]
rules:
  - when:
      any:
        - contentCount:
            type: image
            roles: [first_frame, last_frame]
            min: 1
    forbid:
      contentCount:
        type: image
        roles: [reference_image]
        min: 1
    message: Cannot mix frame images with reference_image
  - when:
      contentCount:
        type: image
        roles: [last_frame]
        min: 1
    require:
      contentCount:
        type: image
        roles: [first_frame]
        min: 1
    message: last_frame requires first_frame
  - when:
      contentCount:
        type: image
        roles: [first_frame]
        min: 1
    defaults:
      parameters.ratio: adaptive
    require:
      field: parameters.ratio
      equals: adaptive
    message: Frame mode requires ratio=adaptive
`;
    const declaration = parseGenerationModelDeclaration(yaml, "declarative-video-v2.yaml");
    const client = createGenerationClient({ models: [declaration], includeBuiltinModels: false });

    // Ranges: -1 and 4..15 allowed, 0 or 2 rejected
    expect(
      client.validate({
        model: "declarative-video-v2",
        content: [{ type: "text", text: "auto duration" }],
        parameters: { duration: -1, fps: 60 },
      }).parameters,
    ).toMatchObject({ duration: -1, fps: 60 });

    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [{ type: "text", text: "bad duration" }],
        parameters: { duration: 2 },
      }),
    ).toThrow("Parameter duration");

    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [{ type: "text", text: "bad fps" }],
        parameters: { fps: 25 },
      }),
    ).toThrow("Parameter fps must be one of: 24, 30, 60");

    // Cross-field rules: last_frame without first_frame
    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [
          { type: "text", text: "missing first frame" },
          { type: "image", source: { type: "url", url: "https://example.com/last.png" }, meta: { role: "last_frame" } },
        ],
      }),
    ).toThrow("last_frame requires first_frame");

    // Cross-field rules: defaults parameters.ratio to adaptive when omitted in frame mode, rejects explicit 16:9
    const frameResolved = client.validate({
      model: "declarative-video-v2",
      content: [
        { type: "text", text: "animate frame" },
        { type: "image", source: { type: "url", url: "https://example.com/first.png" }, meta: { role: "first_frame" } },
      ],
    });
    expect(frameResolved.parameters.ratio).toBe("adaptive");

    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [
          { type: "text", text: "animate frame" },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/first.png" },
            meta: { role: "first_frame" },
          },
        ],
        parameters: { ratio: "9:16" },
      }),
    ).toThrow("Frame mode requires ratio=adaptive");

    // blockMeta required field on history role
    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [
          { type: "text", text: "dialogue turn" },
          {
            type: "audio",
            source: { type: "url", url: "https://example.com/h.wav" },
            meta: { role: "history" },
          },
        ],
      }),
    ).toThrow("audio content block 1 requires meta.text");

    // media.maxBytes on base64 input
    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [
          { type: "text", text: "oversized inline image" },
          {
            type: "image",
            source: { type: "base64", mediaType: "image/png", data: Buffer.alloc(32, 1).toString("base64") },
            meta: { role: "reference_image" },
          },
        ],
      }),
    ).toThrow("exceeds maximum size of 16 bytes");

    // content.maxMedia across image + audio
    expect(() =>
      client.validate({
        model: "declarative-video-v2",
        content: [
          { type: "text", text: "five media items" },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/1.png" },
            meta: { role: "reference_image" },
          },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/2.png" },
            meta: { role: "reference_image" },
          },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/3.png" },
            meta: { role: "reference_image" },
          },
          {
            type: "audio",
            source: { type: "url", url: "https://example.com/a1.mp3" },
            meta: { role: "reference_audio" },
          },
          {
            type: "audio",
            source: { type: "url", url: "https://example.com/a2.mp3" },
            meta: { role: "reference_audio" },
          },
        ],
      }),
    ).toThrow("supports at most 4 media items; received 5");
  });
});
