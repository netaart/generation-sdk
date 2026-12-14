import { describe, expect, it, vi } from "vitest";
import {
  builtinGenerationAdapters,
  createGenerationClient,
  type GenerateOptions,
  type GenerationContentBlock,
  GenerationResumeUnsupportedError,
  parseGenerationModelDeclaration,
} from "../src/index.js";

type FetchCall = { method: string; url: string };

type Fixture = {
  adapter: string;
  model: string;
  content: GenerationContentBlock[];
  parameters?: Record<string, unknown>;
  submitResponse: unknown;
  pollResponse: unknown;
};

const text = (value: string): GenerationContentBlock => ({ type: "text", text: value });

const FIXTURES: Fixture[] = [
  {
    adapter: "ark.videoGenerations",
    model: "seedance-2-0-fast",
    content: [text("a paper boat on calm water")],
    submitResponse: { task_id: "task-1" },
    pollResponse: { data: { status: "SUCCESS", result_url: "https://example.com/out.mp4" } },
  },
  {
    adapter: "kling.videoGenerations",
    model: "kling-text-to-video",
    content: [text("a paper boat on calm water")],
    submitResponse: { data: { task_id: "task-1" } },
    pollResponse: { status: "completed", progress: 100, metadata: { url: "https://example.com/out.mp4" } },
  },
  {
    adapter: "newapi.happywanVideo",
    model: "happywan",
    content: [text("a red kite over a harbor")],
    submitResponse: { id: "task-1", status: "queued" },
    pollResponse: {
      data: { status: "SUCCESS", data: { output: { video_url: "https://example.com/out.mp4" } } },
    },
  },
  {
    adapter: "minimax.h3VideoGenerations",
    model: "minimax-h3",
    content: [text("a red cube rotating on a white table")],
    submitResponse: { id: "task-1", status: "queued" },
    pollResponse: {
      code: "success",
      data: { task_id: "task-1", status: "SUCCESS", result_url: "https://example.com/out.mp4" },
    },
  },
  {
    adapter: "video.upscaleNative",
    model: "video-upscale-native",
    content: [{ type: "video", source: { type: "url", url: "https://example.com/in.mp4" } }],
    submitResponse: { id: "task-1", status: "queued" },
    pollResponse: { status: "completed", metadata: { url: "https://example.com/out.mp4" }, progress: 100 },
  },
  {
    adapter: "meshy.tasks",
    model: "meshy",
    content: [text("a wooden chest")],
    parameters: { operation: "text-to-3d" },
    submitResponse: { result: "task-1" },
    pollResponse: { id: "task-1", status: "SUCCEEDED", model_urls: { glb: "https://example.com/a.glb" } },
  },
  {
    adapter: "suno.tasks",
    model: "suno_music_chirp_fenix",
    content: [text("warm piano")],
    parameters: { max_wait: 30 },
    submitResponse: { code: "success", data: "task-1" },
    pollResponse: {
      code: "success",
      data: {
        task_id: "task-1",
        action: "music",
        status: "SUCCESS",
        data: [{ id: "clip_1", audio_url: "https://example.com/song.mp3", title: "Warm Horizon" }],
      },
    },
  },
];

function fakeFetch(fixture: Fixture, calls: FetchCall[], events: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(input) });
    events.push(method === "POST" ? "submit" : "poll");
    return new Response(JSON.stringify(method === "POST" ? fixture.submitResponse : fixture.pollResponse), {
      status: 200,
    });
  }) as typeof fetch;
}

const pollingRequest = (fixture: Fixture) => ({
  model: fixture.model,
  content: fixture.content,
  ...(fixture.parameters ? { parameters: fixture.parameters } : {}),
});

