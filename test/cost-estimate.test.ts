import { describe, expect, it } from "vitest";
import { parseCostEstimate } from "../src/cost-estimate.js";
import {
  createGenerationClient,
  defaultGenerationSourceResolver,
  GenerationConfigError,
  GenerationProviderError,
  GenerationValidationError,
  getGenerationAdapter,
} from "../src/index.js";

const client = createGenerationClient();
const content = [{ type: "text" as const, text: "a cat running" }];

async function prepare(model: string, parameters: Record<string, unknown>) {
  const resolved = client.validate({ model, content, parameters });
  const adapter = getGenerationAdapter(resolved.declaration.adapter.type);
  if (!adapter.prepare) throw new Error(`No submission builder for ${model}`);
  return adapter.prepare({ ...resolved, context: { resolveSource: defaultGenerationSourceResolver } });
}

describe("estimateCost", () => {
  it("validates and resolves credentials before sending a request", async () => {
    await expect(client.estimateCost({ model: "seedance-2-5", content, parameters: { duration: 1 } })).rejects.toThrow(
      GenerationValidationError,
    );
    await expect(client.estimateCost({ model: "seedance-2-5", content })).rejects.toThrow(GenerationConfigError);
  });

  it("prepares the Seedance submission with defaults and nested billing parameters", async () => {
    const { path, payload } = await prepare("seedance-2-5", { duration: 10, resolution: "720p" });
    expect(path).toBe("/v1/video/generations");
    expect(payload).toMatchObject({
      model: "seedance-2-5",
      duration: 10,
      metadata: { resolution: "720p", ratio: "16:9" },
    });
    expect(payload).not.toHaveProperty("apiKey");
    expect(payload).not.toHaveProperty("poll_interval");
    expect((await prepare("seedance-2-5", {})).payload).toMatchObject({
      duration: 5,
      metadata: { resolution: "1080p" },
    });
  });

  it("uses the Gemini native model path and image config", async () => {
    const request = await prepare("gemini-3.1-flash-image-preview", { image_size: "2K" });
    expect(request.path).toBe("/v1beta/models/gemini-3.1-flash-image-preview:generateContent");
    expect(request.payload).toMatchObject({ generationConfig: { imageConfig: { imageSize: "2K" } } });
  });

  it("selects the Meshy operation path and mode", async () => {
    const request = await prepare("meshy", { operation: "text-to-3d" });
    expect(request.path).toBe("/meshy/openapi/v2/text-to-3d");
    expect(request.payload).toMatchObject({ mode: "preview", prompt: "a cat running" });
  });

  it("accepts a zero price and strips gateway metadata", () => {
    expect(parseCostEstimate('{"estimated":true,"amount":0,"currency":"USD","new_api":{}}', 200)).toEqual({
      estimated: true,
      amount: 0,
      currency: "USD",
    });
  });

  it.each([
    "",
    "{}",
    '{"usage":{"cost":4}}',
    '{"estimated":true,"amount":-1,"currency":"USD"}',
  ])("rejects an invalid response: %s", (text) =>
    expect(() => parseCostEstimate(text, 200)).toThrow(GenerationProviderError));
});
