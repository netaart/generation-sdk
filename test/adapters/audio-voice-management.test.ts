import { expect, it, vi } from "vitest";
import {
  createGenerationClient,
  type GenerateRequest,
  GenerationError,
  GenerationProviderError,
  GenerationValidationError,
} from "../../src/index.js";

const routingModel = "inworld-tts-2-flash";
const baseUrl = "https://gateway.example";
const voices = `${baseUrl}/v1/audio/voices`;
const modelQuery = `model=${routingModel}`;
const voiceId = "Workspace__Case+Sensitive?ID";
const voicePath = `${voices}/Workspace__Case%2BSensitive%3FID`;
const request = (
  text: string,
  parameters?: Record<string, unknown>,
  model = "inworld-voice-management",
): GenerateRequest => ({
  model,
  content: [{ type: "text", text }],
  ...(parameters ? { parameters } : {}),
});
const draftRequest = request("A clear, warm narrator.", {
  operation: "design",
  preview_text: "Welcome to the harbor.",
  language: "en-US",
  candidates: 2,
  design_prompt_mode: "DESIGN_PROMPT_MODE_VERBATIM",
});
const deleteRequest = request(voiceId, undefined, "inworld-voice-delete");
const voice = { object: "audio.voice", id: voiceId, provider: "inworld", status: "active", tags: ["sdk-dev"] };

function previewWav(frequency: number): string {
  // 800 unsigned 8-bit mono PCM samples at 8 kHz (0.1 s).
  const header = Buffer.from(
    "524946464403000057415645666d74201000000001000100401f0000401f0000010008006461746120030000",
    "hex",
  );
  const samples = Buffer.alloc(800);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(128 + 32 * Math.sin((2 * Math.PI * frequency * i) / 8000));
  }
  return Buffer.concat([header, samples]).toString("base64");
}

it("returns previews in their original bytes and MIME, explicitly mapped to unique draft IDs", async () => {
  const ids = ["Workspace__DraftB", "Workspace__DraftA"];
  const audio = [previewWav(330), previewWav(550)];
  const data = ids.map((id, index) => ({
    object: "audio.voice",
    id,
    provider: "inworld",
    type: "design",
    status: "draft",
    display_name: `Candidate ${index + 1}`, // An upstream metadata extension should survive.
    preview_audio: { data: audio[index], content_type: "audio/wav" },
  }));
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ object: "list", data }, { headers: { "x-oneapi-request-id": "design-req" } }),
  );
  const logger = vi.fn();
  const client = createGenerationClient({ apiKey: "test", baseUrl, fetch, debug: { enabled: true, logger } });
  const result = await client.generateResult(draftRequest);

  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    voices,
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
    }),
  );
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    model: routingModel,
    type: "design",
    prompt: "A clear, warm narrator.",
    preview_text: "Welcome to the harbor.",
    candidates: 2,
    language: "en-US",
    provider_options: { design_prompt_mode: "DESIGN_PROMPT_MODE_VERBATIM" },
  });
  expect(result.requestId).toBe("design-req");
  expect(result.cost).toBeUndefined();
  const [metadata, ...previews] = result.content;
  expect(metadata?.type).toBe("text");
  const { data: drafts } = JSON.parse(metadata?.type === "text" ? metadata.text : "null");
  expect(drafts).toEqual(
    data.map(({ preview_audio, ...fields }, index) => ({ ...fields, preview_output_index: index + 1 })),
  );
  expect(previews).toEqual(
    ids.map((id, index) => ({
      type: "audio",
      source: { type: "base64", mediaType: "audio/wav", data: audio[index] },
      meta: { role: "preview", voice_id: id },
    })),
  );
  for (const base64 of audio) expect(JSON.stringify(logger.mock.calls)).not.toContain(base64);
});

const pageToken = "001+/?=";
const listed = { object: "list", data: [voice], next_page_token: pageToken };
const capacity = { object: "audio.voice.capacity", provider: "inworld", used: 0, max: null };
const deleted = { object: "audio.voice.deleted", id: voiceId, deleted: true };

