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

it("returns previews in their original bytes and MIME, explicitly mapped to unique draft IDs", async () => {
  const ids = ["Workspace__DraftB", "Workspace__DraftA"];
  const audio = ["UklGRkI=", "UklGRkE="];
  const data = ids.map((id, index) => ({
    object: "audio.voice",
    id,
    provider: "inworld",
    type: "design",
    status: "draft",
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
    drafts.map((draft: { id: string; preview_output_index: number }) => ({
      type: "audio",
      source: { type: "base64", mediaType: "audio/wav", data: audio[draft.preview_output_index - 1] },
      meta: { role: "preview", voice_id: draft.id },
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

it("preserves a failed mutation's status, code and request IDs without becoming retryable or logging its body", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json(
      { error: { code: "upstream_error", message: "private payload (request id: newapi-17)" } },
      { status: 502, headers: { "x-request-id": "gateway-17", "x-upstream-request-id": "upstream-17" } },
    ),
  );
  const client = createGenerationClient({ apiKey: "test", fetch });
  const error = await client.generateResult(deleteRequest).catch((reason: unknown) => reason);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(GenerationError);
  expect(error).not.toBeInstanceOf(GenerationProviderError);
  expect(error).toMatchObject({
    status: 502,
    code: "upstream_error",
    requestId: "gateway-17",
    oneApiRequestId: "newapi-17",
    upstreamRequestId: "upstream-17",
  });
  expect(String(error)).toContain("HTTP 502; code: upstream_error; request ID(s): gateway-17, newapi-17, upstream-17");
  expect(String(error)).not.toContain("private payload");
});
