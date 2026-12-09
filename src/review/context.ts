import type { RepoSettings } from '../settings.ts';
import { randomUUID } from 'node:crypto';
import type { RepoCache } from '../git/mirror.ts';
import type { GitHub } from '../github/client.ts';
import { changedLineCount } from '../github/diff.ts';
import {
  compareCommits,
  getLinkedRefs,
  listDiscussion,
  listPrFiles,
  type LinkedIssue,
  type LinkedPr,
  type PrComment,
  type PrFile,
  type PrInfo,
} from '../github/prs.ts';
import { isOwnComment } from '../github/publish.ts';
import type { Evidence, Finding } from '../types.ts';
import { contextSource, type ContextSnapshot, type ContextSource } from './sources.ts';

export interface ReviewContext {
  pr: PrInfo;
  me: string;
  prFiles: PrFile[]; // every file in the PR, used to validate comment positions
  reviewFiles: PrFile[]; // what this run reviews (all PR files, or just the new commits)
  excluded: string[];
  issues: LinkedIssue[];
  incremental: boolean;
  large: boolean;
  // Some files' diffs didn't fit; the model was told to read them in the checkout.
  truncated: boolean;
  changedLines: number;
  previous: Finding[];
  prompt: string;
  contextPrompt?: string; // context without a clipped diff, used by strict review batches
  withoutProjectContext?: string; // the prompt before the project context was added, for the security review
  sources?: ContextSource[];
  contextGaps?: string[];
  sourceSnapshot?: ContextSnapshot;
  recovery?: string;
  recheckOnly?: boolean;
  evidence: Evidence;
}

export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text);

// Keeps PR content from closing our delimiter early.
export const fence = (kind: string, text: string) =>
  `<untrusted kind="${kind}">\n${text.replace(/<\/?untrusted/gi, (m) => m.replace('untrusted', 'untrusted_'))}\n</untrusted>`;

const GUIDELINE_FILES = ['CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md', '.github/CONTRIBUTING.md'];

function issuesSection(issues: LinkedIssue[]): string {
  if (!issues.length) return 'Linked issues: none found.';
  const text = issues
    .map((i) => {
      const comments = i.comments.length
        ? `\n### Comments\n${i.comments.map((c) => `- @${c.author}: ${clip(c.body, 1000)}`).join('\n')}`
        : '';
      return `## ${i.repo}#${i.number}: ${i.title}\n${clip(i.body || '(no description)', 6000)}${comments}`;
    })
    .join('\n\n');
  return fence('linked-issues', text);
}

// The re-check's prompt: the findings still open, each with the replies in its thread,
// and the PR conversation since the last review. Comments the app wrote are left out.
export function recheckPrompt(pr: PrInfo, findings: Finding[], discussion: PrComment[], issues: LinkedIssue[], prFiles: PrFile[]): string {
  const parts: string[] = [];
  parts.push(`# Pull request ${pr.repo}#${pr.number}`);
  parts.push(
    `Author: ${pr.author}. Head: ${pr.headRef} (${pr.headSha.slice(0, 7)}). You reviewed this commit before, and there are no new commits since.`,
  );
  parts.push(fence('pr-title-and-description', `Title: ${pr.title}\n\n${clip(pr.body || '(no description)', 8000)}`));
  parts.push(issuesSection(issues));

  parts.push(`## Files this PR changes (${prFiles.length})\n${prFiles.map((f) => f.filename).join('\n')}`);
  parts.push(openFindingsSection(findings, discussion, prFiles));
  return parts.join('\n\n');
}

// A fact for the scope decision, so the model doesn't have to take the author's word for it.
export function fileNote(f: Pick<Finding, 'file'>, prFiles: PrFile[]): string {
  if (!f.file) return 'Not tied to a file.';
  const changed = prFiles.some((p) => p.filename === f.file || p.previousFilename === f.file);
  return changed ? 'This PR changes this file.' : 'This PR does not change this file.';
}

