import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "tsdown";
import { parse as parseYaml } from "yaml";

const RUNTIME_BASE64_COMPAT_MODELS = new Set([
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

function loadBuildTimeModels() {
  const modelsDir = join(process.cwd(), "models");
  return readdirSync(modelsDir)
    .filter((entry) => /\.(?:ya?ml|json)$/i.test(entry))
    .sort()
    .map((entry) => {
      const filePath = join(modelsDir, entry);
      const raw = readFileSync(filePath, "utf8");
      const parsed = entry.toLowerCase().endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
      if (RUNTIME_BASE64_COMPAT_MODELS.has(parsed.model) && Array.isArray(parsed.content?.input)) {
        parsed.content.input = parsed.content.input.map((spec: Record<string, unknown>) =>
          Array.isArray(spec.sources) && !spec.sources.includes("base64")
            ? { ...spec, sources: [...spec.sources, "base64"] }
            : spec,
        );
      }
      return parsed as { model: string };
    })
    .sort((a, b) => a.model.localeCompare(b.model));
}

export default defineConfig({
  entry: ["src/index.ts", "src/builtins.ts", "src/validation-entry.ts", "src/plugin.ts", "src/cli/index.ts"],
  format: ["esm"],
  define: {
    __BUILTIN_GENERATION_MODELS__: JSON.stringify(loadBuildTimeModels()),
  },
  // Keep .js/.d.ts so package.json exports stay stable for "type": "module" packages.
  // tsdown defaults fixedExtension=true on platform=node, which emits .mjs/.d.mts and breaks exports.
  fixedExtension: false,
  dts: true,
  sourcemap: true,
  clean: true,
  shims: true,
});
