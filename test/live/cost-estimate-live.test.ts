import { expect, it } from "vitest";
import { createGenerationClient } from "../../src/index.js";

it("estimates Seedance through the configured gateway without submitting a task", async () => {
  const apiKey = process.env.NETA_ROUTER_API_KEY;
  if (!apiKey) throw new Error("NETA_ROUTER_API_KEY is required");
  const endpoints: string[] = [];
  const client = createGenerationClient({
    apiKey,
    ...(process.env.NETA_ROUTER_BASE_URL ? { baseUrl: process.env.NETA_ROUTER_BASE_URL } : {}),
    debug: {
      enabled: true,
      logger(event) {
        if (event.type !== "request") return;
        const url = new URL(event.url);
        expect(event.method).toBe("POST");
        expect(url.pathname).toBe("/v1/cost/estimate");
        endpoints.push(url.searchParams.get("endpoint") ?? "");
      },
    },
  });
  const quote = await client.estimateCost({
    model: "seedance-2-5",
    content: [{ type: "text", text: "a cat running" }],
    parameters: { resolution: "720p", duration: 10 },
  });
  expect(endpoints).toEqual(["/v1/video/generations"]);
  expect(quote).toMatchObject({ estimated: true, currency: "USD" });
  expect(quote.amount).toBeGreaterThanOrEqual(0);
});