// The findings still open, each with the replies in its thread, and the PR conversation
// since the last review. Comments the app wrote are left out.
export function openFindingsSection(findings: Finding[], discussion: PrComment[], prFiles: PrFile[]): string {
  const said = discussion.filter((c) => !isOwnComment(c.body));
  const quote = (cs: PrComment[]) => clip(cs.map((c) => `@${c.author} (${c.createdAt}): ${clip(c.body, 2000)}`).join('\n\n'), 8000);
  const list = findings.map((f) => {
    const replies = f.comment_id ? said.filter((c) => c.inReplyTo === f.comment_id) : [];
    return [
      `### Finding id ${f.id}`,
      `${f.severity} · ${f.category} · ${f.file}${f.line ? `:${f.line}` : ''}`,
      fileNote(f, prFiles),
      `Title: ${f.title}`,
      `Problem: ${f.problem}`,
      `Evidence:\n${f.evidence}`,
      `Suggestion: ${f.suggestion}`,
      replies.length ? fence('replies-in-this-finding-thread', quote(replies)) : 'No replies in its thread.',
    ].join('\n');
  });
  const conversation = said.filter((c) => c.inReplyTo === null);
  return [
    findings.length ? `## Findings still open (${findings.length})\n\n${list.join('\n\n')}` : '## Findings still open\n\nNone: nothing from earlier reviews is open.',
    conversation.length ? fence('pr-conversation since the last review', quote(conversation)) : 'No PR conversation since the last review.',
  ].join('\n\n');
}

