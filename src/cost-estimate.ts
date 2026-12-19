import { GenerationProviderError } from "./errors.js";
import { fetchTextWithTimeout, joinUrl } from "./http.js";
import type { GenerationCostEstimate, GenerationSubmission } from "./types.js";

function isEstimate(value: unknown): value is GenerationCostEstimate {
  return (
    !!value &&
    typeof value === "object" &&
    "currency" in value &&
    value.currency === "USD" &&
    "estimated" in value &&
    value.estimated === true &&
    "amount" in value &&
    typeof value.amount === "number" &&
    Number.isFinite(value.amount) &&
    value.amount >= 0
  );
}

export function parseCostEstimate(text: string, status: number): GenerationCostEstimate {
  const invalid = new GenerationProviderError("Invalid cost estimate response", { status, body: text });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (!isEstimate(value)) throw invalid;
  return { currency: value.currency, amount: value.amount, estimated: value.estimated };
}

export async function requestCostEstimate(
  fetch: typeof globalThis.fetch,
  baseUrl: string,
  apiKey: string,
  { path, payload }: GenerationSubmission,
): Promise<GenerationCostEstimate> {
  const url = joinUrl(baseUrl, `/v1/cost/estimate?endpoint=${encodeURIComponent(path)}`);
  const headers = new Headers({ Authorization: `Bearer ${apiKey}` });
  if (!(payload instanceof FormData)) headers.set("Content-Type", "application/json");
  const body = payload instanceof FormData ? payload : JSON.stringify(payload);
  const { response, text } = await fetchTextWithTimeout(
    fetch,
    url,
    { method: "POST", headers, body, redirect: "error" },
    30_000,
  );
  if (!response.ok) {
    throw new GenerationProviderError("Cost estimation failed", { status: response.status, body: text });
  }
  return parseCostEstimate(text, response.status);
}
