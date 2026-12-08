import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { buildHappywanVideoPayload, parseHappywanTaskResult } from "../../src/adapters/happywan-video-generations.js";
import {
  createGenerationClient,
  type GenerationContentBlock,
  GenerationProviderError,
  type GenerationSource,
  GenerationTimeoutError,
  GenerationValidationError,
  parseGenerationModelDeclaration,
} from "../../src/index.js";
import { defaultGenerationSourceResolver } from "../../src/source.js";

type FetchCall = { url: string; init: RequestInit };
type JsonRecord = Record<string, unknown>;

function textBlock(text: string): GenerationContentBlock {
  return { type: "text", text };
}

function imageBlock(url: string, role: string): GenerationContentBlock {
  return { type: "image", source: { type: "url", url }, meta: { role } };
}

function videoBlock(url: string): GenerationContentBlock {
  return { type: "video", source: { type: "url", url }, meta: { role: "reference_video" } };
}

function audioBlock(url: string): GenerationContentBlock {
  return { type: "audio", source: { type: "url", url }, meta: { role: "reference_audio" } };
}

function createMockFetch(
  calls: FetchCall[],
  taskResponses: unknown[] = [
    {
      data: {
        status: "SUCCESS",
        data: {
          output: { video_url: "https://cdn.example/video.mp4" },
          usage: { duration: 5, output_video_duration: 5, ratio: "adaptive" },
        },
      },
    },
  ],
): typeof fetch {
  let responseIndex = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.endsWith("/v1/video/generations")) {
      return new Response(JSON.stringify({ id: "task-happywan", status: "queued" }), { status: 200 });
    }
    const body = taskResponses[Math.min(responseIndex, taskResponses.length - 1)];
    responseIndex += 1;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

function createClient(fetch: typeof globalThis.fetch, sourceResolver = defaultGenerationSourceResolver) {
  return createGenerationClient({ apiKey: "test-key", fetch, sourceResolver });
}

function requestBody(calls: FetchCall[]): JsonRecord {
  return JSON.parse(String(calls[0]?.init.body ?? "{}")) as JsonRecord;
}