export async function buildContext(
  gh: GitHub,
  cfg: RepoSettings,
  pr: PrInfo,
  sinceSha: string | null,
  previous: Finding[],
  cache: RepoCache,
  options: { snapshot?: ContextSnapshot | null; recheckOnly?: boolean; priorReview?: { id: number; text: string } } = {},
): Promise<ReviewContext> {
  const { snapshot, recheckOnly = false } = options;
  const strict = cfg.profile === 'strict';
  const saved = strict && snapshot?.version === 2 && snapshot.headSha === pr.headSha && snapshot.baseSha === pr.baseSha && !snapshot.gaps.length ? snapshot : null;
  // GitHub's file list stays the reference for where inline comments may go.
  const prFiles = await listPrFiles(gh, pr.repo, pr.number);
  const mergeBase = await cache.mergeBase(pr.repo, pr.baseSha, pr.headSha);
  let reviewFiles = prFiles;
  let incremental = false;
  if (sinceSha && sinceSha !== pr.headSha) {
    let delta: PrFile[] | null = null;
    if (await cache.hasCommit(pr.repo, sinceSha)) {
      // A rebase or force-push means the old commit isn't an ancestor: review everything again.
      if (await cache.isAncestor(pr.repo, sinceSha, pr.headSha)) delta = await cache.diffFiles(pr.repo, sinceSha, pr.headSha);
    } else {
      delta = await compareCommits(gh, pr.repo, sinceSha, pr.headSha); // reviewed before the local copy existed
    }
    if (delta) {
      // Only files that are still part of the PR; reverted changes don't need review.
      const inPr = new Set(prFiles.map((f) => f.filename));
      reviewFiles = delta.filter((f) => inPr.has(f.filename));
      incremental = true;
    }
  }

  // GitHub leaves out the diff of very large files; the local copy has it.
  const diffFrom = incremental ? sinceSha! : mergeBase;
  const promptFiles: PrFile[] = [];
  for (const f of reviewFiles) {
    const patch = f.patch ?? (await cache.filePatch(pr.repo, diffFrom, pr.headSha, f.filename, f.previousFilename).catch(() => undefined));
    promptFiles.push({ ...f, patch });
  }

  const excluded = reviewFiles.filter((f) => cfg.isExcludedFile(f.filename)).map((f) => f.filename);
  const included = promptFiles.filter((f) => !cfg.isExcludedFile(f.filename));
  const changedLines = changedLineCount(included);
  const large = changedLines > cfg.limits.largePrLines;

  const { issues, prs, gaps: contextGaps } = saved ?? await getLinkedRefs(gh, pr, 5, strict);
  // Read from the base commit so the PR can't rewrite its own review rules.
  const guidelines: { path: string; text: string }[] = [];
  let discussion: PrComment[] = [];
  if (strict && recheckOnly && !saved) {
    try { discussion = (await listDiscussion(gh, pr.repo, pr.number, '1970-01-01T00:00:00Z')).filter((c) => !isOwnComment(c.body)); }
    catch { contextGaps.push('Could not retrieve the complete PR discussion for this recheck'); }
  }
  if (saved) guidelines.push(...saved.sources.filter((s) => s.kind === 'guideline').map((s) => ({ path: s.title, text: s.text })));
  else for (const file of GUIDELINE_FILES) {
      const text = await cache.readFile(pr.repo, pr.baseSha, file);
      if (text) guidelines.push({ path: file, text });
    }
  const sources = strict ? saved?.sources ?? [
    contextSource('pr-description', 'pr-description', 'PR title and description', `Title: ${pr.title}\n\n${pr.body || '(no description)'}`),
    ...issues.flatMap((i) => {
      const ref = `${i.repo}#${i.number}`;
      return [contextSource(`issue:${ref}`, 'issue', `${ref}: ${i.title}`, i.body || '(no description)'),
        ...i.comments.map((c, index) => contextSource(`issue:${ref}:comment-${index + 1}`, 'issue-comment', `${ref} comment ${index + 1} by @${c.author}`, c.body))];
    }),
    ...guidelines.map((g) => contextSource(`guideline:${g.path}`, 'guideline', g.path, g.text)),
    ...discussion.map((c, index) => contextSource(`discussion:${index + 1}`, 'pr-comment', `PR discussion by @${c.author} at ${c.createdAt}${c.inReplyTo ? ` (reply to ${c.inReplyTo})` : ''}`, c.body)),
    ...(options.priorReview ? [contextSource(`prior-review:${options.priorReview.id}`, 'prior-review', `Earlier review ${options.priorReview.id}: reassess its questions and uncertainty`, options.priorReview.text)] : []),
  ] : [];
  const directory = saved?.directory ?? `.auto-review-context-${randomUUID()}`;
  if (strict) for (const [index, source] of sources.entries()) source.path ??= `${directory}/${index + 1}-${source.digest.slice(0, 16)}.txt`;
  // What happened to these files before the PR: helps judge intent and spot regressions.
  const history = await cache.history(
    pr.repo,
    mergeBase,
    included.filter((f) => f.status !== 'added').slice(0, 15).map((f) => f.previousFilename ?? f.filename),
  );

  const parts: string[] = [];
  parts.push(`# Pull request ${pr.repo}#${pr.number}`);
  parts.push(
    `Author: ${pr.author}. Base: ${pr.baseRef} (${pr.baseSha.slice(0, 7)}). Head: ${pr.headRef} (${pr.headSha.slice(0, 7)}). ` +
      `${prFiles.length} files changed in total, +${pr.additions} −${pr.deletions}.`,
  );
  if (incremental) {
    parts.push(
      `This is a follow-up review. You already reviewed this PR at ${sinceSha!.slice(0, 7)}. ` +
        'Review only the changes since then (the diff below), plus whether they fix the previously raised findings.',
    );
  }
  if (large && cfg.profile !== 'strict') {
    parts.push(
      `This is a large change (${changedLines} changed lines). Report only blocker and major findings, at most 10, ` +
        'and say in the summary that the review focused on the highest risks.',
    );
  }

  if (strict) {
    parts.push(fence('linked-issue-manifest', issues.length ? issues.map((i) => `${i.repo}#${i.number}: ${i.title} (${i.linkedBy === 'closes' ? 'PR closes this issue' : 'mentioned for context; do not assume all issue criteria are promised by this PR'})`).join('\n') : 'No linked issues.'));
    parts.push('Full PR description, issue bodies, comments and base-branch guidance are supplied as assigned context sections. Context sections may be in other batches; synthesis must reconcile their scope and interactions.');
    parts.push(fence('context-source-manifest', sources.map((s) => `${s.id}: ${s.text.length} chars, sha256 ${s.digest}, local document ${s.path}`).join('\n')));
  } else {
    parts.push(fence('pr-title-and-description', `Title: ${pr.title}\n\n${clip(pr.body || '(no description)', 8000)}`));
    parts.push(issuesSection(issues));
  }

  if (!strict && guidelines.length) {
    parts.push(
      fence(
        'repository-guidelines (from the base branch)',
        guidelines.map((g) => `## ${g.path}\n${clip(g.text, 4000)}`).join('\n\n'),
      ),
    );
  }

  if (previous.length) {
    parts.push(
      '## Previously raised findings on this PR\n' +
        previous.map((f) => `- [id ${f.id}] ${f.severity} ${f.category} ${f.file}${f.line ? `:${f.line}` : ''}: ${f.title} (${fileNote(f, prFiles)})`).join('\n') +
        '\nDon\'t raise these again. List any the current code fixes in resolved_previous_ids, and any outside this PR\'s job in scope.out_of_scope_previous_ids.',
    );
  }

  if (history.length) {
    parts.push(
      fence(
        'file-history (recent commits to the changed files, before this PR)',
        history.map((h) => `${h.file}\n${h.commits.map((c) => `  ${c.sha} ${c.date} ${c.author}: ${c.subject}`).join('\n')}`).join('\n'),
      ),
    );
  }

  const fileList = reviewFiles
    .map((f) => `- ${f.filename} (${f.status}, +${f.additions} −${f.deletions})${cfg.isExcludedFile(f.filename) ? ' [excluded: generated or lock file]' : ''}`)
    .join('\n');
  parts.push(`## Files in this review (${reviewFiles.length})\n${fileList}`);

  const contextPrompt = parts.join('\n\n');
  let diff = '';
  const omitted: string[] = [];
  for (const f of included) {
    const chunk = `diff --git a/${f.previousFilename ?? f.filename} b/${f.filename}\n${f.patch ?? '(binary or too large for an inline diff: read the file instead)'}\n`;
    if (diff.length + chunk.length > cfg.limits.maxDiffChars) omitted.push(f.filename);
    else diff += chunk;
  }
  parts.push(fence('diff', diff || '(no reviewable diff)'));
  if (omitted.length) {
    parts.push(`The diff was too long to include in full. Read these files in the checkout instead:\n${omitted.map((f) => `- ${f}`).join('\n')}`);
  }
  const prompt = parts.join('\n\n');

  const evidence: Evidence = {
    diff: {
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      sinceSha: incremental ? sinceSha : null,
      prFiles: prFiles.length,
      files: reviewFiles.map((f) => ({
        name: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        state: cfg.isExcludedFile(f.filename) ? 'excluded' : omitted.includes(f.filename) ? 'too_long' : 'reviewed',
      })),
      changedLines,
      diffChars: diff.length,
      maxDiffChars: cfg.limits.maxDiffChars,
      large,
    },
    ...refsEvidence(issues, prs),
    guidelines: guidelines.map((g) => g.path),
    history: history.map((h) => ({ file: h.file, commits: h.commits.length })),
    previousFindings: previous.length,
    discussion: null,
    promptChars: prompt.length,
    contextGaps,
  };

  return {
    pr,
    me: gh.me,
    prFiles,
    reviewFiles: promptFiles,
    excluded,
    issues,
    incremental,
    large,
    truncated: omitted.length > 0,
    changedLines,
    previous,
    prompt,
    contextPrompt,
    sources,
    contextGaps,
    sourceSnapshot: strict ? { version: 2, headSha: pr.headSha, baseSha: pr.baseSha, sources, issues, prs, gaps: contextGaps, directory } : undefined,
    evidence,
  };
}

