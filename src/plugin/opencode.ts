import { renderAll, renderDefault } from "../cli/render.js";
import {
  collectSecrets,
  createDefaultConfig,
  createSecretRedactor,
  loadConfig,
} from "../core/config.js";
import { getQuotaSnapshot, type EngineOptions } from "../core/engine.js";
import { inferModelGroup } from "../core/sources/cliproxyapi.js";
import type { ActiveUsage, HealthLevel, QuotaSnapshot } from "../core/types.js";

export type OpenCodeToastVariant = "info" | "success" | "warning" | "error";

export interface OpenCodeToastInput {
  title?: string;
  message: string;
  variant?: OpenCodeToastVariant;
  duration?: number;
}

export interface OpenCodeAlertInput {
  title?: string;
  message: string;
}

export interface OpenCodeSlashSpec {
  name: string;
  aliases?: string[];
  arguments?: boolean;
}

export interface OpenCodeKeymapCommand {
  id: string;
  title?: string;
  group?: string;
  bind?: string;
  palette?: boolean;
  slash?: OpenCodeSlashSpec;
  enabled?: () => boolean;
  suggested?: boolean;
  run: (input?: string, event?: unknown) => Promise<unknown> | unknown;
}

export interface OpenCodeKeymapLayerConfig {
  mode?: string;
  priority?: number;
  commands: OpenCodeKeymapCommand[];
  bindings?: string[];
}

export interface OpenCodeCommandDefinition {
  name: string;
  description?: string;
  execute: (input: {
    sessionID: string;
    prompt?: { text?: string };
    delivery?: "steer" | "queue";
  }) => Promise<void> | void;
}

export interface OpenCodeDisposable {
  dispose?: () => void | Promise<void>;
}

export interface OpenCodePluginContext {
  options?: Record<string, unknown>;
  keymap?: {
    layer: (
      factory: () => OpenCodeKeymapLayerConfig,
    ) => (() => void) | OpenCodeDisposable | void;
  };
  command?: {
    transform: (
      callback: (editor: {
        add: (definition: OpenCodeCommandDefinition) => void;
      }) => void,
    ) => Promise<OpenCodeDisposable | void> | OpenCodeDisposable | void;
  };
  ui?: {
    toast?: {
      show: (input: OpenCodeToastInput) => unknown;
    };
    dialog?: {
      alert?: (input: OpenCodeAlertInput) => Promise<unknown> | unknown;
    };
  };
  // Intentionally never invoked: QuotaVane MUST NOT inject into LLM context.
  session?: Record<string, unknown>;
  client?: Record<string, unknown>;
}

export interface OpenCodeV2Plugin {
  readonly id: string;
  setup(
    ctx: OpenCodePluginContext,
  ): Promise<() => Promise<void> | void> | (() => Promise<void> | void);
}

export interface QuotaCommandOptions {
  all: boolean;
  compact: boolean;
  refresh: boolean;
  reveal: boolean;
  error?: string;
}

export interface QuotaVanePluginOverrides {
  engineOptions?: Omit<EngineOptions, "refresh" | "reveal">;
  columns?: number;
  ascii?: boolean;
}

const USAGE_TEXT = "Usage: /quota [all | compact | refresh | reveal]";

export function parseQuotaCommandArgs(rawInput?: string): QuotaCommandOptions {
  const result: QuotaCommandOptions = {
    all: false,
    compact: false,
    refresh: false,
    reveal: false,
  };

  if (!rawInput || rawInput.trim() === "") {
    return result;
  }

  const tokens = rawInput
    .trim()
    .split(/\s+/)
    .map((t) => t.toLowerCase());

  for (const token of tokens) {
    switch (token) {
      case "all":
      case "--all":
        result.all = true;
        break;
      case "compact":
      case "--compact":
        result.compact = true;
        break;
      case "refresh":
      case "--refresh":
        result.refresh = true;
        break;
      case "reveal":
      case "--reveal":
        result.reveal = true;
        result.all = true;
        break;
      default:
        result.error = `Unknown /quota argument: "${token}". ${USAGE_TEXT}`;
        return result;
    }
  }

  return result;
}

function mapHealthToVariant(health: HealthLevel): OpenCodeToastVariant {
  switch (health) {
    case "ok":
      return "success";
    case "warn":
      return "warning";
    case "dead":
    case "error":
      return "error";
  }
}

