/**
 * Pane-attachment environment variables set by terminal/pane multiplexers
 * (Herdr, Herdr Core, tmux) on an interactive parent session.
 *
 * Child workers and shared/resident daemons must not inherit these variables,
 * because a non-interactive child or daemon that sees them can mistakenly
 * attach to or rename the parent's terminal pane.
 */
export const PANE_ATTACHMENT_ENV_VARS = [
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "HERDR_SOCKET_PATH",
  "HERDR_CLIENT_SOCKET_PATH",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "PI_HERDR_HANDOFF",
  "PI_HERDR_HANDOFF_FILE",
  "TMUX_PANE",
] as const;

const PANE_ATTACHMENT_ENV_SET = new Set<string>(PANE_ATTACHMENT_ENV_VARS);

/**
 * Return a shallow copy of `env` with all pane-attachment variables removed,
 * without mutating the source object (which may be `process.env` or a proxy).
 */
export function stripPaneAttachmentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  if (process.platform === "win32") {
    for (const key of Object.keys(copy)) {
      if (PANE_ATTACHMENT_ENV_SET.has(key.toUpperCase())) {
        delete copy[key];
      }
    }
  } else {
    for (const key of PANE_ATTACHMENT_ENV_VARS) {
      delete copy[key];
    }
  }
  return copy;
}
