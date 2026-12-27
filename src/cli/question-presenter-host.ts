import type {
  Component,
  KeybindingsManager as TuiKeybindingsManager,
  OverlayHandle,
  OverlayOptions,
  ProgramStatus,
  TUI,
} from "@earendil-works/pi-tui";
import { Input } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionUIContext,
  KeybindingsManager,
  Theme,
  UIPromptKind,
} from "@earendil-works/pi-coding-agent";
import type { FabricLocalQuestionPresenterHostV1 } from "../protocol.js";

// The thin TUI's implementation of the presenter host: Pi's `ui.custom`,
// `ui.input`, `ui.notify` and prompt lifecycle on the client's own terminal.
// Loaded only when a configured presenter receives its first question.

type NotifyType = "info" | "warning" | "error";
type PromptPhase = "start" | "end";
type BlockedStatus = { kind: NonNullable<ProgramStatus["kind"]>; message: string };

export interface TuiQuestionPresenterHostOptions {
  tui: TUI;
  /**
   * The client's own keybindings manager: the instance its editor and lists
   * read. A presenter may resolve another pi-tui copy whose global manager is a
   * different (default) instance, so the host hands this one to `ui.custom`.
   */
  keybindings: TuiKeybindingsManager;
  theme: Theme;
  notify(message: string, type?: NotifyType): void;
  /** Wrap a body in the client's dialog chrome. */
  frame(title: string, body: Component, subtitle?: string): Component;
  /** Report OSC 7501 program status on the client terminal. */
  setProgramStatus(status: ProgramStatus): void;
  /** Give focus back to the client (its open dialog, else its editor). */
  restoreFocus(): void;
  cwd(): string;
  agentDir: string;
}

export interface TuiQuestionPresenterHost {
  host: FabricLocalQuestionPresenterHostV1;
  /** The client opened (`start`) or closed (`end`) one of its own blocking dialogs. */
  promptLifecycle(phase: PromptPhase, kind: UIPromptKind, title?: string): void;
  /** Focus the newest open presentation; false when none is open. */
  focusPresentation(): boolean;
  /** The client is detaching: close every open presentation. */
  dispose(): void;
}

interface Mount {
  handle: OverlayHandle;
  focus: Component;
  blocked?: BlockedStatus;
  /** Close and settle; `undefined` on forced teardown. */
  close(): void;
}

const DEFAULT_OVERLAY: OverlayOptions = { anchor: "center", width: "80%", minWidth: 48 };

const firstLine = (text: string): string => text.split(/\r?\n/, 1)[0]?.trim() ?? "";

