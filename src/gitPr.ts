import { execFile } from 'node:child_process';

export interface PrCheckItem {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  url?: string;
  workflow?: string;
}

export interface PrReviewComment {
  author: string;
  body: string;
  state?: string;
}

export interface PrStatusInfo {
  ghAvailable: boolean;
  hasPr: boolean;
  branch?: string;
  number?: number;
  title?: string;
  url?: string;
  state?: string;
  reviewDecision?: string;
  checks: PrCheckItem[];
  comments: PrReviewComment[];
  error?: string;
}

export interface CreatePrOptions {
  title: string;
  body?: string;
  draft?: boolean;
  base?: string;
}

function runCmd(
  bin: string,
  cwd: string,
  args: string[],
  timeoutMs = 20_000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || `${bin} failed`).trim();
          reject(Object.assign(new Error(msg), { code: (err as NodeJS.ErrnoException).code }));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
  });
}

export async function commitProjectChanges(
  cwd: string,
  message: string,
  options: { stageAll?: boolean; push?: boolean } = {}
): Promise<{ commitSummary: string; pushed: boolean }> {
  const cleanMsg = message.trim();
  if (!cleanMsg) {
    throw new Error('Commit message cannot be empty.');
  }
  if (options.stageAll !== false) {
    await runCmd('git', cwd, ['add', '-A']);
  }
  const { stdout } = await runCmd('git', cwd, ['commit', '-m', cleanMsg]);
  let pushed = false;
  if (options.push) {
    await pushProjectBranch(cwd);
    pushed = true;
  }
  return {
    commitSummary: stdout.trim().split(/\r?\n/)[0] || 'Committed changes',
    pushed,
  };
}

export async function pushProjectBranch(cwd: string): Promise<string> {
  const { stdout, stderr } = await runCmd('git', cwd, ['push', '-u', 'origin', 'HEAD'], 30_000);
  return (stdout || stderr || 'Pushed branch').trim();
}

export function parseGhPrJson(rawJson: string, branch?: string): PrStatusInfo {
  const data = JSON.parse(rawJson) as Record<string, unknown>;
  const rollup = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : [];
  const checks: PrCheckItem[] = [];

  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.context ?? 'Check').trim();
    const conclusion = String(rec.conclusion ?? rec.state ?? '').toUpperCase();
    const statusStr = String(rec.status ?? '').toUpperCase();
    let status: PrCheckItem['status'] = 'pending';
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) {
      status = 'pass';
    } else if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(conclusion)) {
      status = 'fail';
    } else if (statusStr === 'COMPLETED' && !conclusion) {
      status = 'pass';
    }
    checks.push({
      name,
      status,
      url: typeof rec.detailsUrl === 'string' ? rec.detailsUrl : (typeof rec.targetUrl === 'string' ? rec.targetUrl : undefined),
      workflow: typeof rec.workflowName === 'string' ? rec.workflowName : undefined,
    });
  }

  const comments: PrReviewComment[] = [];
  const rawReviews = Array.isArray(data.reviews) ? data.reviews : [];
  for (const rev of rawReviews) {
    if (!rev || typeof rev !== 'object') continue;
    const rec = rev as Record<string, unknown>;
    const body = typeof rec.body === 'string' ? rec.body.trim() : '';
    const state = typeof rec.state === 'string' ? rec.state : undefined;
    if (!body && state !== 'CHANGES_REQUESTED') continue;
    const author =
      rec.author && typeof rec.author === 'object' && 'login' in rec.author
        ? String((rec.author as { login?: unknown }).login ?? 'reviewer')
        : 'reviewer';
    comments.push({ author, body: body || '(Changes requested)', state });
  }
  const rawComments = Array.isArray(data.comments) ? data.comments : [];
  for (const com of rawComments.slice(-10)) {
    if (!com || typeof com !== 'object') continue;
    const rec = com as Record<string, unknown>;
    const body = typeof rec.body === 'string' ? rec.body.trim() : '';
    if (!body) continue;
    const author =
      rec.author && typeof rec.author === 'object' && 'login' in rec.author
        ? String((rec.author as { login?: unknown }).login ?? 'commenter')
        : 'commenter';
    comments.push({ author, body });
  }

  return {
    ghAvailable: true,
    hasPr: true,
    branch,
    number: typeof data.number === 'number' ? data.number : undefined,
    title: typeof data.title === 'string' ? data.title : undefined,
    url: typeof data.url === 'string' ? data.url : undefined,
    state: typeof data.state === 'string' ? data.state : undefined,
    reviewDecision: typeof data.reviewDecision === 'string' ? data.reviewDecision : undefined,
    checks,
    comments,
  };
}

