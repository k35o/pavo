import path from 'node:path';

import { matchesAnyGlob } from './glob.ts';
import { MESSAGES } from './messages.ts';
import type { Language, ReviewContext, UnreadEntry } from './types.ts';

/** A changed file whose diff the review session has to read, and where that diff is. */
export interface RequiredRead {
  path: string;
  diffFile: string;
  /** Interdiff since the last review; reading it in full stands in for the whole diff. */
  deltaFile?: string;
}

type Coverage = Map<string, Set<number>>;

const record = (value: unknown): Record<string, any> | null =>
  value && typeof value === 'object' ? (value as Record<string, any>) : null;

function contentBlocks(message: unknown): Record<string, any>[] {
  const content = record(record(message)?.message)?.content;
  return Array.isArray(content) ? content.map(record).filter((block) => block !== null) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
}

/**
 * Line numbers of each file that the session saw through successful `Read`
 * calls, from the message array in claude-execution-output.json. Keyed by
 * resolved path.
 */
export function readCoverage(messages: readonly unknown[]): Coverage {
  const readPaths = new Map<string, string>();
  for (const message of messages) {
    for (const block of contentBlocks(message)) {
      if (block.type === 'tool_use' && block.name === 'Read' && typeof block.input?.file_path === 'string') {
        readPaths.set(String(block.id), path.resolve(block.input.file_path));
      }
    }
  }
  const coverage: Coverage = new Map();
  for (const message of messages) {
    for (const block of contentBlocks(message)) {
      if (block.type !== 'tool_result' || block.is_error === true) continue;
      const filePath = readPaths.get(String(block.tool_use_id));
      if (!filePath) continue;
      const seen = coverage.get(filePath) ?? new Set<number>();
      // Read prints each line as `<number>\t<text>` (older CLIs used `→`);
      // anything else in the result is a note the CLI appended.
      for (const line of resultText(block.content).split('\n')) {
        const match = /^\s*(\d+)(?:\t|→)/.exec(line);
        if (match) seen.add(Number(match[1]));
      }
      coverage.set(filePath, seen);
    }
  }
  return coverage;
}

/**
 * The diffs this review has to read itself. Files the last review read and
 * that did not change since are left out: its unread list already says
 * which files it did not read.
 */
export function requiredReads(context: ReviewContext, ignore: string[]): RequiredRead[] {
  const changed = context.changedSinceLastReview;
  const previouslyUnread = new Set(context.previouslyUnread ?? []);
  const deltaFiles = new Map(
    changed && !changed.truncated && changed.deltaDir
      ? changed.files
          .filter((file) => file.hasPatch)
          .map((file) => [file.filename, path.resolve(changed.deltaDir!, `${file.filename}.diff`)])
      : [],
  );
  const changedSince = new Set(changed?.files.map((file) => file.filename) ?? []);
  const incremental = context.lastReviewedSha !== null && (context.sameAsLastReview || (changed !== null && !changed.truncated));

  return context.changedFiles
    .filter((file) => file.hasPatch && !matchesAnyGlob(file.filename, ignore))
    .filter((file) => !incremental || previouslyUnread.has(file.filename) || changedSince.has(file.filename))
    .map((file) => {
      const entry: RequiredRead = {
        path: file.filename,
        diffFile: path.resolve(context.diffDir, `${file.filename}.diff`),
      };
      const deltaFile = previouslyUnread.has(file.filename) ? undefined : deltaFiles.get(file.filename);
      if (deltaFile) entry.deltaFile = deltaFile;
      return entry;
    });
}

/** Required diffs the execution log shows were not read to the last line. */
export function unreadFromLog({
  required,
  coverage,
  countLines,
  language,
}: {
  required: RequiredRead[];
  coverage: Coverage | null;
  countLines: (file: string) => number;
  language: Language;
}): UnreadEntry[] {
  const text = MESSAGES[language];
  if (!coverage) return required.map((entry) => ({ path: entry.path, reason: text.unreadNoLog }));
  const seenOf = (file: string, total: number) => {
    const seen = coverage.get(path.resolve(file));
    let count = 0;
    for (let line = 1; line <= total; line += 1) if (seen?.has(line)) count += 1;
    return count;
  };
  const readThrough = (file: string | undefined) => {
    if (file === undefined) return false;
    const total = countLines(file);
    return total > 0 && seenOf(file, total) === total;
  };

  const unread: UnreadEntry[] = [];
  for (const entry of required) {
    if (readThrough(entry.diffFile) || readThrough(entry.deltaFile)) continue;
    const total = countLines(entry.diffFile);
    const seen = seenOf(entry.diffFile, total);
    unread.push({
      path: entry.path,
      reason: seen === 0 ? text.unreadNotOpened : text.unreadPartly(seen, total),
    });
  }
  return unread;
}

/** Claude's own report first; for a file both name, Claude's reason is kept. */
export function mergeUnread(reported: UnreadEntry[], detected: UnreadEntry[]): UnreadEntry[] {
  const named = new Set(reported.map((entry) => entry.path));
  return [...reported, ...detected.filter((entry) => !named.has(entry.path))];
}