// Where a repo's docs are, as the consistency review is told. `external` lists the docs and
// context repositories checked out inside the working directory.
// The double-check needs the PR's intent and the changes the findings are about, not the
// whole review prompt: it gets the diff of the files with findings and reads anything else
// from the checkout.
const VERIFY_FILE_CHARS = 60_000;
const VERIFY_DIFF_CHARS = 200_000;
const VERIFY_LISTED_FILES = 300;
export function verifyPrompt(ctx: Pick<ReviewContext, 'pr' | 'prFiles' | 'reviewFiles'>, files: string[], findings: string): string {
  const wanted = new Set(files.filter(Boolean));
  let diff = '';
  const unshown: string[] = [];
  for (const f of ctx.reviewFiles.filter((r) => wanted.has(r.filename))) {
    let chunk = `diff --git a/${f.previousFilename ?? f.filename} b/${f.filename}\n${f.patch ?? '(binary or too large for an inline diff: read the file instead)'}\n`;
    if (chunk.length > VERIFY_FILE_CHARS) chunk = `${chunk.slice(0, VERIFY_FILE_CHARS)}\n…[cut: read the rest of ${f.filename} in the checkout]\n`;
    if (diff.length + chunk.length > VERIFY_DIFF_CHARS) unshown.push(f.filename);
    else diff += chunk;
  }
  const names = ctx.prFiles.map((f) => f.filename);
  const listed = names.length > VERIFY_LISTED_FILES ? `${names.slice(0, VERIFY_LISTED_FILES).join('\n')}\n…and ${names.length - VERIFY_LISTED_FILES} more` : names.join('\n');
  return [
    fence('pr-title-and-description', `Title: ${ctx.pr.title}\n\n${clip(ctx.pr.body || '(no description)', 4000)}`),
    `## Files this PR changes (${names.length})\n${listed}`,
    fence('diff (only the files with findings to check)', diff || '(none of the findings is in a file this review changed)'),
    [
      'Only the changes to the files with findings are shown. The rest of the PR, and the whole repository, are in the checkout: read whatever you need to decide.',
      unshown.length ? `These files with findings didn't fit above; read them in the checkout: ${unshown.join(', ')}.` : '',
    ].filter(Boolean).join(' '),
    `## Findings to check\n\n${findings}`,
  ].join('\n\n');
}

