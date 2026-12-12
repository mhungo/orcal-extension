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
 * Renders the self-contained, read-only mobile Web UI for Orcal Remote Connect.
 *
 * Zero runtime `vscode` imports and zero external network assets so it works on
 * isolated LANs and in standalone Node unit tests.
 */
export function renderRemotePage(options: RemotePageOptions = {}): string {
  const title = escapeHtml(options.title ?? 'Orcal Remote');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>${title}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }

  :root {
    color-scheme: light dark;
    --bg: #f1f5f9;
    --surface: #ffffff;
    --surface-header: rgba(255, 255, 255, 0.9);
    --surface-alt: #f8fafc;
    --surface-hover: #f1f5f9;
    --surface-term: #0b1120;
    --term-fg: #e2e8f0;
    --term-muted: #94a3b8;
    --fg: #0f172a;
    --muted: #64748b;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --accent: #0284c7;
    --accent-soft: #e0f2fe;
    --ok: #15803d;
    --ok-soft: #dcfce7;
    --warn: #b45309;
    --warn-soft: #fef3c7;
    --err: #b91c1c;
    --err-soft: #fee2e2;
    --running: #0284c7;
    --running-soft: #e0f2fe;
    --pin: #d97706;
    --shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #090d16;
      --surface: #111827;
      --surface-header: rgba(17, 24, 39, 0.9);
      --surface-alt: #161f30;
      --surface-hover: #1d283d;
      --surface-term: #060a13;
      --term-fg: #e5edf7;
      --term-muted: #8b9bb4;
      --fg: #f1f5f9;
      --muted: #94a3b8;
      --border: #1f2a3d;
      --border-strong: #2d3c56;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --ok: #4ade80;
      --ok-soft: rgba(74, 222, 128, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.15);
      --running: #38bdf8;
      --running-soft: rgba(56, 189, 248, 0.16);
      --pin: #fbbf24;
      --shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
    }
  }

  html, body {
    margin: 0;
    padding: 0;
    max-width: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 13.5px;
    line-height: 1.4;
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

  .header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--surface-header);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 8px 10px;
  }

  .header-inner {
    max-width: 960px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 7px;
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
    gap: 7px;
    min-width: 0;
  }

  .brand-mark {
    width: 8px;
    height: 8px;
    border-radius: 3px;
    background: var(--accent);
    flex: 0 0 auto;
  }

  .brand-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.015em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .header-badges {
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
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    border: 1px solid transparent;
    white-space: nowrap;
    max-width: 100%;
  }

  .badge-readonly {
    background: var(--surface-alt);
    color: var(--muted);
    border-color: var(--border);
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
  }

  .conn-live .conn-dot {
    animation: orcal-pulse 2s ease-in-out infinite;
  }

  @keyframes orcal-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }

  .conn-reconnecting {
    background: var(--warn-soft);
    color: var(--warn);
  }

  .conn-expired, .conn-offline {
    background: var(--err-soft);
    color: var(--err);
  }

  .filter-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .filter-input {
    flex: 1 1 0%;
    min-width: 0;
    padding: 5px 9px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-alt);
    color: var(--fg);
    font-size: 12.5px;
  }

  .filter-input:focus-visible,
  .filter-btn:focus-visible,
  .term-btn:focus-visible,
  .terminal-card:focus-visible,
  .fs-back:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .filter-toggle {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    background: var(--surface-alt);
    flex: 0 0 auto;
  }

  .filter-btn {
    border: 0;
    background: transparent;
    padding: 5px 8px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    cursor: pointer;
    white-space: nowrap;
  }

  .filter-btn.active {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .main {
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 960px;
    margin: 0 auto;
    min-width: 0;
  }

  #projects-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .banner {
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }

  .banner-error {
    background: var(--err-soft);
    color: var(--err);
    border-color: transparent;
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
    border-color: transparent;
  }

  .project-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 10px 11px;
    box-shadow: var(--shadow);
    min-width: 0;
  }

  .project-card.is-active {
    border-left: 3px solid var(--accent);
  }

  .project-head {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .project-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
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

  .color-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: 0 0 auto;
    border: 1px solid rgba(128, 128, 128, 0.25);
  }

  .project-name {
    font-size: 14px;
    font-weight: 700;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .pin-star {
    color: var(--pin);
    font-size: 12.5px;
    line-height: 1;
    flex: 0 0 auto;
  }

  .badge-active {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .badge-branch {
    background: var(--surface-alt);
    color: var(--muted);
    border-color: var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10.5px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .project-summary {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    white-space: nowrap;
    flex: 0 0 auto;
  }

  .project-path {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .terminals-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
    min-width: 0;
  }

  .terminal-card {
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px 9px;
    min-width: 0;
    cursor: pointer;
    transition: border-color 120ms ease, background-color 120ms ease;
  }

  .terminal-card:hover {
    border-color: var(--border-strong);
    background: var(--surface-hover);
  }

  .terminal-card:active {
    border-color: var(--accent);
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
    font-weight: 600;
    font-size: 13px;
    overflow-wrap: anywhere;
    min-width: 0;
  }

  .status-running {
    background: var(--running-soft);
    color: var(--running);
  }

  .status-open {
    background: var(--ok-soft);
    color: var(--ok);
  }

  .status-unavailable {
    background: var(--surface);
    color: var(--muted);
    border-color: var(--border);
  }

  .terminal-expand-pill {
    flex: 0 0 auto;
    padding: 2px 7px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    white-space: nowrap;
  }

  .terminal-card:hover .terminal-expand-pill {
    color: var(--accent);
    border-color: var(--accent);
  }

  .terminal-cmd-line {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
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
    margin-top: 6px;
    min-width: 0;
  }

  .terminal-pre {
    margin: 0;
    padding: 8px 9px;
    border-radius: 8px;
    background: var(--surface-term);
    color: var(--term-fg);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.4;
    max-height: 148px;
    overflow-y: auto;
    overflow-x: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    max-width: 100%;
  }

  .terminal-pre.nowrap {
    white-space: pre;
    overflow-x: auto;
    overflow-wrap: normal;
    word-break: normal;
  }

  .terminal-hint {
    padding: 8px 9px;
    border-radius: 8px;
    background: var(--surface-term);
    color: var(--term-muted);
    font-size: 11.5px;
    font-style: italic;
    overflow-wrap: anywhere;
  }

  .term-btn {
    padding: 3px 8px;
    font-size: 11px;
    font-weight: 600;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    cursor: pointer;
    white-space: nowrap;
  }

  .term-btn.on {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: transparent;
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
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--surface-alt);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    max-width: 100%;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .exit-ok {
    background: var(--ok-soft);
    color: var(--ok);
    border-color: transparent;
  }

  .exit-err {
    background: var(--err-soft);
    color: var(--err);
    border-color: transparent;
  }

  .badge-agent {
    background: var(--accent-soft);
    color: var(--accent);
    text-transform: lowercase;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  .empty-state {
    text-align: center;
    padding: 22px 14px;
    border-radius: 12px;
    border: 1px dashed var(--border);
    background: var(--surface);
    color: var(--muted);
    font-size: 13px;
    overflow-wrap: anywhere;
  }

  .footer-note {
    text-align: center;
    color: var(--muted);
    font-size: 11px;
    padding: 2px 8px 14px;
    overflow-wrap: anywhere;
  }

  /* Full-screen terminal detail overlay */
  .terminal-modal {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--surface-term);
    color: var(--term-fg);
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
    padding: 8px 10px;
    background: var(--surface);
    color: var(--fg);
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
    background: var(--surface-alt);
    color: var(--fg);
    border-radius: 8px;
    padding: 5px 9px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    flex: 0 0 auto;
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

  .fs-toolbar {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 7px 10px;
    background: var(--surface-alt);
    color: var(--fg);
    border-bottom: 1px solid var(--border);
    flex: 0 0 auto;
    min-width: 0;
  }

  .fs-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .fs-body {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 8px 10px;
    overflow: hidden;
  }

  .fs-pre {
    flex: 1 1 auto;
    min-height: 0;
    max-height: none;
    height: 100%;
    padding: 4px 2px;
    border-radius: 0;
    font-size: 12px;
    line-height: 1.45;
  }
</style>
</head>
<body>
<header class="header">
  <div class="header-inner">
    <div class="header-top">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"></span>
        <h1 class="brand-title">Orcal Remote</h1>
      </div>
      <div class="header-badges">
        <span id="conn-pill" class="badge conn-reconnecting" role="status" aria-live="polite">
          <span class="conn-dot" aria-hidden="true"></span>
          <span id="conn-label">Reconnecting</span>
        </span>
        <span id="readonly-badge" class="badge badge-readonly">Read-Only</span>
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
  <div id="footer-note" class="footer-note">Read-only mobile monitor · Tap a terminal to open full screen</div>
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
    <span id="fs-status" class="badge status-open">Open</span>
  </header>
  <div class="fs-toolbar">
    <div class="fs-controls">
      <button id="fs-wrap" class="term-btn" type="button">Wrap</button>
      <button id="fs-scroll" class="term-btn" type="button">Auto-scroll</button>
      <button id="fs-bottom" class="term-btn" type="button">↓ Bottom</button>
      <button id="fs-copy" class="term-btn" type="button">Copy</button>
    </div>
    <div id="fs-meta" class="terminal-meta" hidden></div>
  </div>
  <div class="fs-body">
    <div id="fs-hint" class="terminal-hint" hidden></div>
    <pre id="fs-pre" class="terminal-pre fs-pre"></pre>
  </div>
</section>

<script>
(() => {
  'use strict';

  const PROJECT_COLORS = {
    Sky: '#0284c7',
    Violet: '#7c3aed',
    Mint: '#16a34a',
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
    'terminal.ansiCyan': '#06b6d4',
    'terminal.ansiMagenta': '#d946ef',
    'terminal.ansiGreen': '#22c55e',
    'terminal.ansiYellow': '#eab308',
    'terminal.ansiBlue': '#3b82f6',
    'terminal.ansiRed': '#ef4444'
  };

  const MAX_CLIENT_LINES = 500;
  const MAX_CLIENT_CHARS = 200000;
  const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
  const EXPIRED_MSG = 'Session expired / unauthorized — scan the new QR code in VS Code';
  const FALLBACK_POLL_MS = 1500;

  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';

  const connPillEl = document.getElementById('conn-pill');
  const connLabelEl = document.getElementById('conn-label');
  const sessionBannerEl = document.getElementById('session-banner');
  const trustBannerEl = document.getElementById('trust-banner');
  const hiddenActiveBannerEl = document.getElementById('hidden-active-banner');
  const projectsListEl = document.getElementById('projects-list');
  const emptyStateEl = document.getElementById('empty-state');
  const filterInputEl = document.getElementById('filter-input');
  const filterAllEl = document.getElementById('filter-all');
  const filterWithTermsEl = document.getElementById('filter-with-terms');

  const terminalModalEl = document.getElementById('terminal-modal');
  const fsCloseEl = document.getElementById('fs-close');
  const fsDotEl = document.getElementById('fs-dot');
  const fsTitleEl = document.getElementById('fs-title');
  const fsProjectEl = document.getElementById('fs-project');
  const fsStatusEl = document.getElementById('fs-status');
  const fsWrapEl = document.getElementById('fs-wrap');
  const fsScrollEl = document.getElementById('fs-scroll');
  const fsBottomEl = document.getElementById('fs-bottom');
  const fsCopyEl = document.getElementById('fs-copy');
  const fsMetaEl = document.getElementById('fs-meta');
  const fsHintEl = document.getElementById('fs-hint');
  const fsPreEl = document.getElementById('fs-pre');

  let snapshot = null;
  let searchQuery = '';
  let onlyWithTerminals = false;
  let eventSource = null;
  let retryTimer = null;
  let pollTimer = null;
  let copyResetTimer = null;
  let retryAttempt = 0;
  let sessionExpired = false;
  let resyncInFlight = false;
  let lastSseEventAt = 0;
  let lastStateSignature = '';
  let activeModal = null;

  // Per-terminal client UI preferences & DOM handles for fast incremental updates
  const uiPrefs = new Map();
  const terminalDom = new Map();

  function getPrefs(terminalId) {
    let prefs = uiPrefs.get(terminalId);
    if (!prefs) {
      prefs = { wrap: true, autoScroll: true };
      uiPrefs.set(terminalId, prefs);
    }
    return prefs;
  }

  function resolveProjectColor(color) {
    if (!color) return '#0284c7';
    if (PROJECT_COLORS[color]) return PROJECT_COLORS[color];
    if (/^#[0-9a-fA-F]{3,8}$/.test(color)) return color;
    return '#0284c7';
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

  function buildApiUrl(path) {
    return path + '?token=' + encodeURIComponent(token);
  }

  function findProjectAndTerminal(projectId, terminalId) {
    if (!snapshot || !Array.isArray(snapshot.projects)) return null;
    for (const project of snapshot.projects) {
      if (project.id === projectId && Array.isArray(project.terminals)) {
        for (const terminal of project.terminals) {
          if (terminal.id === terminalId) {
            return { project, terminal };
          }
        }
      }
    }
    for (const project of snapshot.projects) {
      if (Array.isArray(project.terminals)) {
        for (const terminal of project.terminals) {
          if (terminal.id === terminalId) {
            return { project, terminal };
          }
        }
      }
    }
    return null;
  }

  function findTerminal(projectId, terminalId) {
    const found = findProjectAndTerminal(projectId, terminalId);
    return found ? found.terminal : null;
  }

  function formatStatusLabel(status) {
    if (status === 'running') return 'Running';
    if (status === 'open') return 'Open';
    return 'Unavailable';
  }

  function formatStatusClass(status) {
    if (status === 'running') return 'status-running';
    if (status === 'open') return 'status-open';
    return 'status-unavailable';
  }

  function buildEmptyHint(terminal) {
    if (terminal.status === 'unavailable') {
      return 'Terminal session unavailable — reopen it in VS Code to resume live output.';
    }
    if (!terminal.shellIntegrationActive) {
      return 'Waiting for command output (VS Code shell integration inactive)…';
    }
    return 'No command output recorded yet.';
  }

  function formatProjectSummary(terminals) {
    if (!terminals || terminals.length === 0) return '0 terms';
    let running = 0;
    for (const t of terminals) {
      if (t.status === 'running') running++;
    }
    if (running > 0) {
      return running + ' running · ' + terminals.length + ' total';
    }
    return terminals.length === 1 ? '1 terminal' : terminals.length + ' terminals';
  }

  function projectMatchesFilter(project) {
    const terminals = Array.isArray(project.terminals) ? project.terminals : [];
    if (onlyWithTerminals && terminals.length === 0) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    if ((project.name || '').toLowerCase().includes(q)) return true;
    if ((project.path || '').toLowerCase().includes(q)) return true;
    if ((project.branch || '').toLowerCase().includes(q)) return true;
    if ((project.disambiguation || '').toLowerCase().includes(q)) return true;
    for (const t of terminals) {
      if ((t.name || '').toLowerCase().includes(q)) return true;
      if ((t.lastCommand || '').toLowerCase().includes(q)) return true;
    }
    return false;
  }

  function renderTerminalMetaChips(metaContainer, terminal) {
    metaContainer.textContent = '';
    if (terminal.shell) {
      const chip = document.createElement('span');
      chip.className = 'meta-chip';
      chip.textContent = 'shell: ' + terminal.shell;
      metaContainer.appendChild(chip);
    }
    if (terminal.cwd) {
      const chip = document.createElement('span');
      chip.className = 'meta-chip';
      chip.textContent = 'cwd: ' + terminal.cwd;
      metaContainer.appendChild(chip);
    }
    if (terminal.lastCommand) {
      const chip = document.createElement('span');
      chip.className = 'meta-chip';
      chip.textContent = '$ ' + terminal.lastCommand;
      metaContainer.appendChild(chip);
    }
    if (typeof terminal.lastExitCode === 'number') {
      const chip = document.createElement('span');
      chip.className = 'meta-chip ' + (terminal.lastExitCode === 0 ? 'exit-ok' : 'exit-err');
      chip.textContent = 'exit ' + terminal.lastExitCode;
      metaContainer.appendChild(chip);
    }
    metaContainer.hidden = metaContainer.childNodes.length === 0;
  }

  function renderCompactCmdRow(cmdRow, cmdTextEl, exitBadgeEl, terminal) {
    const hasCmd = Boolean(terminal.lastCommand);
    const hasExit = typeof terminal.lastExitCode === 'number';
    if (!hasCmd && !hasExit) {
      cmdRow.hidden = true;
      return;
    }
    cmdRow.hidden = false;
    cmdTextEl.textContent = hasCmd ? '$ ' + terminal.lastCommand : '';
    if (hasExit) {
      exitBadgeEl.hidden = false;
      exitBadgeEl.className = 'badge ' + (terminal.lastExitCode === 0 ? 'exit-ok' : 'exit-err');
      exitBadgeEl.textContent = 'exit ' + terminal.lastExitCode;
    } else {
      exitBadgeEl.hidden = true;
    }
  }

  function scrollAutoScrollTerminalsToBottom() {
    for (const [terminalId, handles] of terminalDom.entries()) {
      const prefs = getPrefs(terminalId);
      if (prefs.autoScroll && !handles.pre.hidden) {
        handles.pre.scrollTop = handles.pre.scrollHeight;
      }
    }
    if (activeModal) {
      const modalPrefs = getPrefs(activeModal.terminalId);
      if (modalPrefs.autoScroll && !fsPreEl.hidden) {
        fsPreEl.scrollTop = fsPreEl.scrollHeight;
      }
    }
  }

  function updateTerminalOutputDom(handles, terminal, prefs) {
    const lines = Array.isArray(terminal.outputLines) ? terminal.outputLines : [];
    if (lines.length === 0) {
      handles.pre.hidden = true;
      handles.pre.textContent = '';
      handles.hint.textContent = buildEmptyHint(terminal);
      handles.hint.hidden = false;
    } else {
      handles.hint.hidden = true;
      handles.pre.hidden = false;
      handles.pre.textContent = lines.join('\\n');
      if (prefs.autoScroll) {
        handles.pre.scrollTop = handles.pre.scrollHeight;
        window.requestAnimationFrame(() => {
          if (prefs.autoScroll && !handles.pre.hidden) {
            handles.pre.scrollTop = handles.pre.scrollHeight;
          }
        });
      }
    }
  }

  function syncActiveModal() {
    if (!activeModal || terminalModalEl.hidden) return;
    const found = findProjectAndTerminal(activeModal.projectId, activeModal.terminalId);
    if (!found) {
      closeTerminalModal();
      return;
    }
    const { project, terminal } = found;
    const prefs = getPrefs(terminal.id);

    fsDotEl.style.backgroundColor = resolveTerminalColor(terminal.color);
    fsTitleEl.textContent = terminal.name || 'Terminal';
    fsProjectEl.textContent = project.name || '';
    fsStatusEl.className = 'badge ' + formatStatusClass(terminal.status);
    fsStatusEl.textContent = formatStatusLabel(terminal.status);

    fsWrapEl.className = 'term-btn' + (prefs.wrap ? ' on' : '');
    fsWrapEl.setAttribute('aria-pressed', String(prefs.wrap));
    fsScrollEl.className = 'term-btn' + (prefs.autoScroll ? ' on' : '');
    fsScrollEl.setAttribute('aria-pressed', String(prefs.autoScroll));
    fsPreEl.className = 'terminal-pre fs-pre' + (prefs.wrap ? '' : ' nowrap');

    renderTerminalMetaChips(fsMetaEl, terminal);

    const lines = Array.isArray(terminal.outputLines) ? terminal.outputLines : [];
    if (lines.length === 0) {
      fsPreEl.hidden = true;
      fsPreEl.textContent = '';
      fsHintEl.textContent = buildEmptyHint(terminal);
      fsHintEl.hidden = false;
    } else {
      fsHintEl.hidden = true;
      fsPreEl.hidden = false;
      fsPreEl.textContent = lines.join('\\n');
      if (prefs.autoScroll) {
        fsPreEl.scrollTop = fsPreEl.scrollHeight;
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
    fsCloseEl.focus();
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

    if (snapshot.workspaceTrusted === false) {
      trustBannerEl.textContent = 'Workspace is in Restricted Mode (untrusted). Projects are visible in read-only mode; live terminals are disabled.';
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

      const terminals = Array.isArray(project.terminals) ? project.terminals : [];
      const summaryEl = document.createElement('span');
      summaryEl.className = 'project-summary';
      summaryEl.textContent = formatProjectSummary(terminals);

      titleRow.appendChild(titleLeft);
      titleRow.appendChild(summaryEl);
      head.appendChild(titleRow);

      if (project.path || project.disambiguation) {
        const pathEl = document.createElement('div');
        pathEl.className = 'project-path';
        pathEl.textContent = project.disambiguation
          ? project.disambiguation + (project.path ? ' · ' + project.path : '')
          : project.path;
        head.appendChild(pathEl);
      }

      card.appendChild(head);

      if (terminals.length > 0) {
        const list = document.createElement('div');
        list.className = 'terminals-list';

        for (const terminal of terminals) {
          const prefs = getPrefs(terminal.id);

          const termCard = document.createElement('article');
          termCard.className = 'terminal-card';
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

          if (terminal.active) {
            const tActive = document.createElement('span');
            tActive.className = 'badge badge-active';
            tActive.textContent = 'Focused';
            titleGroup.appendChild(tActive);
          }

          if (terminal.agent) {
            const agentPill = document.createElement('span');
            agentPill.className = 'badge badge-agent';
            agentPill.textContent = terminal.agent;
            titleGroup.appendChild(agentPill);
          }

          const statusPill = document.createElement('span');
          statusPill.className = 'badge ' + formatStatusClass(terminal.status);
          statusPill.textContent = formatStatusLabel(terminal.status);
          titleGroup.appendChild(statusPill);

          const expandPill = document.createElement('span');
          expandPill.className = 'terminal-expand-pill';
          expandPill.textContent = 'Full ↗';
          expandPill.setAttribute('aria-hidden', 'true');

          termHead.appendChild(titleGroup);
          termHead.appendChild(expandPill);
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

          const pre = document.createElement('pre');
          pre.className = 'terminal-pre' + (prefs.wrap ? '' : ' nowrap');

          body.appendChild(hint);
          body.appendChild(pre);
          termCard.appendChild(body);
          list.appendChild(termCard);

          const handles = { statusPill, cmdRow, cmdTextEl, exitBadgeEl, body, hint, pre };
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
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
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
    if (event.replacedLastLine && terminal.outputLines.length > 0 && incoming.length > 0) {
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
    if (event.lastCommand !== undefined) terminal.lastCommand = event.lastCommand;
    if (event.lastExitCode !== undefined) {
      terminal.lastExitCode = event.lastExitCode;
    } else if (event.status === 'running') {
      terminal.lastExitCode = undefined;
    }
    lastStateSignature = snapshotSignature(snapshot);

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

  function scheduleReconnect() {
    if (sessionExpired || retryTimer !== null) return;
    const delay = BACKOFF_MS[Math.min(retryAttempt, BACKOFF_MS.length - 1)];
    retryAttempt++;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (!sessionExpired) {
        if (token) {
          void resyncState();
        }
        connectStream();
      }
    }, delay);
  }

  async function probeAuthOnError() {
    if (sessionExpired) return;
    let stateOk = false;
    try {
      const res = await fetch(buildApiUrl('api/state'), { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        stopAllNetwork(EXPIRED_MSG);
        return;
      }
      if (res.ok) {
        stateOk = true;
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
      // Offline or unreachable — fall through to scheduled reconnect
    }
    if (!sessionExpired) {
      if (!stateOk) {
        if (navigator.onLine === false) {
          setConnectionState('conn-offline', 'Offline');
        } else {
          setConnectionState('conn-reconnecting', 'Reconnecting');
        }
      }
      scheduleReconnect();
    }
  }

  function connectStream() {
    if (sessionExpired) return;
    if (!token) {
      stopAllNetwork(EXPIRED_MSG);
      render();
      return;
    }

    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    setConnectionState(
      navigator.onLine === false ? 'conn-offline' : 'conn-reconnecting',
      navigator.onLine === false ? 'Offline' : 'Reconnecting'
    );

    const es = new EventSource(buildApiUrl('api/stream'));
    eventSource = es;

    es.onopen = () => {
      if (sessionExpired) {
        es.close();
        return;
      }
      retryAttempt = 0;
      sessionBannerEl.hidden = true;
      setConnectionState('conn-live', 'Live');
      if (!snapshot) {
        void resyncState();
      }
    };

    es.addEventListener('snapshot', (msg) => {
      try {
        lastSseEventAt = Date.now();
        snapshot = JSON.parse(msg.data);
        lastStateSignature = snapshotSignature(snapshot);
        sessionBannerEl.hidden = true;
        setConnectionState('conn-live', 'Live');
        render();
      } catch {
        // Ignore malformed JSON frame
      }
    });

    es.addEventListener('terminal-output', (msg) => {
      try {
        lastSseEventAt = Date.now();
        handleTerminalOutput(JSON.parse(msg.data));
      } catch {
        // Ignore malformed JSON frame
      }
    });

    es.addEventListener('terminal-status', (msg) => {
      try {
        lastSseEventAt = Date.now();
        handleTerminalStatus(JSON.parse(msg.data));
      } catch {
        // Ignore malformed JSON frame
      }
    });

    es.onerror = () => {
      if (eventSource === es) {
        es.close();
        eventSource = null;
      }
      void probeAuthOnError();
    };
  }

  fsCloseEl.addEventListener('click', closeTerminalModal);

  fsWrapEl.addEventListener('click', () => {
    if (!activeModal) return;
    const prefs = getPrefs(activeModal.terminalId);
    prefs.wrap = !prefs.wrap;
    syncActiveModal();
    const handles = terminalDom.get(activeModal.terminalId);
    if (handles) {
      handles.pre.className = 'terminal-pre' + (prefs.wrap ? '' : ' nowrap');
    }
  });

  fsScrollEl.addEventListener('click', () => {
    if (!activeModal) return;
    const prefs = getPrefs(activeModal.terminalId);
    prefs.autoScroll = !prefs.autoScroll;
    syncActiveModal();
  });

  fsBottomEl.addEventListener('click', () => {
    if (!fsPreEl.hidden) {
      fsPreEl.scrollTop = fsPreEl.scrollHeight;
    }
  });

  fsCopyEl.addEventListener('click', async () => {
    if (!activeModal) return;
    const terminal = findTerminal(activeModal.projectId, activeModal.terminalId);
    const text = terminal && Array.isArray(terminal.outputLines) ? terminal.outputLines.join('\\n') : '';
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        fsCopyEl.textContent = 'Copied';
        window.clearTimeout(copyResetTimer);
        copyResetTimer = window.setTimeout(() => {
          fsCopyEl.textContent = 'Copy';
        }, 1500);
      }
    } catch {
      // Clipboard unavailable on insecure HTTP LAN origins without HTTPS
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && activeModal) {
      closeTerminalModal();
    }
  });

  filterInputEl.addEventListener('input', () => {
    searchQuery = filterInputEl.value || '';
    render();
  });

  filterAllEl.addEventListener('click', () => {
    onlyWithTerminals = false;
    filterAllEl.className = 'filter-btn active';
    filterWithTermsEl.className = 'filter-btn';
    render();
  });

  filterWithTermsEl.addEventListener('click', () => {
    onlyWithTerminals = true;
    filterAllEl.className = 'filter-btn';
    filterWithTermsEl.className = 'filter-btn active';
    render();
  });

  window.addEventListener('offline', () => {
    if (!sessionExpired) {
      setConnectionState('conn-offline', 'Offline');
    }
  });

  window.addEventListener('online', () => {
    if (!sessionExpired && !eventSource) {
      retryAttempt = 0;
      if (token) {
        void resyncState();
      }
      connectStream();
    }
  });

  function startFallbackPolling() {
    if (pollTimer !== null || sessionExpired || !token) return;
    pollTimer = window.setInterval(() => {
      if (sessionExpired || !token) return;
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastSseEventAt > 3000) {
        void resyncState();
      }
    }, FALLBACK_POLL_MS);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !sessionExpired && token) {
      void resyncState();
    }
  });

  if (token) {
    void resyncState();
    startFallbackPolling();
  }
  connectStream();
})();
</script>
</body>
</html>`;
}
