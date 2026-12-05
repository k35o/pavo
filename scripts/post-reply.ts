// Post Claude's structured conversation reply to the review thread.
//
// JSON goes to the API via stdin (execFile, no shell), which removes the whole
// class of quoting/command-substitution bugs the old `-f body="..."` template had.
//
// Required env: REPO, PR_NUMBER, ROOT_ID, BOT_NAME, STRUCTURED_OUTPUT, CONFIG
// Optional env: RUN_URL, K8OWL_REF

import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { runReevaluation } from './reevaluate.ts';
import { addStepSummary, notice, warning } from './lib/actions.ts';
import { repairLiteralEscapes } from './lib/escapes.ts';
import { failureDetail, gh, ghJson } from './lib/gh.ts';
import { MESSAGES } from './lib/messages.ts';
import { resolveThreadsByRootIds } from './lib/threads.ts';
import { requireEnv } from './lib/env.ts';
import type { Language, ReviewConfig } from './lib/types.ts';

const LEARNINGS_PATH = '.github/k8owl-learnings.md';
// A dedicated branch, not the default branch: rulesets like "changes must be
// made through a pull request" reject direct commits to main with HTTP 409.
const LEARNINGS_BRANCH = 'k8owl/learnings';

/** Structured conversation output validated against schemas/reply.json. */
interface ReplyOutput {
  body: string;
  resolve_thread: boolean;
  remember?: string;
}

function ensureLearningsBranch(repo: string): boolean {
  const existing = ghJson<{ ref?: string }>(
    ['api', `repos/${repo}/git/ref/heads/${LEARNINGS_BRANCH}`],
    { allowFailure: true },
  );
  if (existing?.ref) return true;
  const repoInfo = ghJson<{ default_branch?: string }>(['api', `repos/${repo}`], {
    allowFailure: true,
  });
  if (!repoInfo?.default_branch) return false;
  const base = ghJson<{ object?: { sha?: string } }>(
    ['api', `repos/${repo}/git/ref/heads/${repoInfo.default_branch}`],
    { allowFailure: true },
  );
  if (!base?.object?.sha) return false;
  const created = gh(
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/git/refs`,
      '-f',
      `ref=refs/heads/${LEARNINGS_BRANCH}`,
      '-f',
      `sha=${base.object.sha}`,
    ],
    { allowFailure: true },
  );
  return created.ok;
}

/**
 * Append a learning to .github/k8owl-learnings.md on the k8owl/learnings branch.
 * Requires Contents: Read & write on the GitHub App; degrades gracefully.
 * @returns an error description, or null on success
 */
function saveLearning(repo: string, prNumber: string, learning: string, language: Language): string | null {
  const text = MESSAGES[language];
  if (!ensureLearningsBranch(repo)) {
    warning(`Failed to create the ${LEARNINGS_BRANCH} branch (Contents: write required?).`);
    return text.learningBranchFailed(LEARNINGS_BRANCH);
  }
  const existing = ghJson<{ content?: string; sha?: string }>(
    ['api', `repos/${repo}/contents/${LEARNINGS_PATH}?ref=${LEARNINGS_BRANCH}`],
    { allowFailure: true },
  );
  const previous = existing?.content
    ? Buffer.from(existing.content, 'base64').toString('utf8')
    : '# k8owl learnings\n\nレビューのやり取りから蓄積された、このリポジトリ固有の方針メモ。\n';
  const date = new Date().toISOString().slice(0, 10);
  const next = `${previous.trimEnd()}\n\n- ${date} (#${prNumber}): ${learning.trim()}\n`;

  const payload = {
    message: `chore(k8owl): record a review learning from #${prNumber}`,
    content: Buffer.from(next, 'utf8').toString('base64'),
    branch: LEARNINGS_BRANCH,
    ...(existing?.sha ? { sha: existing.sha } : {}),
  };
  const result = gh(
    ['api', '--method', 'PUT', `repos/${repo}/contents/${LEARNINGS_PATH}`, '--input', '-'],
    { input: JSON.stringify(payload), allowFailure: true },
  );
  if (!result.ok) {
    warning(`Failed to save learning: ${failureDetail(result)}`);
    return result.stderr.includes('403') || result.stderr.includes('Resource not accessible')
      ? text.learningForbidden
      : text.learningApiError(result.stderr.slice(0, 200).replaceAll('\n', ' '));
  }
  return null;
}

function main(): void {
  const repo = requireEnv('REPO');
  const prNumber = requireEnv('PR_NUMBER');
  const rootId = requireEnv('ROOT_ID');
  const botName = requireEnv('BOT_NAME');
  const config = JSON.parse(requireEnv('CONFIG')) as ReviewConfig;
  const { language } = config;
  const output = repairLiteralEscapes(JSON.parse(requireEnv('STRUCTURED_OUTPUT')) as ReplyOutput);

  let body = String(output.body ?? '').trim();
  if (!body) throw new Error('Structured output has no reply body.');

  let learningSaved = false;
  if (output.remember) {
    const failure = saveLearning(repo, prNumber, String(output.remember), language);
    learningSaved = failure === null;
    const note = failure
      ? MESSAGES[language].learningFailed(failure)
      : MESSAGES[language].learningSaved(LEARNINGS_PATH, LEARNINGS_BRANCH);
    body += `\n\n> [!NOTE]\n> ${note}`;
  }

  ghJson(
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/pulls/${prNumber}/comments/${rootId}/replies`,
      '--input',
      '-',
    ],
    { input: JSON.stringify({ body }) },
  );
  notice(`Replied to thread ${rootId}.`);

  let resolved = false;
  if (output.resolve_thread === true) {
    resolved = resolveThreadsByRootIds(repo, prNumber, botName, [Number(rootId)]) > 0;
    if (resolved) notice(`Resolved thread ${rootId}.`);
  }
  if (resolved) {
    // The reply is already posted; a failure here only loses the shortcut to
    // APPROVE, which the next review run still reaches.
    try {
      runReevaluation({ repo, prNumber, botName, config });
    } catch (error) {
      warning(`Re-evaluating approval failed: ${(error as Error).message}`);
    }
  }

  addStepSummary(
    `### k8owl reply\n\nthread ${rootId} に返信しました（resolve: ${resolved}, learning: ${learningSaved ? 'saved' : output.remember ? 'failed' : 'none'}）。\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
