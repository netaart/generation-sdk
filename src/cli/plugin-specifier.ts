import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function resolvePluginSpecifier(specifier: string): string {
  return specifier.startsWith(".") || specifier.startsWith("/") ? pathToFileURL(resolve(specifier)).href : specifier;
}
