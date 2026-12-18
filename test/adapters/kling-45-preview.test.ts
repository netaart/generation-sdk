import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { listBuiltinGenerationModels } from "../../src/builtins.js";
import {
  createGenerationClient,
  type GenerateRequest,
  type GenerationClientWithResult,
  type GenerationContentBlock,
  GenerationTimeoutError,
  GenerationValidationError,
  getGenerationAdapter,
  klingPreviewAdapter,
  parseGenerationModelDeclaration,
} from "../../src/index.js";

const MODEL = "kling-4.5-preview";
const TASK = "task_A1";
const DRAFT = "task_C2";
const VIDEO = "https://media.example/video.mp4?signature=abc";
const WATERMARK = "https://media.example/watermark.mp4";
const CREATED = 1795572000000;
const UPDATED = 1795572096000;
const EXPIRY = 1796781696000;
const USAGE = { input_duration: "0", output_duration: "3" };
const DRAFT_REQUEST = {
  model: MODEL,
  content: [{ type: "text", text: "Rain falls on a window" }],
  parameters: { operation: "text-to-video", duration: 3, resolution: "480p", aspect_ratio: "9:16" },
} satisfies GenerateRequest;

type Exchange = { method: string | undefined; path: string | undefined; auth: string | undefined; body: unknown };
type Reply = (request: Exchange, response: ServerResponse) => void;

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "x-request-id": `trace-${status}` });
  response.end(JSON.stringify({ code: 0, message: "", data }));
}

function task(status: string, fields: Record<string, unknown> = {}) {
  return { id: TASK, status, create_time: CREATED, update_time: UPDATED, ...fields };
}

function video(fields: Record<string, unknown> = {}) {
  return { type: "video", id: TASK, url: VIDEO, ...fields };
}