export async function getProjectPrStatus(cwd: string): Promise<PrStatusInfo> {
  let branch: string | undefined;
  try {
    const { stdout } = await runCmd('git', cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    branch = stdout.trim() || undefined;
  } catch {
    // Not a git repo
  }

  try {
    const { stdout } = await runCmd('gh', cwd, [
      'pr',
      'view',
      '--json',
      'number,title,url,state,reviewDecision,statusCheckRollup,comments,reviews',
    ]);
    return parseGhPrJson(stdout, branch);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 'ENOENT' || /command not found/i.test(msg)) {
      return {
        ghAvailable: false,
        hasPr: false,
        branch,
        checks: [],
        comments: [],
        error: 'GitHub CLI (gh) is not installed. Install with: brew install gh',
      };
    }
    if (/no pull requests found/i.test(msg)) {
      return {
        ghAvailable: true,
        hasPr: false,
        branch,
        checks: [],
        comments: [],
      };
    }
    return {
      ghAvailable: true,
      hasPr: false,
      branch,
      checks: [],
      comments: [],
      error: msg,
    };
  }
}

export async function createProjectPr(
  cwd: string,
  options: CreatePrOptions
): Promise<{ url: string }> {
  const title = options.title.trim();
  if (!title) {
    throw new Error('Pull Request title is required.');
  }
  await pushProjectBranch(cwd);
  const args = ['pr', 'create', '--title', title, '--body', options.body?.trim() ?? ''];
  if (options.draft) args.push('--draft');
  if (options.base?.trim()) args.push('--base', options.base.trim());
  const { stdout } = await runCmd('gh', cwd, args, 30_000);
  const urlMatch = /https?:\/\/\S+/.exec(stdout);
  return { url: urlMatch ? urlMatch[0] : stdout.trim() };
}

/**
 * Formats failing CI checks and PR review comments into an actionable prompt
 * for an AI coding agent (`claude`, `codex`, `agy`).
 */
export function buildPrFeedbackPrompt(pr: PrStatusInfo): string | undefined {
  const failing = pr.checks.filter((c) => c.status === 'fail');
  const feedbackComments = pr.comments.slice(-6);
  if (failing.length === 0 && feedbackComments.length === 0) {
    return undefined;
  }

  const lines: string[] = [];
  const header = pr.number ? `PR #${pr.number}${pr.title ? ` (${pr.title})` : ''}` : 'Current Pull Request';
  lines.push(`Please investigate and fix the following feedback from ${header}:`);

  if (failing.length > 0) {
    lines.push('', 'Failing CI checks:');
    for (const check of failing) {
      const detail = check.url ? ` (${check.url})` : '';
      lines.push(`- [FAIL] ${check.workflow ? `${check.workflow} / ` : ''}${check.name}${detail}`);
    }
  }

  if (feedbackComments.length > 0) {
    lines.push('', 'Recent PR review comments:');
    for (const comment of feedbackComments) {
      const body = comment.body.replace(/\s+/g, ' ').slice(0, 400);
      lines.push(`- @${comment.author}${comment.state ? ` [${comment.state}]` : ''}: ${body}`);
    }
  }

  return lines.join('\n');
}
