import { GenerationConfigError } from "./errors.js";
import { parseGenerationModelDeclaration } from "./schema-validation.js";
import type { GenerationModelDeclaration } from "./types.js";
import { cloneJson } from "./utils.js";

declare const __BUILTIN_GENERATION_MODELS__: GenerationModelDeclaration[] | undefined;

const RUNTIME_BASE64_COMPAT_MODELS: ReadonlySet<string> = new Set([
  "birefnet-general",
  "gemini-3.1-flash-image-preview",
  "gemini-3.1-flash-lite-image",
  "gpt-image-2",
  "inworld-voice-clone",
  "kling-image-to-video",
  "kling-multi-image-to-video",
  "kling-omni-video",
  "nano-banana-3",
  "noobxl-i2i-ipa-onediff",
  "suno_image_to_song_chirp_v5",
  "suno_upload_audio",
  "suno_video_to_song_chirp_v5",
]);

export function applyRuntimeBuiltinModelCompat(declaration: GenerationModelDeclaration): GenerationModelDeclaration {
  if (!RUNTIME_BASE64_COMPAT_MODELS.has(declaration.model)) return declaration;
  return {
    ...declaration,
    content: {
      ...declaration.content,
      input: declaration.content.input.map((spec) =>
        spec.sources && !spec.sources.includes("base64") ? { ...spec, sources: [...spec.sources, "base64"] } : spec,
      ),
    },
  };
}

function loadBuiltinModelsFromDisk(): GenerationModelDeclaration[] {
  const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
    ?.getBuiltinModule;
  if (!getBuiltin) {
    throw new GenerationConfigError("Built-in model catalog was not embedded at build time");
  }
  const fs = getBuiltin("node:fs") as typeof import("node:fs");
  const path = getBuiltin("node:path") as typeof import("node:path");
  const url = getBuiltin("node:url") as typeof import("node:url");
  const currentDir = path.dirname(url.fileURLToPath(import.meta.url));
  const modelsDir = fs.existsSync(path.join(currentDir, "models"))
    ? path.join(currentDir, "models")
    : path.resolve(currentDir, "..", "models");
  const entries = fs
    .readdirSync(modelsDir)
    .filter((entry) => /\.(?:ya?ml|json)$/i.test(entry))
    .sort();
  return entries
    .map((entry) => {
      const filePath = path.join(modelsDir, entry);
      const raw = fs.readFileSync(filePath, "utf8");
      return applyRuntimeBuiltinModelCompat(parseGenerationModelDeclaration(raw, filePath));
    })
    .sort((a, b) => a.model.localeCompare(b.model));
}

const builtinModels: GenerationModelDeclaration[] =
  typeof __BUILTIN_GENERATION_MODELS__ !== "undefined" ? __BUILTIN_GENERATION_MODELS__ : loadBuiltinModelsFromDisk();

export const builtinGenerationModels: GenerationModelDeclaration[] = cloneJson(builtinModels);

export function getBuiltinGenerationModel(model: string): GenerationModelDeclaration | null {
  return cloneJson(builtinModels.find((declaration) => declaration.model === model) ?? null);
}

export function listBuiltinGenerationModels(): GenerationModelDeclaration[] {
  return cloneJson(builtinModels);
}
