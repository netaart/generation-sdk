import { GenerationUnsupportedAdapterError } from "../errors.js";
import { httpPollAdapter, httpRequestAdapter } from "../protocol/http-drivers.js";
import type { GenerationAdapter } from "../types.js";
import { arkVideoGenerationsAdapter } from "./ark-video-generations.js";
import { audioGenerationsAdapter } from "./audio-generations.js";
import { audioSpeechAdapter } from "./audio-speech.js";
import { audioTranscriptionAdapter } from "./audio-transcription.js";
import { audioVoiceCloneAdapter } from "./audio-voice-clone.js";
import { audioVoiceManagementAdapter } from "./audio-voice-management.js";
import { geminiGenerateContentAdapter } from "./gemini-generate-content.js";
import { happywanVideoGenerationsAdapter } from "./happywan-video-generations.js";
import { klingVideoGenerationsAdapter } from "./kling-video-generations.js";
import { meshyTasksAdapter } from "./meshy-tasks.js";
import { minimaxH3VideoGenerationsAdapter } from "./minimax-h3-video-generations.js";
import { openAiImageEditsAdapter } from "./openai-image-edits.js";
import { openAiImagesAdapter } from "./openai-images.js";
import { sunoTasksAdapter } from "./suno-tasks.js";
import { videoUpscaleNativeAdapter } from "./video-upscale-native.js";

export const builtinGenerationAdapters: Record<string, GenerationAdapter> = {
  "http.request": httpRequestAdapter,
  "http.poll": httpPollAdapter,
  "ark.videoGenerations": arkVideoGenerationsAdapter,
  "newapi.audioGenerations": audioGenerationsAdapter,
  "newapi.audioTranscription": audioTranscriptionAdapter,
  "newapi.audioVoiceClone": audioVoiceCloneAdapter,
  "newapi.audioVoiceManagement": audioVoiceManagementAdapter,
  "newapi.happywanVideo": happywanVideoGenerationsAdapter,
  "openai.audioSpeech": audioSpeechAdapter,
  "gemini.generateContent": geminiGenerateContentAdapter,
  "kling.videoGenerations": klingVideoGenerationsAdapter,
  "meshy.tasks": meshyTasksAdapter,
  "minimax.h3VideoGenerations": minimaxH3VideoGenerationsAdapter,
  "openai.imageEdits": openAiImageEditsAdapter,
  "openai.images": openAiImagesAdapter,
  "suno.tasks": sunoTasksAdapter,
  "video.upscaleNative": videoUpscaleNativeAdapter,
};

export function tryGetGenerationAdapter(
  type: string,
  adapters: Record<string, GenerationAdapter> = {},
): GenerationAdapter | undefined {
  return adapters[type] ?? builtinGenerationAdapters[type];
}

export function getGenerationAdapter(
  type: string,
  adapters: Record<string, GenerationAdapter> = {},
): GenerationAdapter {
  const adapter = tryGetGenerationAdapter(type, adapters);
  if (!adapter) throw new GenerationUnsupportedAdapterError(type);
  return adapter;
}

export * from "./ark-video-generations.js";
export * from "./audio-generations.js";
export * from "./audio-speech.js";
export * from "./audio-transcription.js";
export * from "./audio-voice-clone.js";
export * from "./audio-voice-management.js";
export * from "./gemini-generate-content.js";
export * from "./happywan-video-generations.js";
export * from "./kling-video-generations.js";
export * from "./meshy-tasks.js";
export * from "./minimax-h3-video-generations.js";
export * from "./openai-image-edits.js";
export * from "./openai-images.js";
export * from "./suno-tasks.js";
export * from "./video-upscale-native.js";
export { httpPollAdapter, httpRequestAdapter };
