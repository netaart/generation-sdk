import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import {
  isGenerationModelDeclaration,
  isPublicGenerationModelDeclaration,
  mergeGenerationModelDeclarations,
  parseGenerationModelDeclaration,
  stringifyGenerationModelDeclaration,
} from "./schema-validation.js";
import type { GenerationModelDeclaration } from "./types.js";
import { slugifyFileName } from "./utils.js";

const DECLARATION_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);

export {
  isGenerationModelDeclaration,
  isPublicGenerationModelDeclaration,
  mergeGenerationModelDeclarations,
  parseGenerationModelDeclaration,
  stringifyGenerationModelDeclaration,
};

export async function readGenerationModelDeclaration(filePath: string): Promise<GenerationModelDeclaration> {
  return parseGenerationModelDeclaration(await readFile(filePath, "utf-8"), filePath);
}

export async function readGenerationModelDeclarationsFromFiles(
  filePaths: string[],
): Promise<GenerationModelDeclaration[]> {
  const declarations = await Promise.all(filePaths.map((filePath) => readGenerationModelDeclaration(filePath)));
  return mergeGenerationModelDeclarations(declarations);
}

export async function readGenerationModelDeclarationsFromDirectory(
  directory: string,
): Promise<GenerationModelDeclaration[]> {
  const entries = await readdir(directory);
  const files = entries
    .filter((entry) => DECLARATION_EXTENSIONS.has(extname(entry)))
    .sort()
    .map((entry) => join(directory, entry));
  return readGenerationModelDeclarationsFromFiles(files);
}

export async function writeGenerationModelDeclaration(
  declaration: GenerationModelDeclaration,
  filePath: string,
  options: { format?: "yaml" | "json" } = {},
): Promise<void> {
  await writeFile(filePath, stringifyGenerationModelDeclaration(declaration, options));
}

export async function writeGenerationModelDeclarations(
  declarations: GenerationModelDeclaration[],
  directory: string,
  options: { format?: "yaml" | "json" } = {},
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const ext = options.format === "json" ? "json" : "yaml";
  await Promise.all(
    declarations.map((declaration) =>
      writeGenerationModelDeclaration(
        declaration,
        join(directory, `${slugifyFileName(declaration.model)}.${ext}`),
        options,
      ),
    ),
  );
}