function formatTitle(snapshot: QuotaSnapshot, parsed: QuotaCommandOptions): string {
  const mode = parsed.reveal
    ? "Reveal"
    : parsed.all
      ? "Accounts"
      : parsed.refresh
        ? "Refreshed"
        : "Quota";
  const sourceTag = snapshot.fromCache
    ? snapshot.stale
      ? "stale"
      : "cache"
    : "live";
  return `QuotaVane (${mode} · ${sourceTag})`;
}

async function emitEphemeralOutput(
  ctx: OpenCodePluginContext,
  payload: {
    title: string;
    message: string;
    variant: OpenCodeToastVariant;
    preferDialog: boolean;
  },
): Promise<void> {
  // Hard guarantee: render strictly through ephemeral TUI surfaces (dialog/toast)
  // and NEVER invoke session.prompt or session.hook("context", ...).
  // Fail-safe: a throwing toast/dialog must never crash OpenCode.
  try {
    if (payload.preferDialog && typeof ctx.ui?.dialog?.alert === "function") {
      try {
        await ctx.ui.dialog.alert({
          title: payload.title,
          message: payload.message,
        });
        return;
      } catch {
        // Fall through to toast if dialog alert throws
      }
    }

    if (typeof ctx.ui?.toast?.show === "function") {
      await ctx.ui.toast.show({
        title: payload.title,
        message: payload.message,
        variant: payload.variant,
        duration: payload.preferDialog ? 10_000 : 8_000,
      });
      return;
    }

    if (typeof ctx.ui?.dialog?.alert === "function") {
      await ctx.ui.dialog.alert({
        title: payload.title,
        message: payload.message,
      });
    }
  } catch {
    // Swallow TUI rendering errors so OpenCode never crashes
  }
}

function extractSessionModel(ctx: OpenCodePluginContext): {
  model: string;
  provider?: string;
} | null {
  // Strictly read-only property inspection; NEVER call session.prompt or session.hook.
  const readModelField = (
    container: Record<string, unknown> | undefined,
  ): { model: string; provider?: string } | null => {
    if (!container || typeof container !== "object") {
      return null;
    }
    const candidates = [
      container.activeModel,
      container.currentModel,
      container.model,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim() !== "") {
        return { model: candidate.trim() };
      }
      if (
        candidate &&
        typeof candidate === "object" &&
        !Array.isArray(candidate)
      ) {
        const rec = candidate as Record<string, unknown>;
        const id = rec.modelID ?? rec.modelId ?? rec.id ?? rec.name;
        const provider = rec.providerID ?? rec.providerId ?? rec.provider;
        if (typeof id === "string" && id.trim() !== "") {
          return {
            model: id.trim(),
            ...(typeof provider === "string" && provider.trim() !== ""
              ? { provider: provider.trim().toLowerCase() }
              : {}),
          };
        }
      }
    }
    return null;
  };

  return readModelField(ctx.session) ?? readModelField(ctx.options);
}

function enrichSnapshotWithSessionActive(
  snapshot: QuotaSnapshot,
  ctx: OpenCodePluginContext,
): QuotaSnapshot {
  const sessionModel = extractSessionModel(ctx);
  if (!sessionModel) {
    return snapshot;
  }

  const inferred = inferModelGroup(
    sessionModel.model,
    sessionModel.provider ?? snapshot.activeUsage?.provider ?? "unknown",
  );

  if (snapshot.activeUsage) {
    const merged: ActiveUsage = {
      ...snapshot.activeUsage,
      model: snapshot.activeUsage.model ?? sessionModel.model,
      modelGroup: snapshot.activeUsage.modelGroup ?? inferred.name,
    };
    return { ...snapshot, activeUsage: merged };
  }

  return {
    ...snapshot,
    activeUsage: {
      model: sessionModel.model,
      modelGroup: inferred.name,
      ...(sessionModel.provider ? { provider: sessionModel.provider } : {}),
      source: "opencode-session",
    },
  };
}

function extractCleanup(handle: unknown): (() => Promise<void> | void) | null {
  if (typeof handle === "function") {
    return handle as () => Promise<void> | void;
  }
  if (
    handle &&
    typeof handle === "object" &&
    "dispose" in handle &&
    typeof (handle as OpenCodeDisposable).dispose === "function"
  ) {
    return () => (handle as OpenCodeDisposable).dispose?.();
  }
  return null;
}

