import type { GenerationContentBlock, GenerationModelDeclaration } from "../types.js";
import { resolveGenerationOperation } from "../validation.js";

export function createCliMediaBlock(
  type: "image" | "video" | "audio",
  value: string,
): Extract<GenerationContentBlock, { type: "image" | "video" | "audio" }> {
  const match = /^([a-zA-Z0-9_-]+)=(.+)$/.exec(value);
  const url = match?.[2] ?? value;
  return {
    type,
    source: { type: "url", url },
    ...(match?.[1] ? { meta: { role: match[1] } } : {}),
  };
}

export function addUniqueRequiredMediaRoles(
  declaration: GenerationModelDeclaration | null,
  parameters: Record<string, unknown>,
  content: GenerationContentBlock[],
): GenerationContentBlock[] {
  if (!declaration) return content;
  const activeDeclaration = resolveGenerationOperation(declaration, parameters);
  return content.map((block) => {
    if (block.type === "text" || (typeof block.meta?.role === "string" && block.meta.role.length > 0)) return block;
    const spec = activeDeclaration.content.input.find((item) => item.type === block.type);
    if (!spec?.roleRequired || spec.roles?.length !== 1) return block;
    return { ...block, meta: { ...(block.meta ?? {}), role: spec.roles[0] } };
  });
}
