import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GenerationContentBlock } from "../types.js";
import { resolveThreeDOutputExtension } from "./three-d-output.js";

export async function writeOutputFiles(directory: string, output: GenerationContentBlock[]): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Promise.all(
    output.map(async (block, index) => {
      if (
        (block.type !== "image" && block.type !== "video" && block.type !== "audio" && block.type !== "3d") ||
        block.source.type !== "base64"
      ) {
        return;
      }
      const extension =
        block.type === "3d"
          ? resolveThreeDOutputExtension(block.source.mediaType, block.meta?.format)
          : block.source.mediaType.split("/")[1]?.split("+")[0] || block.type;
      await writeFile(
        join(directory, `${String(index + 1).padStart(2, "0")}.${extension}`),
        Buffer.from(block.source.data, "base64"),
      );
    }),
  );
}
