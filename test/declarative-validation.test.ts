import { describe, expect, it } from "vitest";
import { createGenerationClient, parseGenerationModelDeclaration } from "../src/index.js";

describe("declarative YAML validation engine and online conflict regressions", () => {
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