async function withGateway(
  reply: Reply,
  run: (client: GenerationClientWithResult, requests: Exchange[]) => Promise<void>,
): Promise<void> {
  const requests: Exchange[] = [];
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const exchange = {
      method: request.method,
      path: request.url,
      auth: request.headers.authorization,
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(exchange);
    reply(exchange, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback HTTP port");
  try {
    await run(
      createGenerationClient({ apiKey: "local-contract-test", baseUrl: `http://127.0.0.1:${address.port}` }),
      requests,
    );
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

function submitAndQuery(query: (response: ServerResponse) => void): Reply {
  return (request, response) => {
    if (request.method === "POST") send(response, 202, task("submitted"));
    else query(response);
  };
}

function frame(role: string, url: string, id?: string): GenerationContentBlock {
  return { type: "image", source: { type: "url", url }, meta: { role, ...(id === undefined ? {} : { id }) } };
}

const start = frame("first_frame", "https://media.example/start.png", "start");
const end = frame("last_frame", "https://media.example/end.jpg", "end");
const imageRequest = (content: GenerationContentBlock[]): GenerateRequest => ({
  model: MODEL,
  content,
  parameters: { operation: "image-to-video", duration: 3 },
});
const conversion = {
  model: MODEL,
  content: [],
  parameters: { operation: "draft-to-video", draft_id: DRAFT },
} satisfies GenerateRequest;

function validate(request: GenerateRequest): void {
  createGenerationClient().validate(request);
}

describe("Kling 4.5 Preview model declaration", () => {
  it("discovers the model, exports the checked-in YAML, and validates each example", async () => {
    const client = createGenerationClient();
    const shipped = await readFile(new URL(`../../models/${MODEL}.yaml`, import.meta.url), "utf8");
    const parsed = parseGenerationModelDeclaration(shipped, `${MODEL}.yaml`);
    expect(client.getModel(MODEL)).toEqual(parsed);
    expect(client.listModels().filter((item) => item.model === MODEL)).toEqual([parsed]);
    expect(listBuiltinGenerationModels().filter((item) => item.model === MODEL)).toEqual([parsed]);
    expect(getGenerationAdapter(parsed.adapter.type)).toBe(klingPreviewAdapter);
    expect(client.stringifyModelConfig(MODEL)).toBe(shipped);
    expect(parsed.examples).toHaveLength(3);
    for (const example of parsed.examples ?? []) client.validate(example.request);
  });

  it("uses the default Router and observes requests before network access", async () => {
    const stop = new Error("stop at request observer");
    const client = createGenerationClient({
      apiKey: "local-contract-test",
      debug: {
        enabled: true,
        logger(event) {
          expect(event).toMatchObject({
            type: "request",
            method: "POST",
            url: `https://router.neta.art/kling/text-to-video/${MODEL}`,
            headers: { Authorization: "[REDACTED]" },
          });
          throw stop;
        },
      },
    });
    await expect(client.generate(DRAFT_REQUEST)).rejects.toBe(stop);
  });

  it.each([
    undefined,
    null,
    2,
    46,
    3.5,
    "3",
  ])("rejects an invalid duration for both generation operations: %s", (duration) => {
    for (const request of [DRAFT_REQUEST, imageRequest([start])]) {
      expect(() => validate({ ...request, parameters: { ...request.parameters, duration } })).toThrow(
        GenerationValidationError,
      );
    }
  });

  it.each([3, 45])("accepts the duration boundary %s", (duration) => {
    for (const request of [DRAFT_REQUEST, imageRequest([start])]) {
      validate({ ...request, parameters: { ...request.parameters, duration } });
    }
  });

  it.each([
    ["missing operation", { ...DRAFT_REQUEST, parameters: { duration: 3 } }],
    ["unknown operation", { ...DRAFT_REQUEST, parameters: { operation: "video-to-video" } }],
    ["blank text", { ...DRAFT_REQUEST, content: [{ type: "text", text: "  " }] }],
    ["excess prompt length", { ...DRAFT_REQUEST, content: [{ type: "text", text: "雨".repeat(22_001) }] }],
    [
      "unsupported aspect ratio",
      { ...DRAFT_REQUEST, parameters: { ...DRAFT_REQUEST.parameters, aspect_ratio: "3:2" } },
    ],
    ["unsupported resolution", { ...DRAFT_REQUEST, parameters: { ...DRAFT_REQUEST.parameters, resolution: "720p" } }],
    [
      "image aspect ratio",
      { ...imageRequest([start]), parameters: { ...imageRequest([start]).parameters, aspect_ratio: "9:16" } },
    ],
    [
      "callback URL",
      { ...DRAFT_REQUEST, parameters: { ...DRAFT_REQUEST.parameters, callback_url: "https://example.com/cb" } },
    ],
    ["external task ID", { ...DRAFT_REQUEST, meta: { external_task_id: "external-id" } }],
    ["provider payload override", { ...DRAFT_REQUEST, meta: { options: { callback_url: "https://example.com/cb" } } }],
    ["text with media", { ...DRAFT_REQUEST, content: [...DRAFT_REQUEST.content, start] }],
    ["missing first frame", imageRequest([end])],
    ["duplicate frame role", imageRequest([start, start])],
    ["duplicate frame ID", imageRequest([start, frame("last_frame", "https://media.example/end.jpg", "start")])],
    ["invalid frame ID", imageRequest([frame("first_frame", "https://media.example/start.png", "-start")])],
    ["unknown frame role", imageRequest([frame("reference_image", "https://media.example/start.png")])],
    ["non-HTTPS media", imageRequest([frame("first_frame", "http://media.example/start.png")])],
    [
      "unsupported base64",
      imageRequest([
        {
          type: "image",
          source: { type: "base64", mediaType: "image/webp", data: "UklGRg==" },
          meta: { role: "first_frame" },
        },
      ]),
    ],
    ["unbound reference", imageRequest([start, { type: "text", text: "从@missing开始" }])],
    ["conversion with prompt", { ...conversion, content: [{ type: "text", text: "new prompt" }] }],
    ["conversion with frame", { ...conversion, content: [start] }],
    ["conversion with duration", { ...conversion, parameters: { ...conversion.parameters, duration: 3 } }],
    ["conversion with aspect ratio", { ...conversion, parameters: { ...conversion.parameters, aspect_ratio: "9:16" } }],
    [
      "conversion with draft resolution",
      { ...conversion, parameters: { ...conversion.parameters, resolution: "480p" } },
    ],
    [
      "conversion with upstream ID",
      { ...conversion, parameters: { ...conversion.parameters, draft_id: "upstream-draft-id" } },
    ],
  ] satisfies Array<[string, GenerateRequest]>)("rejects %s locally", (_case, request) => {
    expect(() => validate(request)).toThrow(GenerationValidationError);
  });
});

describe("Kling 4.5 Preview HTTP contract", () => {
  it("generates a 3s vertical draft and polls submitted, processing, and succeeded on one public task", async () => {
    const statuses = [
      task("submitted"),
      task("processing"),
      task("succeeded", {
        outputs: [video({ expires_at: EXPIRY })],
        usage: USAGE,
      }),
    ];
    await withGateway(
      submitAndQuery((response) => send(response, 200, [statuses.shift()])),
      async (client, requests) => {
        const result = await client.generateResult({
          ...DRAFT_REQUEST,
          parameters: { ...DRAFT_REQUEST.parameters, poll_interval: 1 },
        });
        expect(requests).toEqual([
          {
            method: "POST",
            path: `/kling/text-to-video/${MODEL}`,
            auth: "Bearer local-contract-test",
            body: {
              prompt: "Rain falls on a window",
              settings: { resolution: "480p", duration: 3, aspect_ratio: "9:16" },
            },
          },
          ...Array.from({ length: 3 }, () => ({
            method: "GET",
            path: `/kling/tasks/${TASK}`,
            auth: "Bearer local-contract-test",
            body: undefined,
          })),
        ]);
        expect(result).toEqual({
          requestId: "trace-200",
          content: [
            {
              type: "video",
              source: { type: "url", url: VIDEO },
              meta: {
                task_id: TASK,
                status: "succeeded",
                create_time: CREATED,
                update_time: UPDATED,
                output_id: TASK,
                draft_id: TASK,
                expires_at: EXPIRY,
                usage: USAGE,
              },
            },
          ],
        });
      },
    );
  });

  it("sends both named frames and preserves material references and email addresses", async () => {
    const prompt = "从@start开始，结束于@end，保留 contact@demo.com";
    const png = await readFile(new URL("../live/fixtures/red-square.png", import.meta.url), "base64");
    const first: GenerationContentBlock = {
      type: "image",
      source: { type: "base64", mediaType: "image/png", data: png },
      meta: { role: "first_frame", id: "start" },
    };
    await withGateway(
      submitAndQuery((response) =>
        send(response, 200, [
          task("succeeded", {
            outputs: [video({ duration: "3.02" })],
            usage: USAGE,
          }),
        ]),
      ),
      async (client, requests) => {
        const output = await client.generate(imageRequest([{ type: "text", text: prompt }, end, first]));
        expect(requests).toHaveLength(2);
        expect(requests[0]).toMatchObject({
          method: "POST",
          path: `/kling/image-to-video/${MODEL}`,
          body: {
            contents: [
              { type: "prompt", text: prompt },
              { type: "first_frame", url: png, id: "start" },
              { type: "last_frame", url: "https://media.example/end.jpg", id: "end" },
            ],
            settings: { resolution: "1080p", duration: 3 },
          },
        });
        expect(output[0]?.meta).toMatchObject({ output_id: TASK, duration: "3.02", usage: USAGE });
        expect(output[0]?.meta).not.toHaveProperty("draft_id");
      },
    );
  });

  it("sends image generation without a prompt or aspect ratio", async () => {
    await withGateway(
      submitAndQuery((response) => send(response, 200, [task("succeeded", { outputs: [video()], usage: USAGE })])),
      async (client, requests) => {
        await client.generate(imageRequest([start]));
        expect(requests[0]?.body).toEqual({
          contents: [{ type: "first_frame", url: "https://media.example/start.png", id: "start" }],
          settings: { resolution: "1080p", duration: 3 },
        });
      },
    );
  });

  it("converts only the specified public draft and preserves official watermark fields", async () => {
    await withGateway(
      submitAndQuery((response) =>
        send(response, 200, [
          task("succeeded", {
            outputs: [video({ watermark_url: WATERMARK })],
            usage: USAGE,
          }),
        ]),
      ),
      async (client, requests) => {
        const output = await client.generateResult({
          ...conversion,
          parameters: { ...conversion.parameters, watermark: true },
        });
        expect(requests).toHaveLength(2);
        expect(requests[0]).toMatchObject({ method: "POST", path: `/kling/draft-to-video/${MODEL}` });
        expect(requests[0]?.body).toEqual({
          draft_id: DRAFT,
          settings: { resolution: "1080p" },
          options: { watermark_info: { enabled: true } },
        });
        expect(output.content[0]?.meta).toMatchObject({ output_id: TASK, watermark_url: WATERMARK, usage: USAGE });
        expect(output.content[0]?.meta).not.toHaveProperty("expires_at");
        expect(output.content[0]?.meta).not.toHaveProperty("draft_id");
      },
    );
  });

  it("keeps the failed task ID and the gateway failure message without resubmitting", async () => {
    await withGateway(
      submitAndQuery((response) => send(response, 200, [task("failed", { message: "Draft has expired" })])),
      async (client, requests) => {
        await expect(client.generate(conversion)).rejects.toMatchObject({
          name: "GenerationProviderError",
          details: { taskId: TASK, status: "failed", message: "Draft has expired", requestId: "trace-200" },
        });
        expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      },
    );
  });

  it("reports the last status and task ID when the overall polling deadline expires", async () => {
    await withGateway(
      submitAndQuery((response) => send(response, 200, [task("processing")])),
      async (client, requests) => {
        const result = client.generate({ ...DRAFT_REQUEST, parameters: { ...DRAFT_REQUEST.parameters, max_wait: 1 } });
        await expect(result).rejects.toBeInstanceOf(GenerationTimeoutError);
        await expect(result).rejects.toMatchObject({ details: { taskId: TASK, status: "processing" } });
        expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      },
    );
  });

  it("bounds a stalled response body by the overall polling deadline", async () => {
    await withGateway(
      submitAndQuery((response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"code":0,');
      }),
      async (client, requests) => {
        await expect(
          client.generate({ ...DRAFT_REQUEST, parameters: { ...DRAFT_REQUEST.parameters, max_wait: 1 } }),
        ).rejects.toMatchObject({
          name: "GenerationTimeoutError",
          details: { taskId: TASK, status: "submitted" },
        });
        expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      },
    );
  });

  it.each([
    ["invalid task envelope", task("processing")],
    ["mismatched task", [task("processing", { id: "task_X9" })]],
    ["unknown status", [task("done")]],
    ["successful task with no video", [task("succeeded", { outputs: [], usage: USAGE })]],
    ["successful draft without expiry", [task("succeeded", { outputs: [video()], usage: USAGE })]],
    ["successful draft without usage", [task("succeeded", { outputs: [video({ expires_at: EXPIRY })] })]],
  ])("rejects %s with the known task ID", async (_case, data) => {
    await withGateway(
      submitAndQuery((response) => send(response, 200, data)),
      async (client, requests) => {
        await expect(client.generate(DRAFT_REQUEST)).rejects.toMatchObject({
          details: { taskId: TASK, requestId: "trace-200" },
        });
        expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      },
    );
  });

  it("retains the task ID if the polling connection fails", async () => {
    await withGateway(
      submitAndQuery((response) => response.destroy()),
      async (client, requests) => {
        await expect(client.generate(DRAFT_REQUEST)).rejects.toMatchObject({
          details: { taskId: TASK, method: "GET", path: `/kling/tasks/${TASK}` },
        });
        expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      },
    );
  });

  it("preserves the router HTTP status and error message when submission is rejected", async () => {
    await withGateway(
      (_request, response) => {
        response.writeHead(400, { "Content-Type": "application/json", "x-oneapi-request-id": "router-rejection" });
        response.end(JSON.stringify({ error: { message: "Access to the model is denied" } }));
      },
      async (client, requests) => {
        await expect(client.generate(DRAFT_REQUEST)).rejects.toMatchObject({
          status: 400,
          details: { message: "Access to the model is denied", requestId: "router-rejection" },
        });
        expect(requests.map(({ method }) => method)).toEqual(["POST"]);
      },
    );
  });

  it.each(["disconnect", "redirect", "malformed acceptance"])("does not repeat a POST on %s", async (failure) => {
    await withGateway(
      (_request, response) => {
        if (failure === "disconnect") response.destroy();
        else if (failure === "redirect") response.writeHead(307, { Location: "/second-submission" }).end();
        else send(response, 202, { id: "upstream-id" });
      },
      async (client, requests) => {
        await expect(client.generate(DRAFT_REQUEST)).rejects.toBeInstanceOf(Error);
        expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
          { method: "POST", path: `/kling/text-to-video/${MODEL}` },
        ]);
      },
    );
  });
});
