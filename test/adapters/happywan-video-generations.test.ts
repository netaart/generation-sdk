import { describe, expect, it, vi } from "vitest";
import { buildHappywanVideoPayload, parseHappywanTaskResult } from "../../src/adapters/happywan-video-generations.js";
import {
  createGenerationClient,
  type GenerationContentBlock,
  GenerationProviderError,
  GenerationTimeoutError,
  GenerationValidationError,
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

function createClient(fetch: typeof globalThis.fetch) {
  return createGenerationClient({ apiKey: "test-key", fetch });
}

function requestBody(calls: FetchCall[]): JsonRecord {
  return JSON.parse(String(calls[0]?.init.body ?? "{}")) as JsonRecord;
}

describe("newapi.happywanVideo adapter", () => {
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

  it("preserves media order and maps roles without sending text content items", async () => {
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
  });

  it("submits reference mode with media and no prompt", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(createMockFetch(calls));
    await client.generate({
      model: "happywan",
      content: [imageBlock("https://media.example/ref.png", "reference_image")],
      parameters: { task_type: "reference" },
    });

    expect(requestBody(calls)).toMatchObject({
      model: "happywan",
      metadata: { reference_task_type: "reference", output_format: "mp4" },
      content: [{ type: "image_url", image_url: { url: "https://media.example/ref.png" }, role: "reference_image" }],
    });
    expect(requestBody(calls)).not.toHaveProperty("prompt");
  });

  it("returns the last frame as an image block and carries nested usage on the video", async () => {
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
    [
      { metadata: { url: "https://cdn.example/metadata.mp4" }, status: "SUCCESS" },
      "https://cdn.example/metadata.mp4",
      undefined,
    ],
    [
      { data: { result_url: "https://cdn.example/data.mp4", status: "completed" } },
      "https://cdn.example/data.mp4",
      undefined,
    ],
    [{ result_url: "https://cdn.example/flat.mp4", status: "succeeded" }, "https://cdn.example/flat.mp4", undefined],
    [
      {
        data: {
          data: { output: { video_url: "https://cdn.example/nested.mp4" }, usage: { duration: 9 } },
          status: "SUCCESS",
        },
      },
      "https://cdn.example/nested.mp4",
      undefined,
    ],
    [
      {
        status: "succeeded",
        result_url: "https://cdn.example/flat-frame.mp4",
        metadata: { last_frame_url: "https://cdn.example/flat-frame.png" },
      },
      "https://cdn.example/flat-frame.mp4",
      "https://cdn.example/flat-frame.png",
    ],
  ])("parses supported task result shapes", (response, expectedUrl, expectedLastFrameUrl) => {
    expect(parseHappywanTaskResult(response)).toMatchObject({
      status: "succeeded",
      videoUrl: expectedUrl,
      ...(expectedLastFrameUrl ? { lastFrameUrl: expectedLastFrameUrl } : {}),
    });
  });

  it("rejects failed tasks with the provider reason as a GenerationProviderError", async () => {
    const calls: FetchCall[] = [];
    const client = createClient(
      createMockFetch(calls, [{ data: { status: "FAILURE", fail_reason: "InvalidParameter: bad input" } }]),
    );
    const error = await client.generate({ model: "happywan", content: [textBlock("fail me")] }).then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(GenerationProviderError);
    expect(error).toMatchObject({ message: "HappyWan generation failed: InvalidParameter: bad input" });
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

  it("rejects media roles outside the HappyWan mapping", async () => {
    const client = createClient(createMockFetch([]));
    const input = client.validate({
      model: "happywan",
      content: [imageBlock("https://media.example/ref.png", "reference_image")],
    });
    const image = input.request.content[0];
    if (!image || image.type !== "image") throw new Error("Expected image input");
    image.meta = { role: "unknown_role" };

    await expect(buildHappywanVideoPayload(input, defaultGenerationSourceResolver)).rejects.toBeInstanceOf(
      GenerationValidationError,
    );
  });

  it.each([
    ["prompt and media are required", [], {}, /prompt or at least one media input/],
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
    ["duration rejects zero", [textBlock("a shot")], { duration: 0 }, /duration must be -1.*2 to 45/],
    ["duration rejects one", [textBlock("a shot")], { duration: 1 }, /duration must be -1.*2 to 45/],
  ])("validates cross-field rules before submission: %s", async (_label, content, parameters, message) => {
    let fetchCount = 0;
    const client = createClient(async () => {
      fetchCount += 1;
      return new Response("{}", { status: 200 });
    });
    await expect(client.generate({ model: "happywan", content, parameters })).rejects.toThrow(message);
    expect(fetchCount).toBe(0);
  });

  it("defaults edit duration and edit/extend ratios for their task modes", async () => {
    const client = createClient(async () => new Response("{}", { status: 200 }));
    const edit = client.validate({
      model: "happywan",
      content: [imageBlock("https://media.example/ref.png", "reference_image")],
      parameters: { task_type: "edit" },
    });
    const editPayload = await buildHappywanVideoPayload(edit, defaultGenerationSourceResolver);
    expect(editPayload).toMatchObject({ duration: -1, ratio: "adaptive" });

    const extend = client.validate({
      model: "happywan",
      content: [videoBlock("https://media.example/source.mp4")],
      parameters: { task_type: "extend" },
    });
    const extendPayload = await buildHappywanVideoPayload(extend, defaultGenerationSourceResolver);
    expect(extendPayload.ratio).toBe("adaptive");
  });
});