export function createTuiQuestionPresenterHost(options: TuiQuestionPresenterHostOptions): TuiQuestionPresenterHost {
  const { tui, theme } = options;
  const keybindings = options.keybindings as unknown as KeybindingsManager;
  const mounts: Mount[] = [];
  const listeners = new Map<PromptPhase, Set<(event: unknown) => unknown>>([
    ["start", new Set()],
    ["end", new Set()],
  ]);
  let disposed = false;

  const syncStatus = (): void => {
    const blocked = [...mounts].reverse().find((mount) => mount.blocked)?.blocked;
    options.setProgramStatus(blocked ? { state: "blocked", ...blocked } : { state: "clear" });
  };

  const mount = (component: Component, focus: Component, overlay: OverlayOptions, blocked: BlockedStatus | undefined, onClose: () => void): Mount => {
    const handle = tui.showOverlay(component, overlay);
    let open = true;
    const entry: Mount = {
      handle,
      focus,
      ...(blocked ? { blocked } : {}),
      close: () => {
        if (!open) return;
        open = false;
        const index = mounts.indexOf(entry);
        if (index >= 0) mounts.splice(index, 1);
        handle.hide();
        onClose();
        if (entry.blocked) syncStatus();
        if (!focusNewest()) options.restoreFocus();
        tui.requestRender();
      },
    };
    mounts.push(entry);
    tui.setFocus(focus);
    if (blocked) syncStatus();
    tui.requestRender();
    return entry;
  };

  const focusNewest = (): boolean => {
    const newest = mounts.at(-1);
    if (!newest) return false;
    tui.setFocus(newest.focus);
    return true;
  };

  const custom = <T>(
    factory: Parameters<ExtensionUIContext["custom"]>[0],
    customOptions?: Parameters<ExtensionUIContext["custom"]>[1],
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (disposed) {
        resolve(undefined as T);
        return;
      }
      let settled = false;
      let entry: Mount | undefined;
      let component: (Component & { dispose?(): void }) | undefined;
      const settle = (result: T): void => {
        if (settled) return;
        settled = true;
        entry?.close();
        resolve(result);
      };
      const done = (result: unknown): void => settle(result as T);
      Promise.resolve()
        .then(() => factory(tui, theme, keybindings, done))
        .then(
          (created) => {
            component = created as Component & { dispose?(): void };
            if (settled || disposed) {
              component.dispose?.();
              settle(undefined as T);
              return;
            }
            const overlay = typeof customOptions?.overlayOptions === "function"
              ? customOptions.overlayOptions()
              : customOptions?.overlayOptions ?? DEFAULT_OVERLAY;
            const blocked = customOptions?.blocked
              ? { kind: customOptions.blocked.kind, message: firstLine(customOptions.blocked.message) }
              : undefined;
            entry = mount(component, component, overlay, blocked, () => {
              try {
                component?.dispose?.();
              } catch {
                // A failing dispose must not keep the overlay open.
              }
              settle(undefined as T);
            });
            customOptions?.onHandle?.(entry.handle);
          },
          (error: unknown) => {
            settled = true;
            reject(error);
          },
        );
    });

  const input: ExtensionUIContext["input"] = (title, placeholder, dialog) =>
    new Promise<string | undefined>((resolve) => {
      const signal = dialog?.signal;
      if (disposed || signal?.aborted) {
        resolve(undefined);
        return;
      }
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const field = new Input(placeholder ? { placeholder } : {});
      const settle = (value: string | undefined): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        entry.close();
        resolve(value);
      };
      const onAbort = (): void => settle(undefined);
      field.onSubmit = (value) => settle(value);
      field.onEscape = () => settle(undefined);
      const blocked = { kind: dialog?.blockedKind ?? "question", message: firstLine(title) } as BlockedStatus;
      const entry = mount(
        options.frame(title, field, "Enter submit • Esc cancel"),
        field,
        DEFAULT_OVERLAY,
        blocked,
        () => settle(undefined),
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (typeof dialog?.timeout === "number" && dialog.timeout > 0) {
        timer = setTimeout(onAbort, dialog.timeout);
        timer.unref?.();
      }
    });

  // Only `ui_prompt_start` and `ui_prompt_end` ever fire on this host.
  const on = ((event: string, handler: (event: unknown, ctx: unknown) => unknown): (() => void) => {
    const phase = event === "ui_prompt_start" ? "start" : event === "ui_prompt_end" ? "end" : undefined;
    if (!phase || typeof handler !== "function") return () => undefined;
    const listener = (payload: unknown): unknown => handler(payload, undefined);
    listeners.get(phase)!.add(listener);
    return () => {
      listeners.get(phase)!.delete(listener);
    };
  }) as unknown as ExtensionAPI["on"];

  const host: FabricLocalQuestionPresenterHostV1 = {
    version: 1,
    mode: "tui",
    ui: {
      custom,
      input,
      notify: (message, type) => options.notify(message, type ?? "info"),
    },
    on,
    get cwd() {
      return options.cwd();
    },
    agentDir: options.agentDir,
  };

  return {
    host,
    promptLifecycle(phase, kind, title) {
      if (disposed) return;
      const payload = {
        type: phase === "start" ? "ui_prompt_start" : "ui_prompt_end",
        reason: "ui_prompt",
        kind,
        ...(title !== undefined ? { title } : {}),
      };
      for (const listener of [...listeners.get(phase)!]) {
        try {
          void Promise.resolve(listener(payload)).catch(() => undefined);
        } catch {
          // A presenter's listener cannot break the client's dialogs.
        }
      }
    },
    focusPresentation: focusNewest,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of [...mounts].reverse()) entry.close();
      listeners.get("start")!.clear();
      listeners.get("end")!.clear();
    },
  };
}

const RESET_FG = "\x1b[39m";
const RESET_BG = "\x1b[49m";

const hexChannels = (hex: string | undefined): [number, number, number] | undefined => {
  const clean = hex?.trim().replace(/^#/, "") ?? "";
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return undefined;
  return [0, 2, 4].map((at) => Number.parseInt(clean.slice(at, at + 2), 16)) as [number, number, number];
};

const THINKING_TOKENS: Record<string, string> = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
};

/**
 * A Pi `Theme` for presenter components on the thin TUI, which never loads
 * Pi's SDK. Colors come from the person's configured Pi theme file (the same
 * resolved tokens the thin TUI paints with); a token the theme does not set
 * renders in the terminal's default color, as an empty Pi theme color does.
 */
export function createPiThemeAdapter(colors: Readonly<Record<string, string>>, name?: string): Theme {
  const fgAnsi = (token: string): string => {
    const rgb = hexChannels(colors[token]);
    return rgb ? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : "";
  };
  const bgAnsi = (token: string): string => {
    const rgb = hexChannels(colors[token]);
    return rgb ? `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : "";
  };
  const wrap = (open: string, close: string, text: string): string => (open ? `${open}${text}${close}` : text);
  const fg = (token: string, text: string): string => wrap(fgAnsi(token), RESET_FG, text);
  const bg = (token: string, text: string): string => wrap(bgAnsi(token), RESET_BG, text);
  const theme = {
    ...(name ? { name } : {}),
    fg,
    bg,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
    underline: (text: string) => `\x1b[4m${text}\x1b[24m`,
    inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
    strikethrough: (text: string) => `\x1b[9m${text}\x1b[29m`,
    style(text: string, style: Record<string, unknown>): string {
      let out = text;
      if (typeof style.fg === "string") out = fg(style.fg, out);
      if (typeof style.bg === "string") out = bg(style.bg, out);
      if (style.bold === true) out = theme.bold(out);
      if (style.italic === true) out = theme.italic(out);
      if (style.underline === true) out = theme.underline(out);
      if (style.inverse === true) out = theme.inverse(out);
      if (style.strikethrough === true) out = theme.strikethrough(out);
      return out;
    },
    getFgAnsi: fgAnsi,
    getBgAnsi: bgAnsi,
    getColorMode: () => "truecolor",
    getThinkingBorderColor: (level: string) => (text: string) => fg(THINKING_TOKENS[level] ?? "thinkingOff", text),
    getBashModeBorderColor: () => (text: string) => fg("bashMode", text),
  };
  return theme as unknown as Theme;
}