export function createQuotaVanePlugin(
  overrides?: QuotaVanePluginOverrides,
): OpenCodeV2Plugin {
  return {
    id: "quotavane",

    async setup(ctx: OpenCodePluginContext): Promise<() => Promise<void>> {
      const disposers: Array<() => Promise<void> | void> = [];

      const runQuotaCommand = async (rawInput?: string): Promise<void> => {
        const parsed = parseQuotaCommandArgs(rawInput);
        if (parsed.error) {
          await emitEphemeralOutput(ctx, {
            title: "QuotaVane",
            message: parsed.error,
            variant: "warning",
            preferDialog: false,
          });
          return;
        }

        const now = overrides?.engineOptions?.now ?? Date.now;
        const ascii =
          overrides?.ascii ??
          (typeof ctx.options?.ascii === "boolean" ? ctx.options.ascii : false);
        const columns =
          overrides?.columns ??
          (typeof ctx.options?.columns === "number"
            ? ctx.options.columns
            : parsed.compact
              ? 42
              : parsed.all
                ? 88
                : 76);

        try {
          const rawSnapshot = await getQuotaSnapshot({
            ...overrides?.engineOptions,
            refresh: parsed.refresh,
            reveal: parsed.reveal,
            now,
          });
          const snapshot = enrichSnapshotWithSessionActive(rawSnapshot, ctx);

          const renderOpts = {
            ascii,
            columns,
            compact: parsed.compact,
            nowMs: now(),
            stale: snapshot.stale,
          };

          const message = parsed.all
            ? renderAll(snapshot, renderOpts)
            : renderDefault(snapshot, renderOpts);

          await emitEphemeralOutput(ctx, {
            title: formatTitle(snapshot, parsed),
            message,
            variant: mapHealthToVariant(snapshot.health),
            preferDialog: parsed.all || parsed.reveal,
          });
        } catch (err) {
          const env = overrides?.engineOptions?.env ?? process.env;
          let cfg = overrides?.engineOptions?.config;
          if (!cfg) {
            try {
              cfg = loadConfig({
                configFile: overrides?.engineOptions?.configFile,
                env,
              });
            } catch {
              cfg = createDefaultConfig();
            }
          }
          const redact = createSecretRedactor(collectSecrets(cfg, env));
          const msg = redact(err instanceof Error ? err.message : String(err));
          await emitEphemeralOutput(ctx, {
            title: "QuotaVane Error",
            message: msg,
            variant: "error",
            preferDialog: false,
          });
        }
      };

      // OpenCode v2.4.2 TUI slash command registration via ctx.keymap.layer
      if (typeof ctx?.keymap?.layer === "function") {
        const handle = ctx.keymap.layer(() => ({
          mode: "global",
          priority: 10,
          commands: [
            {
              id: "quotavane.quota",
              title: "QuotaVane AI Quota",
              group: "QuotaVane",
              palette: true,
              slash: { name: "quota", arguments: true },
              enabled: () => true,
              run: async (input?: string) => {
                await runQuotaCommand(input);
              },
            },
          ],
        }));
        const cleanup = extractCleanup(handle);
        if (cleanup) {
          disposers.push(cleanup);
        }
      } else if (typeof ctx?.command?.transform === "function") {
        // Fallback when loaded in OpenCode v2 server plugin context:
        // register slash command without ever injecting into ctx.session.prompt.
        const handle = await ctx.command.transform((editor) => {
          editor.add({
            name: "quota",
            description: "Show QuotaVane AI quota summary (ephemeral, read-only)",
            execute: async ({ prompt }) => {
              await runQuotaCommand(prompt?.text);
            },
          });
        });
        const cleanup = extractCleanup(handle);
        if (cleanup) {
          disposers.push(cleanup);
        }
      }

      return async () => {
        for (const dispose of disposers) {
          try {
            await dispose();
          } catch {
            // Fail-safe cleanup: never break OpenCode plugin unload.
          }
        }
        disposers.length = 0;
      };
    },
  };
}

const QuotaVanePlugin: OpenCodeV2Plugin = createQuotaVanePlugin();

export default QuotaVanePlugin;
export { QuotaVanePlugin };