describe("submission reporting and resume", () => {
  it.each(FIXTURES)("$adapter reports the accepted task before polling it", async (fixture) => {
    const calls: FetchCall[] = [];
    const events: string[] = [];
    const client = createGenerationClient({ apiKey: "key", fetch: fakeFetch(fixture, calls, events) });

    const output = await client.generate(pollingRequest(fixture), {
      onSubmitted: (submission) => {
        events.push(`submitted:${submission.taskId}`);
      },
    });

    expect(output.length).toBeGreaterThan(0);
    expect(events[0]).toBe("submit");
    expect(events[1]).toBe("submitted:task-1");
    expect(events.slice(2).every((event) => event === "poll")).toBe(true);
  });

  it.each(FIXTURES)("$adapter resumes a reported task without submitting again", async (fixture) => {
    const calls: FetchCall[] = [];
    const client = createGenerationClient({ apiKey: "key", fetch: fakeFetch(fixture, calls) });
    const submitted = await client.generateResult(pollingRequest(fixture));

    const resumedCalls: FetchCall[] = [];
    const resolveSource = vi.fn(() => {
      throw new Error("resume must not resolve sources");
    });
    const resumedClient = createGenerationClient({
      apiKey: "key",
      fetch: fakeFetch(fixture, resumedCalls),
      sourceResolver: resolveSource,
    });
    const options: GenerateOptions = { resume: { taskId: "task-1" } };

    const resumed = await resumedClient.generateResult(pollingRequest(fixture), options);

    expect(resumed).toEqual(submitted);
    expect(resumedCalls.map((call) => call.method)).toEqual(["GET"]);
    expect(resumedCalls[0]?.url).toContain("task-1");
    expect(resolveSource).not.toHaveBeenCalled();
  });

  it("waits for the submission report before polling", async () => {
    const fixture = FIXTURES[0] as Fixture;
    const calls: FetchCall[] = [];
    let releaseReport: () => void = () => undefined;
    const client = createGenerationClient({ apiKey: "key", fetch: fakeFetch(fixture, calls) });

    const pending = client.generate(pollingRequest(fixture), {
      onSubmitted: () =>
        new Promise<void>((resolve) => {
          releaseReport = resolve;
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.map((call) => call.method)).toEqual(["POST"]);

    releaseReport();
    await pending;
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
  });

  it("http.poll reports the declared task ID and resumes from it", async () => {
    const declaration = parseGenerationModelDeclaration(`
schema: neta.generation.model.v2
model: poll-resume
content: { input: [] }
adapter:
  type: http.poll
  submit: { path: /tasks }
  taskId: data.id
  poll: { path: "/tasks/{taskId}", intervalSec: 0.01, maxWaitSec: 1, status: { path: status } }
  output: [{ type: text, text: result }]
`);
    const calls: FetchCall[] = [];
    const events: string[] = [];
    const responses: Record<string, unknown> = {
      POST: { data: { id: "job-1" } },
      GET: { status: "succeeded", result: "done" },
    };
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url: String(input) });
      events.push(method === "POST" ? "submit" : "poll");
      return new Response(JSON.stringify(responses[method]));
    }) as typeof fetch;
    const client = createGenerationClient({
      apiKey: "key",
      models: [declaration],
      includeBuiltinModels: false,
      fetch: fetchMock,
    });

    const output = await client.generate(
      { model: declaration.model, content: [] },
      {
        onSubmitted: (submission) => {
          events.push(`submitted:${submission.taskId}`);
        },
      },
    );

    expect(output).toEqual([text("done")]);
    expect(events).toEqual(["submit", "submitted:job-1", "poll"]);
    expect(calls[1]?.url).toContain("/tasks/job-1");

    calls.length = 0;
    await expect(
      client.generate({ model: declaration.model, content: [] }, { resume: { taskId: "job-1" } }),
    ).resolves.toEqual([text("done")]);
    expect(calls).toEqual([{ method: "GET", url: expect.stringContaining("/tasks/job-1") }]);
  });

  it("every built-in adapter that polls can resume", () => {
    for (const { adapter } of FIXTURES) {
      expect(typeof builtinGenerationAdapters[adapter]?.resume, adapter).toBe("function");
    }
    expect(typeof builtinGenerationAdapters["http.poll"]?.resume).toBe("function");
  });

  it("fails a resume request for an adapter that cannot resume without sending anything", async () => {
    const fetchMock = vi.fn();
    const client = createGenerationClient({ apiKey: "key", fetch: fetchMock as typeof fetch });

    await expect(
      client.generateResult({ model: "gpt-image-2", content: [text("a red kite")] }, { resume: { taskId: "task-1" } }),
    ).rejects.toBeInstanceOf(GenerationResumeUnsupportedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