describe("newapi.happywanVideo adapter", () => {
  it("keeps the built-in declaration in sync with models/happywan.yaml", async () => {
    const yaml = await readFile(new URL("../../models/happywan.yaml", import.meta.url), "utf8");
    const fileDeclaration = parseGenerationModelDeclaration(yaml, "happywan.yaml");
    const client = createGenerationClient();

    expect(client.getModel("happywan")).toEqual(fileDeclaration);
    expect(fileDeclaration.adapter.type).toBe("newapi.happywanVideo");
  });

  it("submits a prompt-only request with the documented defaults and polls the new-api route", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(createMockFetch(calls));
    const output = await client.generate({
      model: "happywan",
      content: [textBlock("a red cube rotating on a white table")],
    });

    expect(calls.map((call) => [call.url, call.init.method])).toEqual([
      ["https://router.neta.art/v1/video/generations", "POST"],
      ["https://router.neta.art/v1/video/generations/task-happywan", "GET"],
    ]);
    expect(requestBody(calls)).toEqual({
      model: "happywan",
      prompt: "a red cube rotating on a white table",
      content: [],
      resolution: "720P",
      ratio: "adaptive",
      duration: 5,
      audio: true,
      watermark: false,
      return_last_frame: false,
      metadata: { reference_task_type: "auto", output_format: "mp4" },
    });
    expect(output).toEqual([
      {
        type: "video",
        source: { type: "url", url: "https://cdn.example/video.mp4" },
        meta: {
          task_id: "task-happywan",
          status: "succeeded",
          usage: { duration: 5, output_video_duration: 5, ratio: "adaptive" },
          resolution: "720P",
          ratio: "adaptive",
          duration: 5,
        },
      },
    ]);
  });

  it("preserves the order and role mapping of mixed media without adding text items", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(createMockFetch(calls));
    await client.generate({
      model: "happywan",
      content: [
        audioBlock("https://media.example/audio.mp3"),
        textBlock("image 1 follows the audio reference"),
        imageBlock("https://media.example/ref.png", "reference_image"),
        videoBlock("https://media.example/motion.mp4"),
        imageBlock("https://media.example/ref-2.png", "reference_image"),
      ],
      parameters: { task_type: "auto", output_format: "mov", resolution: "1080P", ratio: "9:16" },
    });

    expect(requestBody(calls)).toMatchObject({
      model: "happywan",
      prompt: "image 1 follows the audio reference",
      resolution: "1080P",
      ratio: "9:16",
      metadata: { reference_task_type: "auto", output_format: "mov" },
      content: [
        { type: "audio_url", audio_url: { url: "https://media.example/audio.mp3" }, role: "reference_audio" },
        { type: "image_url", image_url: { url: "https://media.example/ref.png" }, role: "reference_image" },
        { type: "video_url", video_url: { url: "https://media.example/motion.mp4" }, role: "reference_video" },
        { type: "image_url", image_url: { url: "https://media.example/ref-2.png" }, role: "reference_image" },
      ],
    });
    expect(requestBody(calls).content).not.toContainEqual(expect.objectContaining({ type: "text" }));
  });

  it("accepts media without a prompt and resolves image/audio base64 inputs as data URIs", async () => {
    const calls: FetchCall[] = [];
    const inlineSource: GenerationSource = { type: "base64", mediaType: "image/png", data: "aW1hZ2U=" };
    const resolvedSources: string[] = [];
    const client = createClient(createMockFetch(calls), (source) => {
      resolvedSources.push(source.type === "base64" ? source.mediaType : source.url);
      return defaultGenerationSourceResolver(source);
    });
    await client.generate({
      model: "happywan",
      content: [
        { type: "image", source: inlineSource, meta: { role: "reference_image" } },
        {
          type: "audio",
          source: { type: "base64", mediaType: "audio/mpeg", data: "YXVkaW8=" },
          meta: { role: "reference_audio" },
        },
      ],
    });

    const body = requestBody(calls);
    expect(body).not.toHaveProperty("prompt");
    expect(body.content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" }, role: "reference_image" },
      { type: "audio_url", audio_url: { url: "data:audio/mpeg;base64,YXVkaW8=" }, role: "reference_audio" },
    ]);
    expect(resolvedSources).toEqual(["image/png", "audio/mpeg"]);
  });

  it.each([
    ["text", [textBlock("a camera pan")], {}, "auto", 5, "adaptive"],
    ["first/last-frame", [imageBlock("https://media.example/start.png", "first_frame")], {}, "auto", 5, "adaptive"],
    [
      "reference",
      [imageBlock("https://media.example/ref.png", "reference_image")],
      { task_type: "reference" },
      "reference",
      5,
      "adaptive",
    ],
    [
      "edit defaults",
      [imageBlock("https://media.example/ref.png", "reference_image")],
      { task_type: "edit" },
      "edit",
      -1,
      "adaptive",
    ],
    [
      "extend defaults",
      [videoBlock("https://media.example/source.mp4")],
      { task_type: "extend" },
      "extend",
      5,
      "adaptive",
    ],
  ])("maps %s mode into HappyWan parameters and metadata", async (_mode, content, parameters, taskType, duration, ratio) => {
    const calls: FetchCall[] = [];
    const client = createClient(createMockFetch(calls));
    await client.generate({ model: "happywan", content, parameters });

    expect(requestBody(calls)).toMatchObject({ duration, ratio, metadata: { reference_task_type: taskType } });
  });

  it("returns the last frame as a separate image block when requested", async () => {
    const calls: FetchCall[] = [];
    const fetch = createMockFetch(calls, [
      {
        data: {
          status: "completed",
          data: {
            output: {
              video_url: "https://cdn.example/video.mp4",
              last_frame_url: "https://cdn.example/last.png",
            },
            usage: {
              duration: 8,
              input_video_duration: 3,
              output_video_duration: 5,
              SR: "720P",
              ratio: "16:9",
              fps: 24,
            },
          },
        },
      },
    ]);
    const output = await createClient(fetch).generate({
      model: "happywan",
      content: [textBlock("a moving scene")],
      parameters: { return_last_frame: true },
    });

    expect(output).toEqual([
      expect.objectContaining({
        type: "video",
        source: { type: "url", url: "https://cdn.example/video.mp4" },
        meta: {
          task_id: "task-happywan",
          status: "succeeded",
          usage: { duration: 8, input_video_duration: 3, output_video_duration: 5, SR: "720P", ratio: "16:9", fps: 24 },
          resolution: "720P",
          ratio: "16:9",
          duration: 8,
        },
      }),
      {
        type: "image",
        source: { type: "url", url: "https://cdn.example/last.png" },
        meta: { role: "last_frame", task_id: "task-happywan" },
      },
    ]);
  });

  it.each([
    [{ metadata: { url: "https://cdn.example/metadata.mp4" }, status: "SUCCESS" }, "https://cdn.example/metadata.mp4"],
    [{ data: { result_url: "https://cdn.example/data.mp4", status: "completed" } }, "https://cdn.example/data.mp4"],
    [{ result_url: "https://cdn.example/flat.mp4", status: "succeeded" }, "https://cdn.example/flat.mp4"],
    [
      {
        data: {
          data: { output: { video_url: "https://cdn.example/nested.mp4" }, usage: { duration: 9 } },
          status: "SUCCESS",
        },
      },
      "https://cdn.example/nested.mp4",
    ],
  ])("parses supported result URL/status envelope shapes", (response, expectedUrl) => {
    expect(parseHappywanTaskResult(response)).toMatchObject({ status: "succeeded", videoUrl: expectedUrl });
  });

  it("recognizes tail-frame URL in metadata and captures nested usage", () => {
    expect(
      parseHappywanTaskResult({
        data: {
          status: "succeeded",
          data: {
            output: { video_url: "https://cdn.example/video.mp4", last_frame_url: "https://cdn.example/end.png" },
            usage: {
              duration: 10,
              input_video_duration: 4,
              output_video_duration: 6,
              SR: "1080P",
              ratio: "16:9",
              fps: 30,
            },
          },
        },
      }),
    ).toMatchObject({
      status: "succeeded",
      videoUrl: "https://cdn.example/video.mp4",
      lastFrameUrl: "https://cdn.example/end.png",
      usage: { duration: 10, input_video_duration: 4, output_video_duration: 6, SR: "1080P", ratio: "16:9", fps: 30 },
    });
    expect(
      parseHappywanTaskResult({ metadata: { last_frame_url: "https://cdn.example/flat-end.png" } }).lastFrameUrl,
    ).toBe("https://cdn.example/flat-end.png");
  });

  it("rejects failed tasks with the provider failure reason", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(
      createMockFetch(calls, [{ data: { status: "FAILURE", fail_reason: "InvalidParameter: bad input" } }]),
    );

    await expect(client.generate({ model: "happywan", content: [textBlock("fail me")] })).rejects.toThrow(
      "HappyWan generation failed: InvalidParameter: bad input",
    );
  });

  it("times out while a task remains in progress", async () => {
    vi.useFakeTimers();
    try {
      const calls: FetchCall[] = [];
      const client = createClient(createMockFetch(calls, [{ data: { status: "RUNNING" } }]));
      const pending = client.generate({
        model: "happywan",
        content: [textBlock("wait")],
        parameters: { poll_interval: 30, max_wait: 30 },
      });
      const rejection = expect(pending).rejects.toBeInstanceOf(GenerationTimeoutError);
      await vi.advanceTimersByTimeAsync(61_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["prompt and media are required", [], {}, /prompt or at least one media input/],
    [
      "each media role is required",
      [{ type: "image", source: { type: "url", url: "https://media.example/image.png" } } as GenerationContentBlock],
      {},
      /role is required/,
    ],
    [
      "frame and reference modes cannot mix",
      [
        imageBlock("https://media.example/first.png", "first_frame"),
        imageBlock("https://media.example/ref.png", "reference_image"),
      ],
      {},
      /cannot be mixed/,
    ],
    [
      "first frame is unique",
      [
        imageBlock("https://media.example/a.png", "first_frame"),
        imageBlock("https://media.example/b.png", "first_frame"),
      ],
      {},
      /at most one first_frame/,
    ],
    [
      "reference images are capped at fifty",
      Array.from({ length: 51 }, (_, index) => imageBlock(`https://media.example/${index}.png`, "reference_image")),
      {},
      /at most 50 image/,
    ],
    [
      "reference videos are capped at ten",
      Array.from({ length: 11 }, (_, index) => videoBlock(`https://media.example/${index}.mp4`)),
      {},
      /at most 10 video/,
    ],
    [
      "reference audio is capped at ten",
      Array.from({ length: 11 }, (_, index) => audioBlock(`https://media.example/${index}.mp3`)),
      {},
      /at most 10 audio/,
    ],
    ["text mode requires auto task type", [textBlock("a shot")], { task_type: "reference" }, /require task_type=auto/],
    [
      "frame mode requires auto task type",
      [imageBlock("https://media.example/first.png", "first_frame")],
      { task_type: "edit" },
      /require task_type=auto/,
    ],
    [
      "edit rejects explicit non-adaptive ratio",
      [imageBlock("https://media.example/ref.png", "reference_image")],
      { task_type: "edit", ratio: "16:9" },
      /edit mode requires ratio=adaptive/,
    ],
    [
      "edit rejects explicit duration other than -1",
      [imageBlock("https://media.example/ref.png", "reference_image")],
      { task_type: "edit", duration: 5 },
      /edit mode requires duration=-1/,
    ],
    [
      "extend rejects explicit non-adaptive ratio",
      [videoBlock("https://media.example/source.mp4")],
      { task_type: "extend", ratio: "16:9" },
      /extend mode requires ratio=adaptive/,
    ],
    [
      "extend rejects non-video media",
      [imageBlock("https://media.example/ref.png", "reference_image")],
      { task_type: "extend" },
      /only accepts reference_video/,
    ],
    ["duration rejects zero and one", [textBlock("a shot")], { duration: 1 }, /duration must be -1.*2 to 45/],
  ])("validates before submission: %s", async (_label, content, parameters, message) => {
    let fetchCount = 0;
    const client = createClient(async () => {
      fetchCount += 1;
      return new Response("{}", { status: 200 });
    });
    await expect(client.generate({ model: "happywan", content, parameters })).rejects.toThrow(message);
    expect(fetchCount).toBe(0);
  });

  it("validates the total merged prompt limit before making a request", async () => {
    let fetchCount = 0;
    const client = createClient(async () => {
      fetchCount += 1;
      return new Response("{}", { status: 200 });
    });
    await expect(
      client.generate({ model: "happywan", content: [textBlock("a".repeat(15_000)), textBlock("b".repeat(10_001))] }),
    ).rejects.toBeInstanceOf(GenerationValidationError);
    expect(fetchCount).toBe(0);
  });

  it("uses automatic edit/extend defaults but rejects explicit conflicts", async () => {
    const client = createClient(async () => new Response("{}", { status: 200 }));
    const edit = client.validate({
      model: "happywan",
      content: [imageBlock("https://media.example/ref.png", "reference_image")],
      parameters: { task_type: "edit" },
    });
    const editPayload = await buildHappywanVideoPayload(edit, defaultGenerationSourceResolver);
    expect(editPayload).toMatchObject({ duration: -1, ratio: "adaptive", metadata: { reference_task_type: "edit" } });

    const extend = client.validate({
      model: "happywan",
      content: [videoBlock("https://media.example/source.mp4")],
      parameters: { task_type: "extend" },
    });
    const extendPayload = await buildHappywanVideoPayload(extend, defaultGenerationSourceResolver);
    expect(extendPayload.ratio).toBe("adaptive");

    await expect(
      client.generate({
        model: "happywan",
        content: [imageBlock("https://media.example/ref.png", "reference_image")],
        parameters: { task_type: "edit", duration: 6 },
      }),
    ).rejects.toBeInstanceOf(GenerationValidationError);
  });

  it("does not mistake an unrecognized state for success", () => {
    expect(parseHappywanTaskResult({ data: { status: "WAITING_FOR_PROVIDER" } }).status).toBe("processing");
  });

  it("retains provider failure details as a GenerationProviderError", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(createMockFetch(calls, [{ status: "failed", error: { message: "rejected" } }]));
    await expect(client.generate({ model: "happywan", content: [textBlock("a shot")] })).rejects.toBeInstanceOf(
      GenerationProviderError,
    );
  });
});
