import { GenerationValidationError } from "../errors.js";

export function validateVoiceTag(tag: unknown): void {
  if (
    typeof tag !== "string" ||
    !tag ||
    tag.trim() !== tag ||
    Buffer.byteLength(tag) > 64 ||
    /["\\\p{Cc}]/u.test(tag)
  ) {
    throw new GenerationValidationError(
      "Voice tags must be 1–64 bytes with no surrounding whitespace, quotes, backslashes or control characters",
    );
  }
}
