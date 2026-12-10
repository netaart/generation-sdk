import { GenerationConfigError } from "./errors.js";
import {
  createAdapterFromPreset,
  executeHttpPollConfig,
  executeHttpRequestConfig,
  httpPollAdapter,
  httpRequestAdapter,
} from "./protocol/http-drivers.js";
import type {
  GenerationAdapter,
  GenerationAdapterContext,
  GenerationAdapterInput,
  GenerationAdapterPreset,
  GenerationCustomValidator,
  GenerationPlugin,
  GenerationSourceResolver,
} from "./types.js";

export type {
  GenerationAdapter,
  GenerationAdapterContext,
  GenerationAdapterInput,
  GenerationAdapterPreset,
  GenerationCustomValidator,
  GenerationPlugin,
  GenerationSourceResolver,
};
export {
  createAdapterFromPreset,
  executeHttpPollConfig,
  executeHttpRequestConfig,
  httpPollAdapter,
  httpRequestAdapter,
};

export type ResolvedGenerationPluginRegistry = {
  adapters: Record<string, GenerationAdapter>;
  validators: Record<string, GenerationCustomValidator>;
  sourceResolver?: GenerationSourceResolver;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isGenerationPlugin(value: unknown): value is GenerationPlugin {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) return false;
  if (
    value.adapters !== undefined &&
    (!isRecord(value.adapters) || Object.values(value.adapters).some((a) => typeof a !== "function"))
  ) {
    return false;
  }
  if (
    value.presets !== undefined &&
    (!isRecord(value.presets) || Object.values(value.presets).some((p) => typeof p !== "function"))
  ) {
    return false;
  }
  if (
    value.validators !== undefined &&
    (!isRecord(value.validators) || Object.values(value.validators).some((v) => typeof v !== "function"))
  ) {
    return false;
  }
  if (value.sourceResolver !== undefined && typeof value.sourceResolver !== "function") {
    return false;
  }
  return true;
}

export function defineGenerationPlugin(plugin: GenerationPlugin): GenerationPlugin {
  if (!isGenerationPlugin(plugin)) {
    throw new GenerationConfigError("Invalid generation plugin definition");
  }
  return plugin;
}

export function resolveGenerationPlugins(plugins: readonly GenerationPlugin[] = []): ResolvedGenerationPluginRegistry {
  const adapters: Record<string, GenerationAdapter> = {};
  const validators: Record<string, GenerationCustomValidator> = {};
  let sourceResolver: GenerationSourceResolver | undefined;

  for (const plugin of plugins) {
    if (!isGenerationPlugin(plugin)) {
      throw new GenerationConfigError(`Invalid generation plugin: ${String((plugin as { name?: unknown })?.name)}`);
    }
    for (const [presetName, preset] of Object.entries(plugin.presets ?? {})) {
      adapters[presetName] = createAdapterFromPreset(preset);
    }
    for (const [adapterName, adapter] of Object.entries(plugin.adapters ?? {})) {
      adapters[adapterName] = adapter;
    }
    for (const [validatorName, validator] of Object.entries(plugin.validators ?? {})) {
      validators[validatorName] = validator;
    }
    if (plugin.sourceResolver) sourceResolver = plugin.sourceResolver;
  }

  return {
    adapters,
    validators,
    ...(sourceResolver ? { sourceResolver } : {}),
  };
}

export async function loadGenerationPlugin(specifier: string): Promise<GenerationPlugin> {
  const mod = (await import(specifier)) as Record<string, unknown>;
  const candidate = mod.default ?? mod.plugin ?? mod;
  if (!isGenerationPlugin(candidate)) {
    throw new GenerationConfigError(`Module ${specifier} does not export a valid GenerationPlugin`);
  }
  return candidate;
}

export async function loadGenerationPlugins(specifiers: readonly string[]): Promise<GenerationPlugin[]> {
  return Promise.all(specifiers.map((specifier) => loadGenerationPlugin(specifier)));
}
