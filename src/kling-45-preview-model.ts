import type { GenerationModelDeclaration, GenerationOperationSpec, GenerationParameterSpec } from "./types.js";
import { MODEL_SCHEMA } from "./types.js";

export const KLING_PREVIEW_MODEL = "kling-4.5-preview";
export const KLING_PREVIEW_ADAPTER = "kling.45Preview";

const generationParameters = {
  duration: {
    type: "integer",
    min: 3,
    max: 45,
    description: "Explicit duration in seconds, required for fal routing.",
  },
  resolution: {
    type: "string",
    optional: true,
    default: "1080p",
    enum: ["480p", "1080p"],
    description: "480p creates a convertible draft; 1080p renders the final video directly.",
  },
  prompt_mode: {
    type: "string",
    optional: true,
    enum: ["director", "precision"],
    description: "Defaults to director at the gateway. Precision requires an eligible official Kling channel.",
  },
} satisfies Record<string, GenerationParameterSpec>;

const operations = {
  "text-to-video": {
    title: "Text to video",
    content: { input: [{ type: "text", required: true, max: 1, description: "Video prompt." }] },
    parameters: {
      ...generationParameters,
      aspect_ratio: {
        type: "string",
        optional: true,
        enum: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
        description: "Output aspect ratio. Omit to use the gateway default, adaptive.",
      },
    },
  },
  "image-to-video": {
    title: "Image to video",
    content: {
      input: [
        { type: "text", max: 1, description: "Optional video prompt. Reference named frames with @id." },
        {
          type: "image",
          required: true,
          max: 2,
          sources: ["url", "base64"],
          roles: ["first_frame", "last_frame"],
          roleRequired: true,
          description: "One first frame and an optional last frame; use meta.role and optional meta.id. PNG/JPEG only.",
        },
      ],
    },
    parameters: generationParameters,
  },
  "draft-to-video": {
    title: "Convert a draft to 1080p",
    parameters: {
      draft_id: {
        type: "string",
        description: "Public draft ID from the successful 480p video's meta.draft_id, for the same gateway user.",
      },
      resolution: { type: "string", optional: true, default: "1080p", enum: ["1080p"] },
    },
  },
} satisfies Record<string, GenerationOperationSpec>;

export const klingPreviewModel = {
  schema: MODEL_SCHEMA,
  model: KLING_PREVIEW_MODEL,
  title: "Kling 4.5 Preview",
  category: "video",
  description: "Generate video from text or frames, or explicitly convert a 480p draft to 1080p.",
  adapter: { type: KLING_PREVIEW_ADAPTER },
  content: { input: [] },
  parameters: {
    operation: { type: "string", enum: Object.keys(operations), description: "Select the gateway operation." },
    watermark: {
      type: "boolean",
      optional: true,
      description: "Request a watermarked result. Enabling it requires an official Kling channel.",
    },
    poll_interval: {
      type: "integer",
      optional: true,
      default: 5,
      min: 1,
      max: 30,
      description: "Seconds between task queries.",
    },
    max_wait: {
      type: "integer",
      optional: true,
      default: 1800,
      min: 1,
      max: 3600,
      description: "Maximum seconds to wait after submission.",
    },
  },
  operations,
  examples: [
    {
      title: "Three-second vertical draft",
      request: {
        model: KLING_PREVIEW_MODEL,
        content: [{ type: "text", text: "Rain falls on a window" }],
        parameters: { operation: "text-to-video", duration: 3, resolution: "480p", aspect_ratio: "9:16" },
      },
    },
    {
      title: "Animate between two frames",
      request: {
        model: KLING_PREVIEW_MODEL,
        content: [
          { type: "text", text: "Fade from @start to @end" },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/start.png" },
            meta: { role: "first_frame", id: "start" },
          },
          {
            type: "image",
            source: { type: "url", url: "https://example.com/end.jpg" },
            meta: { role: "last_frame", id: "end" },
          },
        ],
        parameters: { operation: "image-to-video", duration: 3 },
      },
    },
    {
      title: "Convert a previously generated draft",
      request: {
        model: KLING_PREVIEW_MODEL,
        content: [],
        parameters: { operation: "draft-to-video", draft_id: "task_exampleDraftId" },
      },
    },
  ],
} satisfies GenerationModelDeclaration;