export function docsSection(docs: { paths: string[]; notes: string } | null, external: { repo: string; dir: string }[]): string {
  const lines = ['## Where the docs are'];
  if (docs?.paths.length) lines.push(`In this repository: ${docs.paths.map((p) => `\`${p}\``).join(', ')}.`);
  for (const e of external) {
    lines.push(
      `The docs repository ${e.repo} is checked out read-only at \`${e.dir}/\` in your working directory. It is not part of the PR. ` +
        'For a page there that the change makes wrong, give its path including that folder as file.',
    );
  }
  if (!docs?.paths.length && !external.length) {
    lines.push('No location is configured: look in the repository itself (README files, a docs folder, config examples, changelog, comments on public interfaces).');
  }
  if (docs?.notes) lines.push(`From the repository's reviewer: ${docs.notes}`);
  return lines.join('\n');
}

export function refsEvidence(issues: LinkedIssue[], prs: LinkedPr[]): Pick<Evidence, 'issues' | 'prs'> {
  return {
    issues: issues.map((i) => ({ ref: `${i.repo}#${i.number}`, title: i.title, url: i.url, comments: i.comments.length, linkedBy: i.linkedBy })),
    prs: prs.map((p) => ({ ref: `${p.repo}#${p.number}`, title: p.title, url: p.url })),
  };
}