it.each([
  [
    "publish",
    request(voiceId, { operation: "publish", tags: ["sdk-dev"] }),
    "POST",
    `${voicePath}/publish?${modelQuery}`,
    voice,
    { tags: ["sdk-dev"] },
  ],
  ["get", request(voiceId, { operation: "get" }), "GET", `${voicePath}?${modelQuery}`, voice, undefined],
  [
    "list",
    request("list", { operation: "list", tag: "sdk dev", limit: 1, page_token: pageToken }),
    "GET",
    `${voices}?${modelQuery}&limit=1&page_token=001%2B%2F%3F%3D&tag=sdk+dev`,
    listed,
    undefined,
  ],
  [
    "capacity",
    request("capacity", { operation: "capacity" }),
    "GET",
    `${voices}/capacity?${modelQuery}`,
    capacity,
    undefined,
  ],
  ["delete", deleteRequest, "DELETE", `${voicePath}?${modelQuery}`, deleted, undefined],
] as const)("routes %s through the declared model and returns machine-readable JSON", async (_op, input, method, url, output, payload) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(output));
  const client = createGenerationClient({ apiKey: "test", baseUrl, fetch });
  const [result, ...extra] = await client.generate(input);
  expect(result?.type).toBe("text");
  expect(JSON.parse(result?.type === "text" ? result.text : "null")).toEqual(output);
  expect(extra).toHaveLength(0);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method }));
  expect(fetch.mock.calls[0]?.[1]?.body).toBe(payload === undefined ? undefined : JSON.stringify(payload));
});

it("rejects empty content, invalid tags, operation-specific parameters, and route-changing IDs before fetch", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createGenerationClient({ apiKey: "test", fetch });
  for (const input of [
    { ...request("capacity", { operation: "capacity" }), content: [] },
    request("list", { operation: "list", tag: 'ambiguous"tag' }),
    request(voiceId, { operation: "publish", limit: 1 }),
    request("..", undefined, "inworld-voice-delete"),
    request("Workspace/DraftId", undefined, "inworld-voice-delete"),
    request("capacity", { operation: "get" }),
    request("list", { operation: "delete" }, "inworld-voice-delete"),
  ]) {
    await expect(client.generate(input)).rejects.toBeInstanceOf(GenerationValidationError);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [
    "do not confirm publishing a different ID",
    request(voiceId, { operation: "publish" }),
    { ...voice, id: "AnotherID" },
  ],
  ["do not report deletion for an empty or non-acknowledging body", deleteRequest, null],
  [
    "do not surface a draft with no audible preview",
    draftRequest,
    { object: "list", data: [{ ...voice, status: "draft" }] },
  ],
] as const)("%s", async (_case, input, output) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    output ? Response.json(output) : new Response(null, { status: 204 }),
  );
  const client = createGenerationClient({ apiKey: "test", fetch });
  await expect(client.generate(input)).rejects.toThrow("returned an invalid result");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  {
    name: "Router provider failure",
    status: 502,
    headers: new Headers({ "x-request-id": "router-17" }),
    body: {
      error: {
        code: "upstream_error",
        type: "upstream_error",
        message: "private provider detail (request id: newapi-17)",
      },
      new_api: {
        request_id: "router-17",
        upstream_request_id: "newapi-17",
        // Exercise differing status codes so the diagnostic cannot replace the outer status.
        upstream_status: 500,
        upstream_content_type: "application/json",
        upstream_response_body: '{"error":{"message":"private upstream body"}}',
      },
    },
    expected: {
      status: 502,
      code: "upstream_error",
      requestId: "router-17",
      upstreamRequestId: "newapi-17",
      upstreamStatus: 500,
    },
    diagnostics: "HTTP 502; upstream HTTP 500; code: upstream_error; request ID(s): router-17, newapi-17",
    uncertain: true,
  },
  {
    name: "new-api voice_not_found",
    status: 404,
    headers: new Headers({ "x-oneapi-request-id": "newapi-404" }),
    body: {
      error: {
        code: "voice_not_found",
        type: "invalid_request_error",
        message: "private provider detail (request id: newapi-404)",
      },
    },
    expected: { status: 404, code: "voice_not_found", requestId: "newapi-404", upstreamStatus: undefined },
    diagnostics: "HTTP 404; code: voice_not_found; request ID(s): newapi-404",
    uncertain: false,
  },
])("fails DELETE once on $name with bounded diagnostics", async ({
  status,
  headers,
  body,
  expected,
  diagnostics,
  uncertain,
}) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status, headers }));
  const client = createGenerationClient({ apiKey: "test", fetch });
  const error = await client.generateResult(deleteRequest).catch((reason: unknown) => reason);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(GenerationError);
  expect(error).not.toBeInstanceOf(GenerationProviderError);
  expect(error).toMatchObject(expected);
  expect(String(error)).toContain(diagnostics);
  expect(String(error)).not.toContain("private ");
  expect(String(error).includes("Outcome not confirmed")).toBe(uncertain);
});
