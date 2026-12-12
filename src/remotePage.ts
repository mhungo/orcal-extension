export interface RemotePageOptions {
  title?: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Renders the self-contained, bright & interactive mobile Web UI for Orcal Remote Connect.
 *
 * Zero runtime `vscode` imports and zero external network assets so it works on
 * isolated LANs, Cloudflare tunnels, subpath proxies, and standalone Node unit tests.
 */
export function renderRemotePage(options: RemotePageOptions = {}): string {
  const title = escapeHtml(options.title ?? 'Orcal Remote');

  return `<!DOCTYPE html>
<html lang="en" data-theme="light" data-term-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="icon" href="data:,">
<title>${title}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }

  :root {
    color-scheme: light;
    --bg: #f6f8fb;
    --surface: #ffffff;
    --surface-header: rgba(255, 255, 255, 0.92);
    --surface-soft: #f8fafc;
    --surface-hover: #f1f5f9;
    --fg: #0f172a;
    --fg-secondary: #334155;
    --muted: #64748b;
    --border: #e5eaf1;
    --border-strong: #cbd5e1;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --accent-soft: #eff6ff;
    --accent-border: #bfdbfe;
    --ok: #059669;
    --ok-soft: #ecfdf5;
    --ok-border: #a7f3d0;
    --warn: #d97706;
    --warn-soft: #fffbeb;
    --err: #dc2626;
    --err-soft: #fef2f2;
    --err-border: #fecaca;
    --agent-claude: #c2410c;
    --agent-claude-soft: #fff7ed;
    --agent-codex: #047857;
    --agent-codex-soft: #ecfdf5;
    --agent-agy: #6d28d9;
    --agent-agy-soft: #f5f3ff;
    --pin: #d97706;
    --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
    --shadow-md: 0 2px 8px rgba(15, 23, 42, 0.05), 0 1px 2px rgba(15, 23, 42, 0.04);

    /* Bright, clean terminal paper surface (default) */
    --term-bg: #fafbfd;
    --term-border: #e2e8f0;
    --term-fg: #1e293b;
    --term-muted: #64748b;
    --term-prompt: #2563eb;
    --term-ok: #047857;
    --term-warn: #b45309;
    --term-err: #dc2626;
    --term-dim: #94a3b8;
    --term-selection: rgba(37, 99, 235, 0.16);
  }

  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #0b1120;
    --surface: #111827;
    --surface-header: rgba(17, 24, 39, 0.92);
    --surface-soft: #172033;
    --surface-hover: #1e293b;
    --fg: #f8fafc;
    --fg-secondary: #cbd5e1;
    --muted: #94a3b8;
    --border: #1f2b3f;
    --border-strong: #334155;
    --accent: #38bdf8;
    --accent-hover: #0ea5e9;
    --accent-soft: rgba(56, 189, 248, 0.14);
    --accent-border: rgba(56, 189, 248, 0.3);
    --ok: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.14);
    --ok-border: rgba(52, 211, 153, 0.3);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.14);
    --err: #f87171;
    --err-soft: rgba(248, 113, 113, 0.15);
    --err-border: rgba(248, 113, 113, 0.3);
    --agent-claude: #fb923c;
    --agent-claude-soft: rgba(251, 146, 60, 0.15);
    --agent-codex: #34d399;
    --agent-codex-soft: rgba(52, 211, 153, 0.15);
    --agent-agy: #c084fc;
    --agent-agy-soft: rgba(192, 132, 252, 0.15);
    --pin: #fbbf24;
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
    --shadow-md: 0 4px 14px rgba(0, 0, 0, 0.35);
  }

  html[data-term-theme="dark"] {
    --term-bg: #0f172a;
    --term-border: #1e293b;
    --term-fg: #e2e8f0;
    --term-muted: #94a3b8;
    --term-prompt: #60a5fa;
    --term-ok: #4ade80;
    --term-warn: #fbbf24;
    --term-err: #f87171;
    --term-dim: #64748b;
    --term-selection: rgba(96, 165, 250, 0.25);
  }

  html, body {
    margin: 0;
    padding: 0;
    max-width: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.45;
    -webkit-text-size-adjust: 100%;
    -webkit-tap-highlight-color: transparent;
  }

  body.modal-open {
    overflow: hidden;
  }

  button, input {
    font: inherit;
    color: inherit;
  }

  button {
    cursor: pointer;
    touch-action: manipulation;
  }

  :focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* Header */
  .header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--surface-header);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border-bottom: 1px solid var(--border);
    padding: calc(10px + env(safe-area-inset-top, 0px)) 12px 10px;
  }

  .header-inner {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .brand-mark {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%);
    color: #ffffff;
    font-size: 12px;
    font-weight: 800;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    box-shadow: 0 2px 6px rgba(37, 99, 235, 0.25);
  }

  .brand-title {
    margin: 0;
    font-size: 15.5px;
    font-weight: 700;
    letter-spacing: -0.02em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
    min-width: 0;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.01em;
    border: 1px solid transparent;
    white-space: nowrap;
    max-width: 100%;
  }

  .badge-interactive {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
  }

  .badge-readonly {
    background: var(--surface-soft);
    color: var(--muted);
    border-color: var(--border);
  }

  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-secondary);
    font-size: 13px;
    flex: 0 0 auto;
    transition: background-color 120ms ease, border-color 120ms ease;
  }

  .icon-btn:hover {
    background: var(--surface-hover);
    border-color: var(--border-strong);
  }

  .conn-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex: 0 0 auto;
  }

  .conn-live {
    background: var(--ok-soft);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  .conn-live .conn-dot {
    animation: orcal-pulse 2s ease-in-out infinite;
  }

  @keyframes orcal-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }

  .conn-reconnecting {
    background: var(--warn-soft);
    color: var(--warn);
  }

  .conn-expired, .conn-offline {
    background: var(--err-soft);
    color: var(--err);
    border-color: var(--err-border);
  }

  .filter-bar {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .filter-input {
    flex: 1 1 0%;
    min-width: 0;
    padding: 7px 11px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface-soft);
    color: var(--fg);
    font-size: 13px;
    transition: border-color 120ms ease, background-color 120ms ease;
  }

  .filter-input:focus {
    background: var(--surface);
    border-color: var(--accent);
  }

  .filter-input::placeholder {
    color: var(--muted);
  }

  .filter-toggle {
    display: inline-flex;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-soft);
    flex: 0 0 auto;
  }

  .filter-btn {
    border: 0;
    background: transparent;
    padding: 5px 10px;
    border-radius: 7px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    white-space: nowrap;
  }

  .filter-btn.active {
    background: var(--surface);
    color: var(--accent);
    box-shadow: var(--shadow-sm);
  }

  /* Main layout */
  .main {
    padding: 12px 12px calc(24px + env(safe-area-inset-bottom, 0px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-width: 920px;
    margin: 0 auto;
    min-width: 0;
  }

  #projects-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  .banner {
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }

  .banner-error {
    background: var(--err-soft);
    color: var(--err);
    border-color: var(--err-border);
    font-weight: 600;
  }

  .banner-warn {
    background: var(--warn-soft);
    color: var(--warn);
    border-color: transparent;
  }

  .banner-info {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
  }

  /* Project cards */
  .project-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 12px 13px;
    box-shadow: var(--shadow-md);
    min-width: 0;
  }

  .project-card.is-active {
    border-color: var(--accent-border);
    box-shadow: 0 0 0 1px var(--accent-soft), var(--shadow-md);
  }

  .project-head {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .project-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .project-title-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 auto;
    flex-wrap: wrap;
  }

  .project-right {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
  }

  .color-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex: 0 0 auto;
    box-shadow: inset 0 0 0 1px rgba(15, 23, 42, 0.12);
  }

  .project-name {
    font-size: 14.5px;
    font-weight: 700;
    letter-spacing: -0.01em;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .pin-star {
    color: var(--pin);
    font-size: 12px;
    line-height: 1;
    flex: 0 0 auto;
  }

  .badge-active {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
  }

  .badge-branch {
    background: var(--surface-soft);
    color: var(--muted);
    border-color: var(--border);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 10.5px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .project-meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .project-path {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    flex: 1 1 auto;
  }

  .project-summary {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    white-space: nowrap;
    flex: 0 0 auto;
  }

  .proj-action-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    margin-top: 6px;
  }

  .chip-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 9px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-soft);
    color: var(--fg-secondary);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  }

  .chip-btn:hover {
    background: var(--surface-hover);
    border-color: var(--border-strong);
    color: var(--fg);
  }

  .chip-btn.primary {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  .chip-btn.primary:hover {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }

  /* Terminal cards */
  .terminals-list {
    display: flex;
    flex-direction: column;
    gap: 9px;
    margin-top: 10px;
    min-width: 0;
  }

  .terminal-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 9px 10px;
    min-width: 0;
    cursor: pointer;
    transition: border-color 140ms ease, box-shadow 140ms ease, transform 80ms ease;
  }

  .terminal-card:hover {
    border-color: var(--accent-border);
    box-shadow: 0 2px 10px rgba(37, 99, 235, 0.08);
  }

  .terminal-card:active {
    transform: scale(0.995);
  }

  .terminal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }

  .terminal-title-group {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    min-width: 0;
    flex: 1 1 auto;
  }

  .terminal-name {
    font-weight: 650;
    font-size: 13px;
    color: var(--fg);
    overflow-wrap: anywhere;
    min-width: 0;
  }

  .status-running {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
  }

  .status-open {
    background: var(--ok-soft);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  .status-unavailable {
    background: var(--surface-soft);
    color: var(--muted);
    border-color: var(--border);
  }

  .badge-agent {
    text-transform: lowercase;
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    background: var(--accent-soft);
    color: var(--accent);
  }

  .badge-agent-claude {
    background: var(--agent-claude-soft);
    color: var(--agent-claude);
  }

  .badge-agent-codex {
    background: var(--agent-codex-soft);
    color: var(--agent-codex);
  }

  .badge-agent-agy {
    background: var(--agent-agy-soft);
    color: var(--agent-agy);
  }

  .terminal-open-pill {
    flex: 0 0 auto;
    padding: 3px 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--surface-soft);
    color: var(--fg-secondary);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }

  .terminal-card:hover .terminal-open-pill {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  .terminal-cmd-line {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
    min-width: 0;
  }

  .terminal-cmd-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .terminal-body {
    margin-top: 7px;
    min-width: 0;
  }

  .terminal-viewport {
    margin: 0;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--term-border);
    background: var(--term-bg);
    color: var(--term-fg);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.48;
    max-height: 144px;
    overflow-y: auto;
    overflow-x: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    max-width: 100%;
    user-select: text;
    -webkit-user-select: text;
  }

  .terminal-viewport::selection,
  .terminal-viewport *::selection {
    background: var(--term-selection);
  }

  .terminal-viewport.nowrap {
    white-space: pre;
    overflow-x: auto;
    overflow-wrap: normal;
    word-break: normal;
  }

  .t-line {
    display: block;
    min-height: 1.45em;
  }

  .t-line.t-prompt { color: var(--term-prompt); font-weight: 600; }
  .t-line.t-ok { color: var(--term-ok); }
  .t-line.t-warn { color: var(--term-warn); }
  .t-line.t-err { color: var(--term-err); font-weight: 500; }
  .t-line.t-dim { color: var(--term-dim); }

  .terminal-hint {
    padding: 9px 10px;
    border-radius: 9px;
    border: 1px dashed var(--term-border);
    background: var(--term-bg);
    color: var(--term-muted);
    font-size: 12px;
    overflow-wrap: anywhere;
  }

  .terminal-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 5px;
    font-size: 11px;
    color: var(--muted);
  }

  .exit-ok {
    background: var(--ok-soft);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  .exit-err {
    background: var(--err-soft);
    color: var(--err);
    border-color: var(--err-border);
  }

  .empty-state {
    text-align: center;
    padding: 28px 16px;
    border-radius: 14px;
    border: 1px dashed var(--border-strong);
    background: var(--surface);
    color: var(--muted);
    font-size: 13.5px;
    overflow-wrap: anywhere;
  }

  .footer-note {
    text-align: center;
    color: var(--muted);
    font-size: 11.5px;
    padding: 4px 8px 12px;
    overflow-wrap: anywhere;
  }

  /* Full-screen interactive terminal drawer */
  .terminal-modal {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--bg);
    color: var(--fg);
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: 100dvh;
    max-width: 100%;
    overflow: hidden;
  }

  .fs-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: calc(8px + env(safe-area-inset-top, 0px)) 10px 8px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    min-width: 0;
    flex: 0 0 auto;
  }

  .fs-header-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .fs-back {
    border: 1px solid var(--border);
    background: var(--surface-soft);
    color: var(--fg);
    border-radius: 9px;
    padding: 6px 10px;
    font-size: 12.5px;
    font-weight: 600;
    white-space: nowrap;
    flex: 0 0 auto;
  }

  .fs-back:hover {
    background: var(--surface-hover);
  }

  .fs-titles {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1 1 auto;
  }

  .fs-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .fs-title {
    font-weight: 700;
    font-size: 13.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fs-project {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fs-header-right {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
  }

  .fs-toolbar {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 7px 10px;
    background: var(--surface-soft);
    border-bottom: 1px solid var(--border);
    flex: 0 0 auto;
    min-width: 0;
  }

  .fs-controls {
    display: flex;
    align-items: center;
    gap: 5px;
    overflow-x: auto;
    scrollbar-width: none;
    min-width: 0;
  }

  .fs-controls::-webkit-scrollbar {
    display: none;
  }

  .term-btn {
    padding: 4px 9px;
    font-size: 11.5px;
    font-weight: 600;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-secondary);
    white-space: nowrap;
    flex: 0 0 auto;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  }

  .term-btn:hover {
    background: var(--surface-hover);
  }

  .term-btn.on {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
  }

  .terminal-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    font-size: 11px;
    color: var(--muted);
    min-width: 0;
  }

  .meta-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    max-width: 100%;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .fs-body {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 8px 10px;
    overflow: hidden;
    background: var(--bg);
  }

  .fs-viewport {
    flex: 1 1 auto;
    min-height: 0;
    max-height: none;
    height: 100%;
    padding: 10px 12px;
    border-radius: 11px;
    font-size: 12.5px;
    line-height: 1.5;
  }

  .jump-latest-btn {
    position: absolute;
    right: 18px;
    bottom: 16px;
    z-index: 5;
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid var(--accent-border);
    background: var(--surface);
    color: var(--accent);
    font-size: 12px;
    font-weight: 700;
    box-shadow: var(--shadow-md);
  }

  /* Interactive dock at bottom of full-screen terminal */
  .fs-dock {
    flex: 0 0 auto;
    background: var(--surface);
    border-top: 1px solid var(--border);
    padding: 7px 10px calc(8px + env(safe-area-inset-bottom, 0px));
    display: flex;
    flex-direction: column;
    gap: 7px;
    min-width: 0;
  }

  .quick-keys {
    display: flex;
    align-items: center;
    gap: 5px;
    overflow-x: auto;
    scrollbar-width: none;
    min-width: 0;
  }

  .quick-keys::-webkit-scrollbar {
    display: none;
  }

  .key-btn {
    flex: 0 0 auto;
    padding: 4px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-soft);
    color: var(--fg-secondary);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
  }

  .key-btn:active {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  .key-btn.danger {
    background: var(--err-soft);
    border-color: var(--err-border);
    color: var(--err);
  }

  .key-btn.ok {
    background: var(--ok-soft);
    border-color: var(--ok-border);
    color: var(--ok);
  }

  .composer-row {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .composer-input {
    flex: 1 1 0%;
    min-width: 0;
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid var(--border-strong);
    background: var(--surface-soft);
    color: var(--fg);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 13px;
  }

  .composer-input:focus {
    background: var(--surface);
    border-color: var(--accent);
  }

  .composer-input::placeholder {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: var(--muted);
  }

  .send-btn {
    flex: 0 0 auto;
    padding: 9px 15px;
    border-radius: 10px;
    border: 1px solid transparent;
    background: var(--accent);
    color: #ffffff;
    font-size: 13px;
    font-weight: 700;
    white-space: nowrap;
  }

  .send-btn:hover {
    background: var(--accent-hover);
  }

  .send-btn:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .unavailable-dock {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 12.5px;
    color: var(--muted);
  }

  .terminal-card.is-needs-input {
    border-color: var(--warn);
    box-shadow: 0 0 0 1px var(--warn-soft), var(--shadow-sm);
  }

  .badge-needs-input {
    background: var(--warn-soft);
    color: var(--warn);
    border-color: color-mix(in srgb, var(--warn) 38%, transparent);
    animation: orcal-pulse 1.8s ease-in-out infinite;
  }

  .badge-done {
    background: var(--ok-soft);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  .badge-wt {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: var(--accent-border);
    font-size: 10px;
  }

  .badge-waiting-pill {
    background: var(--warn-soft);
    color: var(--warn);
    border-color: color-mix(in srgb, var(--warn) 40%, transparent);
    cursor: pointer;
  }

  .icon-btn.on {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  /* Attachment preview chip & upload button */
  .attach-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border-radius: 8px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
    font-size: 12px;
    font-weight: 600;
    max-width: 100%;
  }

  .attach-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .attach-clear {
    border: 0;
    background: transparent;
    color: inherit;
    font-weight: 700;
    padding: 0 3px;
    font-size: 13px;
  }

  .upload-btn {
    flex: 0 0 auto;
    width: 38px;
    height: 38px;
    border-radius: 10px;
    border: 1px solid var(--border-strong);
    background: var(--surface-soft);
    color: var(--fg-secondary);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 15px;
  }

  .upload-btn:hover {
    background: var(--surface-hover);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  /* Git Diff, PR & Worktree modal */
  .git-tabs {
    display: flex;
    gap: 4px;
    padding: 7px 10px;
    background: var(--surface-soft);
    border-bottom: 1px solid var(--border);
    flex: 0 0 auto;
  }

  .git-tab {
    flex: 1 1 0%;
    padding: 6px 8px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    text-align: center;
    white-space: nowrap;
  }

  .git-tab.active {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }

  .git-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .git-section-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 11px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .git-section-title {
    font-size: 13px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .diff-file-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .diff-file-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 7px 9px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--surface-soft);
    text-align: left;
    min-width: 0;
  }

  .diff-file-row.selected {
    background: var(--accent-soft);
    border-color: var(--accent-border);
  }

  .diff-file-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .diff-status-char {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--surface);
    border: 1px solid var(--border);
    flex: 0 0 auto;
  }

  .diff-file-path {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .diff-stat {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    flex: 0 0 auto;
  }

  .diff-stat-add { color: var(--ok); }
  .diff-stat-del { color: var(--err); margin-left: 4px; }

  .diff-viewer {
    border: 1px solid var(--term-border);
    border-radius: 10px;
    background: var(--term-bg);
    padding: 6px 0;
    overflow-x: auto;
    max-height: 280px;
    overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 11.5px;
    line-height: 1.45;
  }

  .diff-line {
    display: block;
    padding: 0 9px;
    white-space: pre;
    cursor: pointer;
  }

  .diff-line.add { background: rgba(16, 185, 129, 0.12); color: var(--term-ok); }
  .diff-line.del { background: rgba(239, 68, 68, 0.11); color: var(--term-err); }
  .diff-line.hunk { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .diff-line.selected-line { outline: 1px solid var(--accent); background: rgba(37, 99, 235, 0.15); }

  .git-select, .git-input {
    width: 100%;
    min-width: 0;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--border-strong);
    background: var(--surface-soft);
    color: var(--fg);
    font-size: 13px;
  }

  .git-input:focus, .git-select:focus {
    background: var(--surface);
    border-color: var(--accent);
  }

  .git-btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }

  .check-pill-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .pr-comment-item {
    padding: 7px 9px;
    border-radius: 8px;
    background: var(--surface-soft);
    border: 1px solid var(--border);
    font-size: 12px;
    overflow-wrap: anywhere;
  }

  .toast {
    position: fixed;
    left: 50%;
    bottom: calc(20px + env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    z-index: 80;
    padding: 7px 14px;
    border-radius: 999px;
    background: var(--fg);
    color: var(--surface);
    font-size: 12px;
    font-weight: 600;
    box-shadow: 0 6px 20px rgba(15, 23, 42, 0.22);
    max-width: calc(100vw - 24px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
</head>
<body>
<header class="header">
  <div class="header-inner">
    <div class="header-top">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">O</span>
        <h1 class="brand-title">Orcal Remote</h1>
      </div>
      <div class="header-actions">
        <button id="waiting-pill" class="badge badge-waiting-pill" type="button" hidden title="Jump to terminal waiting for input"></button>
        <span id="conn-pill" class="badge conn-reconnecting" role="status" aria-live="polite">
          <span class="conn-dot" aria-hidden="true"></span>
          <span id="conn-label">Connecting</span>
        </span>
        <span id="readonly-badge" class="badge badge-readonly">Read-Only</span>
        <button id="alerts-toggle" class="icon-btn on" type="button" aria-label="Toggle agent alerts" title="Agent alerts (sound & vibrate) enabled">🔔</button>
        <button id="theme-toggle" class="icon-btn" type="button" aria-label="Toggle light or dark theme" title="Toggle light/dark theme">☀</button>
      </div>
    </div>
    <div class="filter-bar">
      <input id="filter-input" class="filter-input" type="search" placeholder="Filter projects or terminals…" aria-label="Filter projects" autocomplete="off" spellcheck="false">
      <div class="filter-toggle" role="group" aria-label="Project terminal filter">
        <button id="filter-all" class="filter-btn active" type="button">All</button>
        <button id="filter-with-terms" class="filter-btn" type="button">Active</button>
      </div>
    </div>
  </div>
</header>

<main class="main">
  <div id="session-banner" class="banner banner-error" hidden role="alert"></div>
  <div id="trust-banner" class="banner banner-warn" hidden></div>
  <div id="hidden-active-banner" class="banner banner-info" hidden></div>
  <div id="projects-list"></div>
  <div id="empty-state" class="empty-state" hidden></div>
  <div id="footer-note" class="footer-note">Tap any terminal card to open full-screen interactive view</div>
</main>

<section id="terminal-modal" class="terminal-modal" hidden role="dialog" aria-modal="true" aria-labelledby="fs-title">
  <header class="fs-header">
    <div class="fs-header-left">
      <button id="fs-close" class="fs-back" type="button" aria-label="Back to projects">← Back</button>
      <div class="fs-titles">
        <div class="fs-title-row">
          <span id="fs-dot" class="color-dot"></span>
          <span id="fs-title" class="fs-title">Terminal</span>
        </div>
        <span id="fs-project" class="fs-project"></span>
      </div>
    </div>
    <div class="fs-header-right">
      <span id="fs-agent" class="badge badge-agent" hidden></span>
      <span id="fs-status" class="badge status-open">Open</span>
    </div>
  </header>

  <div class="fs-toolbar">
    <div class="fs-controls">
      <button id="fs-wrap" class="term-btn" type="button">Wrap</button>
      <button id="fs-font-down" class="term-btn" type="button" aria-label="Decrease terminal font size">A-</button>
      <button id="fs-font-up" class="term-btn" type="button" aria-label="Increase terminal font size">A+</button>
      <button id="fs-term-theme" class="term-btn" type="button">Term: Light</button>
      <button id="fs-scroll" class="term-btn" type="button">Auto-scroll</button>
      <button id="fs-copy" class="term-btn" type="button">Copy</button>
      <button id="fs-resume-agent" class="term-btn on" type="button" hidden>Resume Agent</button>
    </div>
    <div id="fs-meta" class="terminal-meta" hidden></div>
  </div>

  <div class="fs-body">
    <div id="fs-hint" class="terminal-hint" hidden></div>
    <div id="fs-pre" class="terminal-viewport fs-viewport" role="log" aria-live="off"></div>
    <button id="fs-jump-latest" class="jump-latest-btn" type="button" hidden>↓ Latest</button>
  </div>

  <div id="fs-dock" class="fs-dock" hidden>
    <div id="fs-quick-keys" class="quick-keys" role="toolbar" aria-label="Quick terminal keys">
      <button class="key-btn danger" type="button" data-key="ctrl+c">Ctrl+C</button>
      <button class="key-btn" type="button" data-key="enter">Enter ↵</button>
      <button class="key-btn" type="button" data-key="esc">Esc</button>
      <button class="key-btn" type="button" data-key="tab">Tab</button>
      <button class="key-btn" type="button" data-key="up">↑</button>
      <button class="key-btn" type="button" data-key="down">↓</button>
      <button class="key-btn ok" type="button" data-key="y">Yes</button>
      <button class="key-btn" type="button" data-key="n">No</button>
      <button class="key-btn" type="button" data-key="ctrl+l">Clear</button>
    </div>
    <div id="fs-attach-wrap" hidden>
      <span class="attach-chip">
        <span id="fs-attach-name" class="attach-name"></span>
        <button id="fs-attach-clear" class="attach-clear" type="button" aria-label="Remove attachment">×</button>
      </span>
    </div>
    <div id="fs-composer" class="composer-row">
      <input id="fs-file-input" type="file" accept="image/*,.txt,.log,.md,.json,.pdf" hidden>
      <button id="fs-upload-btn" class="upload-btn" type="button" aria-label="Attach image or file" title="Upload photo, screenshot, or file path to terminal">📷</button>
      <input id="fs-input" class="composer-input" type="text" enterkeyhint="send" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Type command or message to terminal…" aria-label="Send command to terminal">
      <button id="fs-send-btn" class="send-btn" type="button">Send</button>
    </div>
    <div id="fs-unavailable-dock" class="unavailable-dock" hidden>
      <span>This terminal is closed in VS Code.</span>
      <button id="fs-reopen-btn" class="send-btn" type="button">Reopen Terminal</button>
    </div>
  </div>
</section>

<section id="git-modal" class="terminal-modal" hidden role="dialog" aria-modal="true" aria-labelledby="git-modal-title">
  <header class="fs-header">
    <div class="fs-header-left">
      <button id="git-close" class="fs-back" type="button" aria-label="Close Git & Diff panel">← Back</button>
      <div class="fs-titles">
        <div class="fs-title-row">
          <span id="git-dot" class="color-dot"></span>
          <span id="git-modal-title" class="fs-title">Changes & PR</span>
        </div>
        <span id="git-modal-sub" class="fs-project"></span>
      </div>
    </div>
    <button id="git-refresh" class="term-btn" type="button">Refresh</button>
  </header>

  <div class="git-tabs" role="tablist">
    <button id="git-tab-diff" class="git-tab active" type="button" role="tab">Changes (Diff)</button>
    <button id="git-tab-pr" class="git-tab" type="button" role="tab">Commit & PR</button>
    <button id="git-tab-wt" class="git-tab" type="button" role="tab">Worktree</button>
  </div>

  <div class="git-body">
    <div id="git-pane-diff" class="git-section-card">
      <div class="git-section-title">
        <span id="diff-summary-text">Loading changes…</span>
      </div>
      <div id="diff-files" class="diff-file-list"></div>
      <div id="diff-detail-wrap" hidden>
        <div id="diff-selected-file" class="project-path"></div>
        <div id="diff-viewer" class="diff-viewer"></div>
      </div>
      <div id="diff-comment-box" class="git-section-card" hidden>
        <div class="git-section-title">
          <span id="diff-comment-heading">Send review comment to AI agent</span>
        </div>
        <select id="diff-target-terminal" class="git-select" aria-label="Target terminal"></select>
        <div class="composer-row">
          <input id="diff-comment-input" class="git-input" type="text" placeholder="Describe what the AI agent should change…">
          <button id="diff-comment-send" class="send-btn" type="button">Send</button>
        </div>
      </div>
    </div>

    <div id="git-pane-pr" class="git-section-card" hidden>
      <div id="pr-commit-card" class="git-section-card">
        <div class="git-section-title"><span>Quick Commit</span></div>
        <input id="pr-commit-msg" class="git-input" type="text" placeholder="feat: describe your commit…">
        <div class="git-btn-row">
          <button id="pr-commit-btn" class="chip-btn primary" type="button">Commit All</button>
          <button id="pr-commit-push-btn" class="send-btn" type="button">Commit & Push</button>
        </div>
      </div>

      <div id="pr-status-card" class="git-section-card">
        <div class="git-section-title">
          <span id="pr-status-heading">Pull Request & CI</span>
          <span id="pr-state-badge" class="badge badge-readonly" hidden></span>
        </div>
        <div id="pr-status-body" class="project-path">Loading PR status…</div>
        <div id="pr-checks-list" class="check-pill-row"></div>
        <div id="pr-comments-list" class="diff-file-list"></div>
        <div id="pr-fix-row" class="git-btn-row" hidden>
          <select id="pr-target-terminal" class="git-select" aria-label="Target terminal for CI fix"></select>
          <button id="pr-fix-ci-btn" class="send-btn" type="button">Send CI / Review Feedback to Agent</button>
        </div>
      </div>

      <div id="pr-create-card" class="git-section-card" hidden>
        <div class="git-section-title"><span>Create Pull Request (gh)</span></div>
        <input id="pr-title-input" class="git-input" type="text" placeholder="Pull Request title">
        <input id="pr-body-input" class="git-input" type="text" placeholder="Short summary (optional)">
        <div class="git-btn-row">
          <button id="pr-create-btn" class="send-btn" type="button">Create PR</button>
          <button id="pr-create-draft-btn" class="chip-btn" type="button">Create Draft PR</button>
        </div>
      </div>
    </div>

    <div id="git-pane-wt" class="git-section-card" hidden>
      <div class="git-section-title"><span>New Parallel Git Worktree</span></div>
      <div class="project-path">Creates an isolated branch + worktree folder, copies .env, runs setup script, and opens in Orcal.</div>
      <input id="wt-branch-input" class="git-input" type="text" placeholder="Branch name (e.g. feat/fix-mobile-nav)">
      <select id="wt-agent-select" class="git-select" aria-label="Launch AI agent in worktree">
        <option value="">Open terminal only</option>
        <option value="claude">Launch Claude Code (claude)</option>
        <option value="codex">Launch Codex (codex)</option>
        <option value="agy">Launch Antigravity (agy)</option>
      </select>
      <div class="git-btn-row">
        <button id="wt-create-btn" class="send-btn" type="button">Create Parallel Worktree</button>
      </div>
    </div>
  </div>
</section>

<div id="toast" class="toast" hidden role="status" aria-live="polite"></div>

<script>
(() => {
  'use strict';

  const PROJECT_COLORS = {
    Sky: '#0284c7',
    Violet: '#7c3aed',
    Mint: '#059669',
    Amber: '#d97706',
    Rose: '#db2777',
    Indigo: '#4f46e5',
    Teal: '#0d9488',
    Copper: '#c2410c',
    Lime: '#65a30d',
    Orchid: '#a21caf',
    Coral: '#dc2626',
    Slate: '#475569'
  };

  const TERMINAL_COLORS = {
    'terminal.ansiCyan': '#0891b2',
    'terminal.ansiMagenta': '#c026d3',
    'terminal.ansiGreen': '#059669',
    'terminal.ansiYellow': '#d97706',
    'terminal.ansiBlue': '#2563eb',
    'terminal.ansiRed': '#dc2626'
  };

  const MAX_CLIENT_LINES = 500;
  const MAX_CLIENT_CHARS = 200000;
  const PREVIEW_MAX_LINES = 6;
  const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
  const EXPIRED_MSG = 'Session expired / unauthorized — scan the new QR code in VS Code';
  const FALLBACK_POLL_MS = 1500;

  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';

  const connPillEl = document.getElementById('conn-pill');
  const connLabelEl = document.getElementById('conn-label');
  const modeBadgeEl = document.getElementById('readonly-badge');
  const waitingPillEl = document.getElementById('waiting-pill');
  const alertsToggleEl = document.getElementById('alerts-toggle');
  const themeToggleEl = document.getElementById('theme-toggle');
  const sessionBannerEl = document.getElementById('session-banner');
  const trustBannerEl = document.getElementById('trust-banner');
  const hiddenActiveBannerEl = document.getElementById('hidden-active-banner');
  const projectsListEl = document.getElementById('projects-list');
  const emptyStateEl = document.getElementById('empty-state');
  const footerNoteEl = document.getElementById('footer-note');
  const filterInputEl = document.getElementById('filter-input');
  const filterAllEl = document.getElementById('filter-all');
  const filterWithTermsEl = document.getElementById('filter-with-terms');

  const terminalModalEl = document.getElementById('terminal-modal');
  const fsCloseEl = document.getElementById('fs-close');
  const fsDotEl = document.getElementById('fs-dot');
  const fsTitleEl = document.getElementById('fs-title');
  const fsProjectEl = document.getElementById('fs-project');
  const fsAgentEl = document.getElementById('fs-agent');
  const fsStatusEl = document.getElementById('fs-status');
  const fsWrapEl = document.getElementById('fs-wrap');
  const fsFontDownEl = document.getElementById('fs-font-down');
  const fsFontUpEl = document.getElementById('fs-font-up');
  const fsTermThemeEl = document.getElementById('fs-term-theme');
  const fsScrollEl = document.getElementById('fs-scroll');
  const fsCopyEl = document.getElementById('fs-copy');
  const fsResumeAgentEl = document.getElementById('fs-resume-agent');
  const fsMetaEl = document.getElementById('fs-meta');
  const fsHintEl = document.getElementById('fs-hint');
  const fsPreEl = document.getElementById('fs-pre');
  const fsJumpLatestEl = document.getElementById('fs-jump-latest');
  const fsDockEl = document.getElementById('fs-dock');
  const fsQuickKeysEl = document.getElementById('fs-quick-keys');
  const fsComposerEl = document.getElementById('fs-composer');
  const fsFileInputEl = document.getElementById('fs-file-input');
  const fsUploadBtnEl = document.getElementById('fs-upload-btn');
  const fsAttachWrapEl = document.getElementById('fs-attach-wrap');
  const fsAttachNameEl = document.getElementById('fs-attach-name');
  const fsAttachClearEl = document.getElementById('fs-attach-clear');
  const fsInputEl = document.getElementById('fs-input');
  const fsSendBtnEl = document.getElementById('fs-send-btn');
  const fsUnavailableDockEl = document.getElementById('fs-unavailable-dock');
  const fsReopenBtnEl = document.getElementById('fs-reopen-btn');
  const toastEl = document.getElementById('toast');

  const gitModalEl = document.getElementById('git-modal');
  const gitCloseEl = document.getElementById('git-close');
  const gitDotEl = document.getElementById('git-dot');
  const gitModalTitleEl = document.getElementById('git-modal-title');
  const gitModalSubEl = document.getElementById('git-modal-sub');
  const gitRefreshEl = document.getElementById('git-refresh');
  const gitTabDiffEl = document.getElementById('git-tab-diff');
  const gitTabPrEl = document.getElementById('git-tab-pr');
  const gitTabWtEl = document.getElementById('git-tab-wt');
  const gitPaneDiffEl = document.getElementById('git-pane-diff');
  const gitPanePrEl = document.getElementById('git-pane-pr');
  const gitPaneWtEl = document.getElementById('git-pane-wt');
  const diffSummaryTextEl = document.getElementById('diff-summary-text');
  const diffFilesEl = document.getElementById('diff-files');
  const diffDetailWrapEl = document.getElementById('diff-detail-wrap');
  const diffSelectedFileEl = document.getElementById('diff-selected-file');
  const diffViewerEl = document.getElementById('diff-viewer');
  const diffCommentBoxEl = document.getElementById('diff-comment-box');
  const diffCommentHeadingEl = document.getElementById('diff-comment-heading');
  const diffTargetTerminalEl = document.getElementById('diff-target-terminal');
  const diffCommentInputEl = document.getElementById('diff-comment-input');
  const diffCommentSendEl = document.getElementById('diff-comment-send');
  const prCommitCardEl = document.getElementById('pr-commit-card');
  const prCommitMsgEl = document.getElementById('pr-commit-msg');
  const prCommitBtnEl = document.getElementById('pr-commit-btn');
  const prCommitPushBtnEl = document.getElementById('pr-commit-push-btn');
  const prStatusHeadingEl = document.getElementById('pr-status-heading');
  const prStateBadgeEl = document.getElementById('pr-state-badge');
  const prStatusBodyEl = document.getElementById('pr-status-body');
  const prChecksListEl = document.getElementById('pr-checks-list');
  const prCommentsListEl = document.getElementById('pr-comments-list');
  const prFixRowEl = document.getElementById('pr-fix-row');
  const prTargetTerminalEl = document.getElementById('pr-target-terminal');
  const prFixCiBtnEl = document.getElementById('pr-fix-ci-btn');
  const prCreateCardEl = document.getElementById('pr-create-card');
  const prTitleInputEl = document.getElementById('pr-title-input');
  const prBodyInputEl = document.getElementById('pr-body-input');
  const prCreateBtnEl = document.getElementById('pr-create-btn');
  const prCreateDraftBtnEl = document.getElementById('pr-create-draft-btn');
  const wtBranchInputEl = document.getElementById('wt-branch-input');
  const wtAgentSelectEl = document.getElementById('wt-agent-select');
  const wtCreateBtnEl = document.getElementById('wt-create-btn');

  let snapshot = null;
  let searchQuery = '';
  let onlyWithTerminals = false;
  let eventSource = null;
  let retryTimer = null;
  let pollTimer = null;
  let copyResetTimer = null;
  let toastTimer = null;
  let retryAttempt = 0;
  let sessionExpired = false;
  let resyncInFlight = false;
  let sendingCommand = false;
  let lastSseEventAt = 0;
  let lastStateSignature = '';
  let activeModal = null;
  let activeGitModal = null;
  let pendingAttachment = null;
  let alertsEnabled = true;
  let termFontSize = 12.5;

  const uiPrefs = new Map();
  const terminalDom = new Map();
  const lastSeenAgentState = new Map();
  const cmdHistory = [];
  let historyIndex = -1;

  // Theme preferences (light-first by default for clean bright appearance)
  function safeStorageGet(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }
  function safeStorageSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch {}
  }

  function applyPageTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', mode);
    themeToggleEl.textContent = mode === 'dark' ? '☾' : '☀';
    themeToggleEl.title = mode === 'dark' ? 'Switch to bright light theme' : 'Switch to dark theme';
    safeStorageSet('orcal.remote.theme', mode);
  }

  function applyTerminalTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-term-theme', mode);
    fsTermThemeEl.textContent = mode === 'dark' ? 'Term: Dark' : 'Term: Light';
    fsTermThemeEl.classList.toggle('on', mode === 'dark');
    safeStorageSet('orcal.remote.termTheme', mode);
  }

  function applyFontSize(size) {
    termFontSize = Math.max(10.5, Math.min(17, Math.round(size * 2) / 2));
    fsPreEl.style.fontSize = termFontSize + 'px';
    safeStorageSet('orcal.remote.fontSize', String(termFontSize));
  }

  applyPageTheme(safeStorageGet('orcal.remote.theme') || 'light');
  applyTerminalTheme(safeStorageGet('orcal.remote.termTheme') || 'light');
  alertsEnabled = safeStorageGet('orcal.remote.alerts') !== 'off';
  alertsToggleEl.classList.toggle('on', alertsEnabled);
  alertsToggleEl.textContent = alertsEnabled ? '🔔' : '🔕';
  const savedFont = Number(safeStorageGet('orcal.remote.fontSize'));
  if (Number.isFinite(savedFont) && savedFont >= 10.5 && savedFont <= 17) {
    applyFontSize(savedFont);
  }

  function playAlertPing() {
    if (!alertsEnabled) return;
    try {
      if (navigator.vibrate) navigator.vibrate([110, 50, 110]);
    } catch {}
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 784;
      gain.gain.value = 0.06;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.14);
    } catch {}
  }

  function updateWaitingHeaderAndAlerts(snap) {
    if (!snap || !Array.isArray(snap.projects)) {
      waitingPillEl.hidden = true;
      return;
    }
    const waiting = [];
    for (const p of snap.projects) {
      for (const t of (p.terminals || [])) {
        const prev = lastSeenAgentState.get(t.id);
        const cur = t.agentState || 'idle';
        if (prev && prev !== cur && cur === 'needs_input') {
          playAlertPing();
          showToast((t.agent ? t.agent + ' · ' : '') + (t.name || 'Terminal') + ' needs input');
        }
        lastSeenAgentState.set(t.id, cur);
        if (cur === 'needs_input' && t.status !== 'unavailable') {
          waiting.push({ project: p, terminal: t });
        }
      }
    }
    if (waiting.length > 0) {
      waitingPillEl.hidden = false;
      waitingPillEl.textContent = '? ' + waiting.length + ' waiting';
      waitingPillEl.dataset.projectId = waiting[0].project.id;
      waitingPillEl.dataset.terminalId = waiting[0].terminal.id;
    } else {
      waitingPillEl.hidden = true;
    }
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true;
    }, 2000);
  }

  function getPrefs(terminalId) {
    let prefs = uiPrefs.get(terminalId);
    if (!prefs) {
      prefs = { wrap: true, autoScroll: true };
      uiPrefs.set(terminalId, prefs);
    }
    return prefs;
  }

  function isInteractiveSession() {
    return Boolean(snapshot && snapshot.readOnly === false && snapshot.workspaceTrusted !== false);
  }

  function resolveProjectColor(color) {
    if (!color) return '#2563eb';
    if (PROJECT_COLORS[color]) return PROJECT_COLORS[color];
    if (/^#[0-9a-fA-F]{3,8}$/.test(color)) return color;
    return '#2563eb';
  }

  function resolveTerminalColor(color) {
    if (!color) return '#64748b';
    if (TERMINAL_COLORS[color]) return TERMINAL_COLORS[color];
    if (/^#[0-9a-fA-F]{3,8}$/.test(color)) return color;
    return '#64748b';
  }

  function setConnectionState(kind, label) {
    connPillEl.className = 'badge ' + kind;
    connLabelEl.textContent = label;
  }

  function stopAllNetwork(expiredMessage) {
    sessionExpired = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    setConnectionState('conn-expired', 'Session Expired');
    sessionBannerEl.textContent = expiredMessage || EXPIRED_MSG;
    sessionBannerEl.hidden = false;
  }

  function snapshotSignature(snap) {
    if (!snap || typeof snap !== 'object') return '';
    try {
      return JSON.stringify({ ...snap, generatedAt: '' });
    } catch {
      return '';
    }
  }

  function buildApiUrl(relativePath) {
    const sep = relativePath.includes('?') ? '&' : '?';
    return relativePath + sep + 'token=' + encodeURIComponent(token);
  }

  async function postAction(relativePath, payload) {
    if (sessionExpired) {
      showToast('Session expired — scan new QR code');
      return { ok: false };
    }
    try {
      const res = await fetch(buildApiUrl(relativePath), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token
        },
        body: JSON.stringify(payload || {})
      });
      if (res.status === 401 || res.status === 403) {
        if (res.status === 401) {
          stopAllNetwork(EXPIRED_MSG);
          return { ok: false };
        }
      }
      const data = await res.json().catch(() => ({ ok: res.ok }));
      if (!res.ok || data.ok === false) {
        showToast(data.error || data.message || ('Action failed (' + res.status + ')'));
        return { ok: false, data };
      }
      window.setTimeout(() => { void resyncState(); }, 180);
      return { ok: true, data };
    } catch {
      showToast('Network error — check connection');
      return { ok: false };
    }
  }

  function formatStatusLabel(status) {
    if (status === 'running') return 'Running';
    if (status === 'unavailable') return 'Unavailable';
    return 'Open';
  }

  function formatStatusClass(status) {
    if (status === 'running') return 'status-running';
    if (status === 'unavailable') return 'status-unavailable';
    return 'status-open';
  }

  function formatAgentClass(agent) {
    if (agent === 'claude') return 'badge-agent badge-agent-claude';
    if (agent === 'codex') return 'badge-agent badge-agent-codex';
    if (agent === 'agy') return 'badge-agent badge-agent-agy';
    return 'badge-agent';
  }

  function formatProjectSummary(terminals) {
    if (!terminals.length) return 'No terminals';
    const runningCount = terminals.filter((t) => t.status === 'running').length;
    const base = terminals.length === 1 ? '1 terminal' : terminals.length + ' terminals';
    return runningCount > 0 ? base + ' · ' + runningCount + ' active' : base;
  }

  function findTerminalEntry(projectId, terminalId) {
    if (!snapshot || !Array.isArray(snapshot.projects)) return null;
    for (const proj of snapshot.projects) {
      if (projectId && proj.id !== projectId) continue;
      if (!Array.isArray(proj.terminals)) continue;
      for (const term of proj.terminals) {
        if (term.id === terminalId) return { project: proj, terminal: term };
      }
    }
    return null;
  }

  function findTerminal(projectId, terminalId) {
    const entry = findTerminalEntry(projectId, terminalId);
    return entry ? entry.terminal : null;
  }

  function projectMatchesFilter(project) {
    const terms = Array.isArray(project.terminals) ? project.terminals : [];
    if (onlyWithTerminals && terms.length === 0) return false;
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    if ((project.name || '').toLowerCase().includes(q)) return true;
    if ((project.path || '').toLowerCase().includes(q)) return true;
    if ((project.branch || '').toLowerCase().includes(q)) return true;
    return terms.some((t) =>
      (t.name || '').toLowerCase().includes(q) ||
      (t.agent || '').toLowerCase().includes(q) ||
      (t.lastCommand || '').toLowerCase().includes(q)
    );
  }

  function classifyTerminalLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return 't-dim';
    if (/^(?:\$|❯|>|›|%)\s+/.test(trimmed)) return 't-prompt';
    if (/(?:\bERROR\b|\bERR!|\bFAIL(?:ED)?\b|\bException\b|\bAssertionError\b|^[✗×✘]\s)/i.test(trimmed)) return 't-err';
    if (/(?:\bWARN(?:ING)?\b|^⚠\s)/i.test(trimmed)) return 't-warn';
    if (/(?:\bPASS(?:ED)?\b|\bDONE\b|\bListening\b|\bReady\b|^[✔✓]\s)/i.test(trimmed)) return 't-ok';
    return '';
  }

  function normalizeDisplayLines(rawLines) {
    const out = [];
    let consecutiveBlank = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line || !line.trim()) {
        consecutiveBlank += 1;
        if (consecutiveBlank <= 1 && out.length > 0) {
          out.push('');
        }
      } else {
        consecutiveBlank = 0;
        out.push(line);
      }
    }
    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }
    return out;
  }

  function renderSyntaxLines(container, lines) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const span = document.createElement('span');
      const cls = classifyTerminalLine(line);
      span.className = cls ? ('t-line ' + cls) : 't-line';
      span.textContent = line || ' ';
      frag.appendChild(span);
    }
    container.textContent = '';
    container.appendChild(frag);
  }

  function getTerminalHintText(terminal) {
    if (terminal.status === 'unavailable') {
      return isInteractiveSession()
        ? 'Session closed in VS Code — tap Open to reopen or resume.'
        : 'Session unavailable in VS Code.';
    }
    if (terminal.shellIntegrationActive === false) {
      return isInteractiveSession()
        ? 'Shell integration inactive — you can still type commands & keys inside.'
        : 'Waiting for shell integration or command output…';
    }
    return isInteractiveSession()
      ? 'Ready — tap to type commands or send keys.'
      : 'Waiting for command output…';
  }

  function renderCompactCmdRow(cmdRow, cmdTextEl, exitBadgeEl, terminal) {
    const hasCmd = Boolean(terminal.lastCommand);
    const hasCwd = Boolean(terminal.cwd);
    const hasExit = typeof terminal.lastExitCode === 'number';
    if (!hasCmd && !hasCwd && !hasExit) {
      cmdRow.hidden = true;
      return;
    }
    cmdRow.hidden = false;
    cmdTextEl.textContent = hasCmd ? ('$ ' + terminal.lastCommand) : (terminal.cwd || '');
    if (hasExit) {
      exitBadgeEl.hidden = false;
      exitBadgeEl.className = 'badge ' + (terminal.lastExitCode === 0 ? 'exit-ok' : 'exit-err');
      exitBadgeEl.textContent = (terminal.lastExitCode === 0 ? '✓ ' : '✗ ') + terminal.lastExitCode;
    } else {
      exitBadgeEl.hidden = true;
    }
  }

  function renderMetaChips(metaEl, terminal) {
    metaEl.textContent = '';
    let count = 0;
    const addChip = (text, extraClass) => {
      const chip = document.createElement('span');
      chip.className = 'meta-chip' + (extraClass ? ' ' + extraClass : '');
      chip.textContent = text;
      metaEl.appendChild(chip);
      count++;
    };
    if (terminal.shell) addChip(terminal.shell);
    if (terminal.cwd) addChip(terminal.cwd);
    if (terminal.lastCommand) addChip('$ ' + terminal.lastCommand);
    if (typeof terminal.lastExitCode === 'number') {
      addChip(
        'exit ' + terminal.lastExitCode,
        terminal.lastExitCode === 0 ? 'exit-ok' : 'exit-err'
      );
    }
    metaEl.hidden = count === 0;
  }

  function updateTerminalOutputDom(handles, terminal, prefs) {
    const rawLines = Array.isArray(terminal.outputLines) ? terminal.outputLines : [];
    const displayLines = normalizeDisplayLines(rawLines);
    const hasOutput = displayLines.length > 0;

    if (!hasOutput) {
      handles.pre.hidden = true;
      handles.hint.hidden = false;
      handles.hint.textContent = getTerminalHintText(terminal);
      handles.footCount.textContent = terminal.shell || 'terminal';
    } else {
      handles.hint.hidden = true;
      handles.pre.hidden = false;
      const previewSlice = displayLines.slice(-PREVIEW_MAX_LINES);
      renderSyntaxLines(handles.pre, previewSlice);
      handles.pre.className = 'terminal-viewport' + (prefs.wrap ? '' : ' nowrap');
      if (prefs.autoScroll) {
        handles.pre.scrollTop = handles.pre.scrollHeight;
      }
      handles.footCount.textContent = displayLines.length === 1
        ? '1 line'
        : displayLines.length + ' lines';
    }
  }

  function scrollAutoScrollTerminalsToBottom() {
    for (const [terminalId, handles] of terminalDom.entries()) {
      const prefs = getPrefs(terminalId);
      if (prefs.autoScroll && handles.pre && !handles.pre.hidden) {
        handles.pre.scrollTop = handles.pre.scrollHeight;
      }
    }
    if (activeModal && !fsPreEl.hidden) {
      const prefs = getPrefs(activeModal.terminalId);
      if (prefs.autoScroll) {
        fsPreEl.scrollTop = fsPreEl.scrollHeight;
        fsJumpLatestEl.hidden = true;
      }
    }
  }

  function syncActiveModal() {
    if (!activeModal) return;
    const entry = findTerminalEntry(activeModal.projectId, activeModal.terminalId);
    if (!entry) {
      closeTerminalModal();
      return;
    }
    const { project, terminal } = entry;
    const prefs = getPrefs(terminal.id);
    const interactive = isInteractiveSession();

    fsDotEl.style.backgroundColor = resolveTerminalColor(terminal.color);
    fsTitleEl.textContent = terminal.name || 'Terminal';
    fsProjectEl.textContent = project.name + (project.branch ? ' · ' + project.branch : '');
    fsStatusEl.className = 'badge ' + formatStatusClass(terminal.status);
    fsStatusEl.textContent = formatStatusLabel(terminal.status);

    if (terminal.agent) {
      fsAgentEl.hidden = false;
      fsAgentEl.className = 'badge ' + formatAgentClass(terminal.agent);
      fsAgentEl.textContent = terminal.agent;
    } else {
      fsAgentEl.hidden = true;
    }

    fsResumeAgentEl.hidden = !(interactive && terminal.agent);
    if (terminal.agent) {
      fsResumeAgentEl.textContent = 'Resume ' + terminal.agent;
    }

    fsWrapEl.classList.toggle('on', prefs.wrap);
    fsScrollEl.classList.toggle('on', prefs.autoScroll);
    renderMetaChips(fsMetaEl, terminal);

    // Interactive dock visibility
    if (interactive) {
      fsDockEl.hidden = false;
      const unavailable = terminal.status === 'unavailable';
      fsQuickKeysEl.hidden = unavailable;
      fsComposerEl.hidden = unavailable;
      fsUnavailableDockEl.hidden = !unavailable;
    } else {
      fsDockEl.hidden = true;
    }

    const rawLines = Array.isArray(terminal.outputLines) ? terminal.outputLines : [];
    const displayLines = normalizeDisplayLines(rawLines);
    if (displayLines.length === 0) {
      fsPreEl.hidden = true;
      fsJumpLatestEl.hidden = true;
      fsHintEl.hidden = false;
      fsHintEl.textContent = getTerminalHintText(terminal);
    } else {
      fsHintEl.hidden = true;
      fsPreEl.hidden = false;
      fsPreEl.className = 'terminal-viewport fs-viewport' + (prefs.wrap ? '' : ' nowrap');
      renderSyntaxLines(fsPreEl, displayLines);
      if (prefs.autoScroll) {
        fsPreEl.scrollTop = fsPreEl.scrollHeight;
        fsJumpLatestEl.hidden = true;
        window.requestAnimationFrame(() => {
          if (activeModal && prefs.autoScroll && !fsPreEl.hidden) {
            fsPreEl.scrollTop = fsPreEl.scrollHeight;
          }
        });
      }
    }
  }

  function openTerminalModal(projectId, terminalId) {
    activeModal = { projectId, terminalId };
    terminalModalEl.hidden = false;
    document.body.classList.add('modal-open');
    syncActiveModal();
    if (isInteractiveSession() && !fsComposerEl.hidden) {
      fsCloseEl.focus();
    } else {
      fsCloseEl.focus();
    }
  }

  function closeTerminalModal() {
    activeModal = null;
    terminalModalEl.hidden = true;
    document.body.classList.remove('modal-open');
  }

  function render() {
    terminalDom.clear();
    projectsListEl.textContent = '';

    if (!snapshot) {
      emptyStateEl.textContent = sessionExpired ? EXPIRED_MSG : 'Connecting to Orcal session…';
      emptyStateEl.hidden = false;
      trustBannerEl.hidden = true;
      hiddenActiveBannerEl.hidden = true;
      return;
    }

    const interactive = isInteractiveSession();
    updateWaitingHeaderAndAlerts(snapshot);
    modeBadgeEl.textContent = interactive ? 'Interactive' : 'Read-Only';
    modeBadgeEl.className = 'badge ' + (interactive ? 'badge-interactive' : 'badge-readonly');
    footerNoteEl.textContent = interactive
      ? 'Interactive mode · Tap a terminal to send commands, keys, or open new sessions'
      : 'Read-only monitor · Tap a terminal to open full screen';

    if (snapshot.workspaceTrusted === false) {
      trustBannerEl.textContent = 'Workspace is in Restricted Mode (untrusted). Interactive controls are disabled.';
      trustBannerEl.hidden = false;
    } else {
      trustBannerEl.hidden = true;
    }

    if (snapshot.hiddenActiveProject && snapshot.hiddenActiveProject.name) {
      hiddenActiveBannerEl.textContent =
        'Active project "' + snapshot.hiddenActiveProject.name + '" is currently hidden in the Orcal sidebar.';
      hiddenActiveBannerEl.hidden = false;
    } else {
      hiddenActiveBannerEl.hidden = true;
    }

    const projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
    const filtered = projects.filter(projectMatchesFilter);

    if (filtered.length === 0) {
      emptyStateEl.textContent = projects.length === 0
        ? 'No workspace projects open in VS Code.'
        : 'No projects match the current filter.';
      emptyStateEl.hidden = false;
      if (activeModal) syncActiveModal();
      return;
    }

    emptyStateEl.hidden = true;

    for (const project of filtered) {
      const card = document.createElement('section');
      card.className = 'project-card' + (project.active ? ' is-active' : '');
      card.setAttribute('data-project-id', project.id);

      const head = document.createElement('div');
      head.className = 'project-head';

      const titleRow = document.createElement('div');
      titleRow.className = 'project-title-row';

      const titleLeft = document.createElement('div');
      titleLeft.className = 'project-title-left';

      const dot = document.createElement('span');
      dot.className = 'color-dot';
      dot.style.backgroundColor = resolveProjectColor(project.color);
      titleLeft.appendChild(dot);

      const nameEl = document.createElement('span');
      nameEl.className = 'project-name';
      nameEl.textContent = project.name || 'Unnamed Project';
      titleLeft.appendChild(nameEl);

      if (project.pinned) {
        const pinEl = document.createElement('span');
        pinEl.className = 'pin-star';
        pinEl.title = 'Pinned project';
        pinEl.textContent = '★';
        titleLeft.appendChild(pinEl);
      }

      if (project.active) {
        const activeBadge = document.createElement('span');
        activeBadge.className = 'badge badge-active';
        activeBadge.textContent = 'Active';
        titleLeft.appendChild(activeBadge);
      }

      if (project.branch) {
        const branchBadge = document.createElement('span');
        branchBadge.className = 'badge badge-branch';
        branchBadge.textContent = project.branch;
        titleLeft.appendChild(branchBadge);
      }

      if (project.isWorktree) {
        const wtBadge = document.createElement('span');
        wtBadge.className = 'badge badge-wt';
        wtBadge.textContent = 'WT';
        wtBadge.title = 'Parallel Git worktree';
        titleLeft.appendChild(wtBadge);
      }

      const terminals = Array.isArray(project.terminals) ? project.terminals : [];
      const rightEl = document.createElement('div');
      rightEl.className = 'project-right';

      const summaryEl = document.createElement('span');
      summaryEl.className = 'project-summary';
      summaryEl.textContent = formatProjectSummary(terminals);
      rightEl.appendChild(summaryEl);

      titleRow.appendChild(titleLeft);
      titleRow.appendChild(rightEl);
      head.appendChild(titleRow);

      if (project.path || project.disambiguation) {
        const metaRow = document.createElement('div');
        metaRow.className = 'project-meta-row';
        const pathEl = document.createElement('div');
        pathEl.className = 'project-path';
        pathEl.textContent = project.disambiguation
          ? project.disambiguation + (project.path ? ' · ' + project.path : '')
          : project.path;
        metaRow.appendChild(pathEl);
        head.appendChild(metaRow);
      }

      const actionRow = document.createElement('div');
      actionRow.className = 'proj-action-row';

      if (interactive) {
        const addTermBtn = document.createElement('button');
        addTermBtn.type = 'button';
        addTermBtn.className = 'chip-btn primary';
        addTermBtn.textContent = '+ Terminal';
        addTermBtn.addEventListener('click', async () => {
          addTermBtn.disabled = true;
          const res = await postAction('api/terminal/new', { projectId: project.id });
          addTermBtn.disabled = false;
          if (res.ok) showToast('Opened terminal in ' + project.name);
        });
        actionRow.appendChild(addTermBtn);

        for (const agentDef of [
          { kind: 'claude', label: '+ Claude' },
          { kind: 'codex', label: '+ Codex' },
          { kind: 'agy', label: '+ Agy' }
        ]) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'chip-btn';
          btn.textContent = agentDef.label;
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            const res = await postAction('api/terminal/new', {
              projectId: project.id,
              agent: agentDef.kind,
              resume: false
            });
            btn.disabled = false;
            if (res.ok) showToast('Launched ' + agentDef.kind + ' in ' + project.name);
          });
          actionRow.appendChild(btn);
        }
      }

      const diffBtn = document.createElement('button');
      diffBtn.type = 'button';
      diffBtn.className = 'chip-btn';
      const diffCount = typeof project.changedFilesCount === 'number' ? project.changedFilesCount : 0;
      diffBtn.textContent = diffCount > 0 ? ('Diff (±' + diffCount + ')') : 'Diff';
      diffBtn.addEventListener('click', () => { openGitModal(project.id, 'diff'); });
      actionRow.appendChild(diffBtn);

      const prBtn = document.createElement('button');
      prBtn.type = 'button';
      prBtn.className = 'chip-btn';
      prBtn.textContent = 'PR / CI';
      prBtn.addEventListener('click', () => { openGitModal(project.id, 'pr'); });
      actionRow.appendChild(prBtn);

      if (interactive) {
        const wtBtn = document.createElement('button');
        wtBtn.type = 'button';
        wtBtn.className = 'chip-btn';
        wtBtn.textContent = '+ Worktree';
        wtBtn.addEventListener('click', () => { openGitModal(project.id, 'wt'); });
        actionRow.appendChild(wtBtn);
      }

      head.appendChild(actionRow);

      card.appendChild(head);

      if (terminals.length > 0) {
        const list = document.createElement('div');
        list.className = 'terminals-list';

        for (const terminal of terminals) {
          const prefs = getPrefs(terminal.id);

          const termCard = document.createElement('article');
          termCard.className = 'terminal-card' + (terminal.agentState === 'needs_input' ? ' is-needs-input' : '');
          termCard.setAttribute('data-terminal-id', terminal.id);
          termCard.setAttribute('role', 'button');
          termCard.setAttribute('tabindex', '0');
          termCard.setAttribute('aria-label', 'Open ' + (terminal.name || 'Terminal') + ' full screen');

          const termHead = document.createElement('div');
          termHead.className = 'terminal-head';

          const titleGroup = document.createElement('div');
          titleGroup.className = 'terminal-title-group';

          const tDot = document.createElement('span');
          tDot.className = 'color-dot';
          tDot.style.backgroundColor = resolveTerminalColor(terminal.color);
          titleGroup.appendChild(tDot);

          const tName = document.createElement('span');
          tName.className = 'terminal-name';
          tName.textContent = terminal.name || 'Terminal';
          titleGroup.appendChild(tName);

          if (terminal.agent) {
            const agentPill = document.createElement('span');
            agentPill.className = 'badge ' + formatAgentClass(terminal.agent);
            agentPill.textContent = terminal.agent;
            titleGroup.appendChild(agentPill);
          }

          if (terminal.status !== 'unavailable' && terminal.agentState === 'needs_input') {
            const needPill = document.createElement('span');
            needPill.className = 'badge badge-needs-input';
            needPill.textContent = '? Needs Input';
            needPill.title = terminal.agentStateReason || 'Waiting for confirmation';
            titleGroup.appendChild(needPill);
          } else if (terminal.status !== 'unavailable' && terminal.agent && terminal.agentState === 'done') {
            const donePill = document.createElement('span');
            donePill.className = 'badge badge-done';
            donePill.textContent = 'Done';
            titleGroup.appendChild(donePill);
          }

          const statusPill = document.createElement('span');
          statusPill.className = 'badge ' + formatStatusClass(terminal.status);
          statusPill.textContent = formatStatusLabel(terminal.status);
          titleGroup.appendChild(statusPill);

          const openPill = document.createElement('span');
          openPill.className = 'terminal-open-pill';
          openPill.textContent = interactive ? 'Control ↗' : 'Full ↗';
          openPill.setAttribute('aria-hidden', 'true');

          termHead.appendChild(titleGroup);
          termHead.appendChild(openPill);
          termCard.appendChild(termHead);

          const cmdRow = document.createElement('div');
          cmdRow.className = 'terminal-cmd-line';
          const cmdTextEl = document.createElement('span');
          cmdTextEl.className = 'terminal-cmd-text';
          const exitBadgeEl = document.createElement('span');
          cmdRow.appendChild(cmdTextEl);
          cmdRow.appendChild(exitBadgeEl);
          renderCompactCmdRow(cmdRow, cmdTextEl, exitBadgeEl, terminal);
          termCard.appendChild(cmdRow);

          const body = document.createElement('div');
          body.className = 'terminal-body';

          const hint = document.createElement('div');
          hint.className = 'terminal-hint';

          const pre = document.createElement('div');
          pre.className = 'terminal-viewport' + (prefs.wrap ? '' : ' nowrap');

          body.appendChild(hint);
          body.appendChild(pre);
          termCard.appendChild(body);

          const foot = document.createElement('div');
          foot.className = 'terminal-foot';
          const footCount = document.createElement('span');
          const footTap = document.createElement('span');
          footTap.textContent = interactive ? 'Tap to interact' : 'Tap to expand';
          foot.appendChild(footCount);
          foot.appendChild(footTap);
          termCard.appendChild(foot);

          list.appendChild(termCard);

          const handles = { statusPill, cmdRow, cmdTextEl, exitBadgeEl, body, hint, pre, footCount };
          terminalDom.set(terminal.id, handles);
          updateTerminalOutputDom(handles, terminal, prefs);

          termCard.addEventListener('click', () => {
            openTerminalModal(project.id, terminal.id);
          });
          termCard.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              openTerminalModal(project.id, terminal.id);
            }
          });
        }

        card.appendChild(list);
      }

      projectsListEl.appendChild(card);
    }

    if (activeModal) {
      syncActiveModal();
    }
    scrollAutoScrollTerminalsToBottom();
    window.requestAnimationFrame(scrollAutoScrollTerminalsToBottom);
  }

  async function resyncState() {
    if (sessionExpired || resyncInFlight) return;
    resyncInFlight = true;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = ac ? window.setTimeout(() => ac.abort(), 8000) : null;
    try {
      const fetchInit = ac ? { cache: 'no-store', signal: ac.signal } : { cache: 'no-store' };
      const res = await fetch(buildApiUrl('api/state'), fetchInit);
      if (res.status === 401 || res.status === 403) {
        stopAllNetwork(EXPIRED_MSG);
        return;
      }
      if (res.ok) {
        const next = await res.json();
        const sig = snapshotSignature(next);
        sessionBannerEl.hidden = true;
        setConnectionState('conn-live', 'Live');
        if (!snapshot || sig !== lastStateSignature) {
          snapshot = next;
          lastStateSignature = sig;
          render();
        }
      }
    } catch {
      // Transient network errors handled by EventSource reconnect backoff
    } finally {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      resyncInFlight = false;
    }
  }

  function handleTerminalOutput(event) {
    const terminal = findTerminal(event.projectId, event.terminalId);
    if (!terminal) {
      void resyncState();
      return;
    }

    if (typeof event.seq !== 'number') return;
    if (event.seq <= terminal.outputSeq) return;
    if (event.seq > terminal.outputSeq + 1) {
      void resyncState();
      return;
    }

    if (!Array.isArray(terminal.outputLines)) {
      terminal.outputLines = [];
    }

    const incoming = Array.isArray(event.lines) ? event.lines : [];
    if (event.replaceAll) {
      terminal.outputLines = [...incoming];
    } else if (event.replacedLastLine && terminal.outputLines.length > 0 && incoming.length > 0) {
      terminal.outputLines[terminal.outputLines.length - 1] = incoming[0];
      if (incoming.length > 1) {
        terminal.outputLines.push(...incoming.slice(1));
      }
    } else if (incoming.length > 0) {
      terminal.outputLines.push(...incoming);
    }

    let totalChars = 0;
    for (let i = 0; i < terminal.outputLines.length; i++) {
      totalChars += terminal.outputLines[i].length;
    }
    while (
      terminal.outputLines.length > MAX_CLIENT_LINES ||
      (terminal.outputLines.length > 1 && totalChars > MAX_CLIENT_CHARS)
    ) {
      const removed = terminal.outputLines.shift();
      if (removed !== undefined) {
        totalChars -= removed.length;
      }
    }
    if (terminal.outputLines.length === 1 && terminal.outputLines[0].length > MAX_CLIENT_CHARS) {
      terminal.outputLines[0] = terminal.outputLines[0].slice(-MAX_CLIENT_CHARS);
    }
    terminal.outputSeq = event.seq;
    lastStateSignature = snapshotSignature(snapshot);

    const handles = terminalDom.get(terminal.id);
    if (handles) {
      updateTerminalOutputDom(handles, terminal, getPrefs(terminal.id));
    }
    if (activeModal && activeModal.terminalId === terminal.id) {
      syncActiveModal();
    }
  }

  function handleTerminalStatus(event) {
    const terminal = findTerminal(event.projectId, event.terminalId);
    if (!terminal) {
      void resyncState();
      return;
    }

    terminal.status = event.status;
    if (event.shell !== undefined) terminal.shell = event.shell;
    if (event.cwd !== undefined) terminal.cwd = event.cwd;
    if (typeof event.shellIntegrationActive === 'boolean') {
      terminal.shellIntegrationActive = event.shellIntegrationActive;
    }
    if (event.agent !== undefined) terminal.agent = event.agent;
    if (typeof event.agentRunning === 'boolean') terminal.agentRunning = event.agentRunning;
    const prevAgentState = terminal.agentState;
    if (event.agentState !== undefined) terminal.agentState = event.agentState;
    if (event.agentStateReason !== undefined) terminal.agentStateReason = event.agentStateReason;
    if (event.lastCommand !== undefined) terminal.lastCommand = event.lastCommand;
    if (event.lastExitCode !== undefined) {
      terminal.lastExitCode = event.lastExitCode;
    } else if (event.status === 'running') {
      terminal.lastExitCode = undefined;
    }
    lastStateSignature = snapshotSignature(snapshot);
    updateWaitingHeaderAndAlerts(snapshot);
    if (prevAgentState !== terminal.agentState) {
      render();
      return;
    }

    const handles = terminalDom.get(terminal.id);
    if (handles) {
      handles.statusPill.className = 'badge ' + formatStatusClass(terminal.status);
      handles.statusPill.textContent = formatStatusLabel(terminal.status);
      renderCompactCmdRow(handles.cmdRow, handles.cmdTextEl, handles.exitBadgeEl, terminal);
      updateTerminalOutputDom(handles, terminal, getPrefs(terminal.id));
    }
    if (activeModal && activeModal.terminalId === terminal.id) {
      syncActiveModal();
    }
  }

  async function probeAuthAndScheduleReconnect() {
    if (sessionExpired) return;
    try {
      const res = await fetch(buildApiUrl('api/state'), { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        stopAllNetwork(EXPIRED_MSG);
        return;
      }
      if (res.ok) {
        const next = await res.json();
        const sig = snapshotSignature(next);
        sessionBannerEl.hidden = true;
        setConnectionState('conn-live', 'Live');
        if (!snapshot || sig !== lastStateSignature) {
          snapshot = next;
          lastStateSignature = sig;
          render();
        }
      }
    } catch {
      // Transient network outage; fall through to backoff reconnect
    }

    if (sessionExpired) return;
    const delayMs = BACKOFF_MS[Math.min(retryAttempt, BACKOFF_MS.length - 1)];
    retryAttempt += 1;
    if (!snapshot) {
      setConnectionState('conn-reconnecting', 'Reconnecting');
    }
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      connectStream();
    }, delayMs);
  }

  function connectStream() {
    if (sessionExpired) return;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    if (!token) {
      stopAllNetwork(EXPIRED_MSG);
      return;
    }

    if (!snapshot) {
      setConnectionState('conn-reconnecting', 'Connecting');
    }

    const es = new EventSource(buildApiUrl('api/stream'));
    eventSource = es;

    es.addEventListener('open', () => {
      retryAttempt = 0;
      sessionBannerEl.hidden = true;
      setConnectionState('conn-live', 'Live');
      if (!snapshot) void resyncState();
    });

    es.addEventListener('snapshot', (ev) => {
      lastSseEventAt = Date.now();
      retryAttempt = 0;
      sessionBannerEl.hidden = true;
      setConnectionState('conn-live', 'Live');
      try {
        const next = JSON.parse(ev.data);
        snapshot = next;
        lastStateSignature = snapshotSignature(next);
        render();
      } catch {
        // Ignore malformed frame
      }
    });

    es.addEventListener('terminal-output', (ev) => {
      lastSseEventAt = Date.now();
      try {
        handleTerminalOutput(JSON.parse(ev.data));
      } catch {
        // Ignore malformed frame
      }
    });

    es.addEventListener('terminal-status', (ev) => {
      lastSseEventAt = Date.now();
      try {
        handleTerminalStatus(JSON.parse(ev.data));
      } catch {
        // Ignore malformed frame
      }
    });

    es.addEventListener('error', () => {
      if (eventSource === es) {
        es.close();
        eventSource = null;
      }
      void probeAuthAndScheduleReconnect();
    });
  }

  // Interactive command & photo/file upload sending
  function clearPendingAttachment() {
    pendingAttachment = null;
    fsAttachWrapEl.hidden = true;
    fsAttachNameEl.textContent = '';
    fsFileInputEl.value = '';
  }

  async function sendComposerCommand() {
    if (!activeModal || sendingCommand || !isInteractiveSession()) return;
    const text = fsInputEl.value;
    sendingCommand = true;
    fsSendBtnEl.disabled = true;

    let res;
    if (pendingAttachment) {
      res = await postAction('api/terminal/upload', {
        projectId: activeModal.projectId,
        terminalId: activeModal.terminalId,
        fileName: pendingAttachment.name,
        mimeType: pendingAttachment.mimeType,
        base64: pendingAttachment.base64,
        prompt: text,
        submit: true
      });
    } else {
      res = await postAction('api/terminal/input', {
        projectId: activeModal.projectId,
        terminalId: activeModal.terminalId,
        text,
        submit: true
      });
    }

    sendingCommand = false;
    fsSendBtnEl.disabled = false;
    if (res.ok) {
      const hadAttachment = Boolean(pendingAttachment);
      clearPendingAttachment();
      if (text.trim()) {
        if (cmdHistory[cmdHistory.length - 1] !== text) {
          cmdHistory.push(text);
          if (cmdHistory.length > 50) cmdHistory.shift();
        }
        historyIndex = cmdHistory.length;
      }
      fsInputEl.value = '';
      const prefs = getPrefs(activeModal.terminalId);
      prefs.autoScroll = true;
      fsScrollEl.classList.add('on');
      fsJumpLatestEl.hidden = true;
      showToast(hadAttachment ? 'Uploaded & sent path to terminal' : (text.trim() ? 'Sent command' : 'Sent Enter'));
    }
  }

  // Git Diff, Commit/PR & Parallel Worktree modal logic
  function populateTerminalSelect(selectEl, projectId) {
    selectEl.textContent = '';
    const proj = snapshot && Array.isArray(snapshot.projects)
      ? snapshot.projects.find((p) => p.id === projectId)
      : null;
    const live = proj ? (proj.terminals || []).filter((t) => t.status !== 'unavailable') : [];
    if (live.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No open terminal in this project';
      selectEl.appendChild(opt);
      return;
    }
    for (const t of live) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name + (t.agent ? ' (' + t.agent + ')' : '');
      selectEl.appendChild(opt);
    }
  }

  function setGitTab(tab) {
    if (!activeGitModal) return;
    activeGitModal.tab = tab;
    gitTabDiffEl.classList.toggle('active', tab === 'diff');
    gitTabPrEl.classList.toggle('active', tab === 'pr');
    gitTabWtEl.classList.toggle('active', tab === 'wt');
    gitPaneDiffEl.hidden = tab !== 'diff';
    gitPanePrEl.hidden = tab !== 'pr';
    gitPaneWtEl.hidden = tab !== 'wt';
    if (tab === 'diff') void loadGitDiff();
    if (tab === 'pr') void loadGitPr();
  }

  function openGitModal(projectId, initialTab) {
    const proj = snapshot && Array.isArray(snapshot.projects)
      ? snapshot.projects.find((p) => p.id === projectId)
      : null;
    if (!proj) return;
    activeGitModal = { projectId, tab: initialTab || 'diff', selectedFile: null, selectedLine: null };
    gitDotEl.style.backgroundColor = resolveProjectColor(proj.color);
    gitModalTitleEl.textContent = proj.name + ' · Git';
    gitModalSubEl.textContent = proj.branch ? ('Branch: ' + proj.branch) : proj.path;
    const interactive = isInteractiveSession();
    gitTabWtEl.hidden = !interactive;
    prCommitCardEl.hidden = !interactive;
    populateTerminalSelect(diffTargetTerminalEl, projectId);
    populateTerminalSelect(prTargetTerminalEl, projectId);
    gitModalEl.hidden = false;
    document.body.classList.add('modal-open');
    setGitTab(activeGitModal.tab);
    gitCloseEl.focus();
  }

  function closeGitModal() {
    activeGitModal = null;
    gitModalEl.hidden = true;
    if (!activeModal) document.body.classList.remove('modal-open');
  }

  async function loadGitDiff() {
    if (!activeGitModal) return;
    const projectId = activeGitModal.projectId;
    diffSummaryTextEl.textContent = 'Loading changes…';
    diffFilesEl.textContent = '';
    diffDetailWrapEl.hidden = true;
    diffCommentBoxEl.hidden = true;
    try {
      const res = await fetch(buildApiUrl('api/git/diff?projectId=' + encodeURIComponent(projectId)), { cache: 'no-store' });
      if (!res.ok) {
        diffSummaryTextEl.textContent = 'Failed to load diff (' + res.status + ')';
        return;
      }
      const data = await res.json();
      if (!data.isGitRepo) {
        diffSummaryTextEl.textContent = 'This folder is not a Git repository.';
        return;
      }
      const files = Array.isArray(data.files) ? data.files : [];
      diffSummaryTextEl.textContent = files.length === 0
        ? 'Working tree clean (no changes)'
        : (files.length + ' changed file(s) · +' + data.totalInsertions + ' -' + data.totalDeletions);
      for (const f of files) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'diff-file-row';
        const left = document.createElement('div');
        left.className = 'diff-file-left';
        const st = document.createElement('span');
        st.className = 'diff-status-char';
        st.textContent = f.status;
        const fp = document.createElement('span');
        fp.className = 'diff-file-path';
        fp.textContent = f.path;
        left.appendChild(st);
        left.appendChild(fp);

        const stat = document.createElement('span');
        stat.className = 'diff-stat';
        const add = document.createElement('span');
        add.className = 'diff-stat-add';
        add.textContent = '+' + f.insertions;
        const del = document.createElement('span');
        del.className = 'diff-stat-del';
        del.textContent = '-' + f.deletions;
        stat.appendChild(add);
        stat.appendChild(del);

        row.appendChild(left);
        row.appendChild(stat);
        row.addEventListener('click', () => {
          for (const el of diffFilesEl.querySelectorAll('.diff-file-row')) el.classList.remove('selected');
          row.classList.add('selected');
          void loadFileDiff(projectId, f.path);
        });
        diffFilesEl.appendChild(row);
      }
    } catch {
      diffSummaryTextEl.textContent = 'Network error loading diff.';
    }
  }

  async function loadFileDiff(projectId, filePath) {
    if (!activeGitModal) return;
    activeGitModal.selectedFile = filePath;
    activeGitModal.selectedLine = null;
    diffDetailWrapEl.hidden = false;
    diffSelectedFileEl.textContent = filePath;
    diffViewerEl.textContent = 'Loading file diff…';
    if (isInteractiveSession()) {
      populateTerminalSelect(diffTargetTerminalEl, projectId);
      diffCommentHeadingEl.textContent = 'Comment on ' + filePath;
      diffCommentBoxEl.hidden = false;
    }
    try {
      const url = 'api/git/file-diff?projectId=' + encodeURIComponent(projectId) + '&file=' + encodeURIComponent(filePath);
      const res = await fetch(buildApiUrl(url), { cache: 'no-store' });
      if (!res.ok) {
        diffViewerEl.textContent = 'Failed to load diff.';
        return;
      }
      const detail = await res.json();
      const lines = (detail.diff || '').split('\\n');
      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const span = document.createElement('span');
        let cls = 'diff-line';
        if (line.startsWith('@@')) cls += ' hunk';
        else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
        else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
        span.className = cls;
        span.textContent = line || ' ';
        span.addEventListener('click', () => {
          for (const el of diffViewerEl.querySelectorAll('.selected-line')) el.classList.remove('selected-line');
          span.classList.add('selected-line');
          activeGitModal.selectedLine = line;
          diffCommentHeadingEl.textContent = 'Comment on ' + filePath + ' (selected line)';
        });
        frag.appendChild(span);
      }
      diffViewerEl.textContent = '';
      diffViewerEl.appendChild(frag);
    } catch {
      diffViewerEl.textContent = 'Error loading diff.';
    }
  }

  async function loadGitPr() {
    if (!activeGitModal) return;
    const projectId = activeGitModal.projectId;
    prStatusBodyEl.textContent = 'Loading PR & CI status…';
    prChecksListEl.textContent = '';
    prCommentsListEl.textContent = '';
    prStateBadgeEl.hidden = true;
    prFixRowEl.hidden = true;
    prCreateCardEl.hidden = true;
    try {
      const res = await fetch(buildApiUrl('api/git/pr?projectId=' + encodeURIComponent(projectId)), { cache: 'no-store' });
      if (!res.ok) {
        prStatusBodyEl.textContent = 'Unable to load PR status.';
        return;
      }
      const pr = await res.json();
      const interactive = isInteractiveSession();
      if (!pr.ghAvailable) {
        prStatusHeadingEl.textContent = 'GitHub CLI (gh) not installed';
        prStatusBodyEl.textContent = pr.error || 'Install gh CLI (brew install gh) for PR & CI integration.';
        return;
      }
      if (!pr.hasPr) {
        prStatusHeadingEl.textContent = 'No open Pull Request';
        prStatusBodyEl.textContent = pr.branch ? ('Branch: ' + pr.branch) : (pr.error || 'Ready to open a PR.');
        prCreateCardEl.hidden = !interactive;
        if (pr.branch && !prTitleInputEl.value) prTitleInputEl.value = pr.branch;
        return;
      }

      prStatusHeadingEl.textContent = 'PR #' + (pr.number || '') + ': ' + (pr.title || '');
      prStateBadgeEl.hidden = false;
      prStateBadgeEl.textContent = pr.state || 'OPEN';
      prStateBadgeEl.className = 'badge ' + (pr.state === 'OPEN' ? 'status-open' : 'badge-readonly');
      prStatusBodyEl.textContent = pr.url || '';

      const checks = Array.isArray(pr.checks) ? pr.checks : [];
      let failingCount = 0;
      for (const c of checks) {
        const pill = document.createElement('span');
        const icon = c.status === 'pass' ? '✓ ' : (c.status === 'fail' ? '✗ ' : '⏳ ');
        pill.className = 'badge ' + (c.status === 'pass' ? 'exit-ok' : (c.status === 'fail' ? 'exit-err' : 'conn-reconnecting'));
        pill.textContent = icon + c.name;
        if (c.status === 'fail') failingCount++;
        prChecksListEl.appendChild(pill);
      }

      const comments = Array.isArray(pr.comments) ? pr.comments : [];
      for (const cm of comments.slice(-4)) {
        const box = document.createElement('div');
        box.className = 'pr-comment-item';
        box.textContent = '@' + cm.author + ': ' + cm.body;
        prCommentsListEl.appendChild(box);
      }

      if (interactive && (failingCount > 0 || comments.length > 0)) {
        populateTerminalSelect(prTargetTerminalEl, projectId);
        prFixRowEl.hidden = false;
      }
    } catch {
      prStatusBodyEl.textContent = 'Network error loading PR status.';
    }
  }

  // Event listeners
  waitingPillEl.addEventListener('click', () => {
    const pid = waitingPillEl.dataset.projectId;
    const tid = waitingPillEl.dataset.terminalId;
    if (pid && tid) openTerminalModal(pid, tid);
  });

  alertsToggleEl.addEventListener('click', () => {
    alertsEnabled = !alertsEnabled;
    alertsToggleEl.classList.toggle('on', alertsEnabled);
    alertsToggleEl.textContent = alertsEnabled ? '🔔' : '🔕';
    safeStorageSet('orcal.remote.alerts', alertsEnabled ? 'on' : 'off');
    showToast(alertsEnabled ? 'Agent alerts enabled' : 'Agent alerts muted');
  });

  fsUploadBtnEl.addEventListener('click', () => {
    fsFileInputEl.click();
  });

  fsAttachClearEl.addEventListener('click', () => {
    clearPendingAttachment();
  });

  fsFileInputEl.addEventListener('change', () => {
    const file = fsFileInputEl.files && fsFileInputEl.files[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      showToast('File too large (max 8 MB)');
      fsFileInputEl.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const base64 = comma >= 0 ? result.slice(comma + 1) : '';
      if (!base64) {
        showToast('Could not read file');
        return;
      }
      pendingAttachment = {
        name: file.name || 'photo.png',
        mimeType: file.type || 'application/octet-stream',
        base64
      };
      const kb = Math.max(1, Math.round(file.size / 1024));
      fsAttachNameEl.textContent = '📎 ' + pendingAttachment.name + ' (' + kb + ' KB)';
      fsAttachWrapEl.hidden = false;
      fsInputEl.focus();
    };
    reader.readAsDataURL(file);
  });

  gitCloseEl.addEventListener('click', () => closeGitModal());
  gitRefreshEl.addEventListener('click', () => {
    if (!activeGitModal) return;
    if (activeGitModal.tab === 'diff') void loadGitDiff();
    else if (activeGitModal.tab === 'pr') void loadGitPr();
  });
  gitTabDiffEl.addEventListener('click', () => setGitTab('diff'));
  gitTabPrEl.addEventListener('click', () => setGitTab('pr'));
  gitTabWtEl.addEventListener('click', () => setGitTab('wt'));

  diffCommentSendEl.addEventListener('click', async () => {
    if (!activeGitModal || !activeGitModal.selectedFile) return;
    const terminalId = diffTargetTerminalEl.value;
    const comment = diffCommentInputEl.value.trim();
    if (!terminalId) { showToast('Open a terminal in this project first'); return; }
    if (!comment) { showToast('Type a review comment first'); return; }
    diffCommentSendEl.disabled = true;
    const res = await postAction('api/terminal/comment', {
      projectId: activeGitModal.projectId,
      terminalId,
      filePath: activeGitModal.selectedFile,
      comment,
      snippet: activeGitModal.selectedLine || undefined
    });
    diffCommentSendEl.disabled = false;
    if (res.ok) {
      diffCommentInputEl.value = '';
      showToast('Sent diff comment to agent');
    }
  });

  const handleCommit = async (push) => {
    if (!activeGitModal) return;
    const message = prCommitMsgEl.value.trim();
    if (!message) { showToast('Enter a commit message'); return; }
    prCommitBtnEl.disabled = true;
    prCommitPushBtnEl.disabled = true;
    const res = await postAction('api/git/commit', {
      projectId: activeGitModal.projectId,
      message,
      push
    });
    prCommitBtnEl.disabled = false;
    prCommitPushBtnEl.disabled = false;
    if (res.ok) {
      prCommitMsgEl.value = '';
      showToast(res.data?.message || (push ? 'Committed & pushed!' : 'Committed!'));
      void loadGitPr();
    }
  };
  prCommitBtnEl.addEventListener('click', () => { void handleCommit(false); });
  prCommitPushBtnEl.addEventListener('click', () => { void handleCommit(true); });

  const handleCreatePr = async (draft) => {
    if (!activeGitModal) return;
    const title = prTitleInputEl.value.trim();
    if (!title) { showToast('Enter a PR title'); return; }
    prCreateBtnEl.disabled = true;
    prCreateDraftBtnEl.disabled = true;
    const res = await postAction('api/git/pr/create', {
      projectId: activeGitModal.projectId,
      title,
      body: prBodyInputEl.value.trim(),
      draft
    });
    prCreateBtnEl.disabled = false;
    prCreateDraftBtnEl.disabled = false;
    if (res.ok) {
      showToast('Pull Request created!');
      void loadGitPr();
    }
  };
  prCreateBtnEl.addEventListener('click', () => { void handleCreatePr(false); });
  prCreateDraftBtnEl.addEventListener('click', () => { void handleCreatePr(true); });

  prFixCiBtnEl.addEventListener('click', async () => {
    if (!activeGitModal) return;
    const terminalId = prTargetTerminalEl.value;
    if (!terminalId) { showToast('Open a terminal in this project first'); return; }
    prFixCiBtnEl.disabled = true;
    const res = await postAction('api/git/pr/fix-ci', {
      projectId: activeGitModal.projectId,
      terminalId
    });
    prFixCiBtnEl.disabled = false;
    if (res.ok) showToast('Sent PR/CI feedback to agent');
  });

  wtCreateBtnEl.addEventListener('click', async () => {
    if (!activeGitModal) return;
    const branchName = wtBranchInputEl.value.trim();
    if (!branchName) { showToast('Enter a branch name'); return; }
    const agent = wtAgentSelectEl.value || undefined;
    wtCreateBtnEl.disabled = true;
    const res = await postAction('api/project/worktree', {
      projectId: activeGitModal.projectId,
      branchName,
      agent
    });
    wtCreateBtnEl.disabled = false;
    if (res.ok) {
      wtBranchInputEl.value = '';
      showToast(res.data?.message || 'Created worktree!');
      closeGitModal();
    }
  });

  themeToggleEl.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    applyPageTheme(next);
    applyTerminalTheme(next);
  });

  filterInputEl.addEventListener('input', () => {
    searchQuery = filterInputEl.value.trim();
    render();
  });

  filterAllEl.addEventListener('click', () => {
    onlyWithTerminals = false;
    filterAllEl.classList.add('active');
    filterWithTermsEl.classList.remove('active');
    render();
  });

  filterWithTermsEl.addEventListener('click', () => {
    onlyWithTerminals = true;
    filterWithTermsEl.classList.add('active');
    filterAllEl.classList.remove('active');
    render();
  });

  fsCloseEl.addEventListener('click', () => closeTerminalModal());

  fsWrapEl.addEventListener('click', () => {
    if (!activeModal) return;
    const prefs = getPrefs(activeModal.terminalId);
    prefs.wrap = !prefs.wrap;
    syncActiveModal();
    const handles = terminalDom.get(activeModal.terminalId);
    const term = findTerminal(activeModal.projectId, activeModal.terminalId);
    if (handles && term) updateTerminalOutputDom(handles, term, prefs);
  });

  fsFontDownEl.addEventListener('click', () => applyFontSize(termFontSize - 1));
  fsFontUpEl.addEventListener('click', () => applyFontSize(termFontSize + 1));

  fsTermThemeEl.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-term-theme');
    applyTerminalTheme(cur === 'dark' ? 'light' : 'dark');
  });

  fsScrollEl.addEventListener('click', () => {
    if (!activeModal) return;
    const prefs = getPrefs(activeModal.terminalId);
    prefs.autoScroll = !prefs.autoScroll;
    syncActiveModal();
  });

  fsJumpLatestEl.addEventListener('click', () => {
    if (!activeModal) return;
    const prefs = getPrefs(activeModal.terminalId);
    prefs.autoScroll = true;
    fsScrollEl.classList.add('on');
    fsPreEl.scrollTop = fsPreEl.scrollHeight;
    fsJumpLatestEl.hidden = true;
  });

  fsPreEl.addEventListener('scroll', () => {
    if (!activeModal || fsPreEl.hidden) return;
    const distanceFromBottom = fsPreEl.scrollHeight - fsPreEl.scrollTop - fsPreEl.clientHeight;
    const prefs = getPrefs(activeModal.terminalId);
    if (distanceFromBottom > 36) {
      if (prefs.autoScroll) {
        prefs.autoScroll = false;
        fsScrollEl.classList.remove('on');
      }
      fsJumpLatestEl.hidden = false;
    } else if (distanceFromBottom < 12) {
      if (!prefs.autoScroll) {
        prefs.autoScroll = true;
        fsScrollEl.classList.add('on');
      }
      fsJumpLatestEl.hidden = true;
    }
  });

  fsCopyEl.addEventListener('click', async () => {
    if (!activeModal) return;
    const term = findTerminal(activeModal.projectId, activeModal.terminalId);
    const text = term && Array.isArray(term.outputLines) ? term.outputLines.join('\\n') : '';
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        fsCopyEl.textContent = 'Copied!';
        showToast('Copied terminal output');
        if (copyResetTimer !== null) window.clearTimeout(copyResetTimer);
        copyResetTimer = window.setTimeout(() => {
          fsCopyEl.textContent = 'Copy';
        }, 1400);
      }
    } catch {
      // Clipboard API may be unavailable on non-HTTPS LAN origins
    }
  });

  fsResumeAgentEl.addEventListener('click', async () => {
    if (!activeModal || !isInteractiveSession()) return;
    fsResumeAgentEl.disabled = true;
    const res = await postAction('api/terminal/resume', {
      projectId: activeModal.projectId,
      terminalId: activeModal.terminalId
    });
    fsResumeAgentEl.disabled = false;
    if (res.ok) showToast('Resuming AI agent session…');
  });

  fsReopenBtnEl.addEventListener('click', async () => {
    if (!activeModal || !isInteractiveSession()) return;
    fsReopenBtnEl.disabled = true;
    const res = await postAction('api/terminal/focus', {
      projectId: activeModal.projectId,
      terminalId: activeModal.terminalId
    });
    fsReopenBtnEl.disabled = false;
    if (res.ok) showToast('Reopened terminal in VS Code');
  });

  fsQuickKeysEl.addEventListener('click', async (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-key]') : null;
    if (!btn || !activeModal || !isInteractiveSession()) return;
    const key = btn.getAttribute('data-key');
    if (!key) return;
    btn.disabled = true;
    const res = await postAction('api/terminal/key', {
      projectId: activeModal.projectId,
      terminalId: activeModal.terminalId,
      key
    });
    btn.disabled = false;
    if (res.ok) showToast('Sent ' + btn.textContent.trim());
  });

  fsSendBtnEl.addEventListener('click', () => { void sendComposerCommand(); });

  fsInputEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      void sendComposerCommand();
    } else if (ev.key === 'ArrowUp' && cmdHistory.length > 0) {
      ev.preventDefault();
      historyIndex = Math.max(0, historyIndex - 1);
      fsInputEl.value = cmdHistory[historyIndex] || '';
    } else if (ev.key === 'ArrowDown' && cmdHistory.length > 0) {
      ev.preventDefault();
      historyIndex = Math.min(cmdHistory.length, historyIndex + 1);
      fsInputEl.value = cmdHistory[historyIndex] || '';
    }
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && activeModal && document.activeElement !== fsInputEl) {
      closeTerminalModal();
    }
  });

  // Keep mobile modal height synced when iOS/Android virtual keyboard opens
  if (window.visualViewport) {
    const syncViewportHeight = () => {
      if (activeModal && window.visualViewport) {
        terminalModalEl.style.height = window.visualViewport.height + 'px';
        scrollAutoScrollTerminalsToBottom();
      } else {
        terminalModalEl.style.height = '';
      }
    };
    window.visualViewport.addEventListener('resize', syncViewportHeight);
  }

  window.addEventListener('online', () => {
    if (!sessionExpired && !eventSource) {
      retryAttempt = 0;
      connectStream();
    }
  });

  window.addEventListener('offline', () => {
    if (!sessionExpired) {
      setConnectionState('conn-offline', 'Offline');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !sessionExpired) {
      void resyncState();
    }
  });

  // Initial HTTP state fetch + SSE stream + Cloudflare-proxy-safe fallback polling
  void resyncState();
  connectStream();
  pollTimer = window.setInterval(() => {
    if (sessionExpired || document.visibilityState === 'hidden') return;
    if (!snapshot || Date.now() - lastSseEventAt > 3000) {
      void resyncState();
    }
  }, FALLBACK_POLL_MS);
})();
</script>
</body>
</html>`;
}
