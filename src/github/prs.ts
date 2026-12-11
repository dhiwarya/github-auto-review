import { httpStatus, rateLimited, splitRepo, type GitHub } from './client.ts';

export interface PrInfo {
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  draft: boolean;
  state: string;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  requestedReviewers: string[];
  labels: string[];
}

export interface PrFile {
  filename: string;
  previousFilename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface LinkedIssue {
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  comments: { author: string; body: string }[];
  linkedBy: 'closes' | 'mentioned';
}

export interface LinkedPr {
  repo: string;
  number: number;
  title: string;
  url: string;
}

export interface OpenPrSummary {
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  updatedAt: string;
}

// The repo's open PRs, most recently active first. One request for up to 100.
export async function listOpenPrs(gh: GitHub, repo: string): Promise<OpenPrSummary[]> {
  const { data } = await gh.octokit.rest.pulls.list({ ...splitRepo(repo), state: 'open', sort: 'updated', direction: 'desc', per_page: 100 });
  return data.map((p) => ({
    number: p.number,
    title: p.title,
    url: p.html_url,
    author: p.user?.login ?? 'unknown',
    draft: Boolean(p.draft),
    updatedAt: p.updated_at,
  }));
}

export async function getPr(gh: GitHub, repo: string, number: number): Promise<PrInfo> {
  const { data } = await gh.octokit.rest.pulls.get({ ...splitRepo(repo), pull_number: number });
  return {
    repo: data.base.repo.full_name,
    number,
    title: data.title,
    body: data.body ?? '',
    url: data.html_url,
    author: data.user?.login ?? 'unknown',
    draft: Boolean(data.draft),
    state: data.state,
    headSha: data.head.sha,
    baseSha: data.base.sha,
    headRef: data.head.ref,
    baseRef: data.base.ref,
    additions: data.additions,
    deletions: data.deletions,
    changedFiles: data.changed_files,
    requestedReviewers: (data.requested_reviewers ?? []).map((u) => u.login),
    labels: (data.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean),
  };
}

export async function listPrFiles(gh: GitHub, repo: string, number: number): Promise<PrFile[]> {
  const files = await gh.octokit.paginate(gh.octokit.rest.pulls.listFiles, {
    ...splitRepo(repo),
    pull_number: number,
    per_page: 100,
  });
  return files.map((f) => ({
    filename: f.filename,
    previousFilename: f.previous_filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch,
  }));
}

export interface PrComment {
  author: string;
  body: string;
  createdAt: string;
  // The review comment this one answers, for replies in a review thread.
  inReplyTo: number | null;
}

// What people said on the PR: every reply in a review thread, plus conversation comments
// made since `since`. Used to re-check findings without new commits.
export async function listDiscussion(gh: GitHub, repo: string, number: number, since: string): Promise<PrComment[]> {
  const [threads, conversation] = await Promise.all([
    gh.octokit.paginate(gh.octokit.rest.pulls.listReviewComments, { ...splitRepo(repo), pull_number: number, per_page: 100 }),
    gh.octokit.paginate(gh.octokit.rest.issues.listComments, { ...splitRepo(repo), issue_number: number, since, per_page: 100 }),
  ]);
  return [
    ...threads
      .filter((c) => c.in_reply_to_id)
      .map((c) => ({ author: c.user?.login ?? 'unknown', body: c.body, createdAt: c.created_at, inReplyTo: c.in_reply_to_id ?? null })),
    ...conversation.map((c) => ({ author: c.user?.login ?? 'unknown', body: c.body ?? '', createdAt: c.created_at, inReplyTo: null })),
  ];
}

// Files changed between the last reviewed commit and the new head. Returns null when the
// branch was rebased or force-pushed, in which case the caller falls back to a full review.
export async function compareCommits(gh: GitHub, repo: string, since: string, head: string): Promise<PrFile[] | null> {
  try {
    const { data } = await gh.octokit.rest.repos.compareCommitsWithBasehead({
      ...splitRepo(repo),
      basehead: `${since}...${head}`,
      per_page: 100,
    });
    if (data.status !== 'ahead') return null;
    return (data.files ?? []).map((f) => ({
      filename: f.filename,
      previousFilename: f.previous_filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
    }));
  } catch (err) {
    if (httpStatus(err) === 404) return null;
    throw err;
  }
}

interface ReviewThread {
  id: string;
  isResolved: boolean;
  startedBy: string | null;
}

interface ReviewThreadPage {
  nodes: ({
    id: string;
    isResolved: boolean;
    comments: { nodes: ({ author: { login: string } | null } | null)[] | null };
  } | null)[] | null;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

type ReviewThreadsResponse = { repository: { pullRequest: { reviewThreads: ReviewThreadPage } } };

// Octokit can surface a GraphQL rate limit from a successful HTTP response without a
// top-level status. Give the poller's rate-limit handling a status and the response headers.
function rethrowReviewThreadError(err: unknown): never {
  if (err instanceof Error && httpStatus(err) === undefined) {
    const failure = err as Error & {
      errors?: { type?: string }[];
      headers?: Record<string, string>;
      response?: { headers?: Record<string, string>; data?: { errors?: { type?: string }[] } };
    };
    const errors = failure.response?.data?.errors ?? failure.errors;
    if (errors?.some((error) => error.type === 'RATE_LIMITED')) {
      throw Object.assign(new Error(err.message, { cause: err }), {
        status: 429,
        response: { headers: failure.response?.headers ?? failure.headers },
      });
    }
  }
  throw err;
}

export async function listReviewThreads(gh: GitHub, repo: string, number: number): Promise<ReviewThread[]> {
  const { owner, repo: name } = splitRepo(repo);
  const threads: ReviewThread[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const res: ReviewThreadsResponse = await gh.octokit.graphql<ReviewThreadsResponse>(
      `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $cursor) {
              nodes { id isResolved comments(first: 1) { nodes { author { login } } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }`,
      { owner, name, number, cursor },
    ).catch(rethrowReviewThreadError);
    const { nodes, pageInfo } = res.repository.pullRequest.reviewThreads;
    for (const node of nodes ?? []) {
      if (node) threads.push({ id: node.id, isResolved: node.isResolved, startedBy: node.comments.nodes?.[0]?.author?.login ?? null });
    }
    if (!pageInfo.hasNextPage) return threads;
    const next = pageInfo.endCursor;
    if (!next || seenCursors.has(next)) throw new Error('review thread pagination did not advance');
    seenCursors.add(next);
    cursor = next;
  } while (true);
}

export async function resolveReviewThread(gh: GitHub, threadId: string): Promise<void> {
  await gh.octokit.graphql(
    `mutation($id: ID!) {
      resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } }
    }`,
    { id: threadId },
  ).catch(rethrowReviewThreadError);
}

export async function countUnresolvedReviewThreads(gh: GitHub, repo: string, number: number): Promise<number | null> {
  try {
    return (await listReviewThreads(gh, repo, number)).filter((thread) => !thread.isResolved).length;
  } catch (err) {
    if (rateLimited(err)) throw err;
    return null;
  }
}

export async function resolveOpenReviewThreads(
  gh: GitHub,
  repo: string,
  number: number,
  canResolve: () => boolean,
  warn: (err: unknown) => void,
): Promise<number | null> {
  const onError = (err: unknown) => {
    if (rateLimited(err)) throw err;
    warn(err);
  };
  const threads = await listReviewThreads(gh, repo, number).catch((err: unknown) => {
    onError(err);
    return [];
  });
  if (!canResolve()) return null;
  let resolved = 0;
  for (const thread of threads) {
    if (thread.isResolved) continue;
    if (!canResolve()) return null;
    try {
      await resolveReviewThread(gh, thread.id);
      resolved++;
    } catch (err) {
      onError(err);
    }
  }
  return resolved;
}

const ISSUE_REF = /(?:^|[\s(,])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/g;

// Issues the PR closes (GitHub's own link), plus issues and other PRs mentioned in the
// description. Only issues go into the prompt; the PRs are shown as evidence.
export async function getLinkedRefs(gh: GitHub, pr: PrInfo, limit = 5, complete = false): Promise<{ issues: LinkedIssue[]; prs: LinkedPr[]; gaps: string[] }> {
  const refs = new Map<string, { repo: string; number: number; linkedBy: LinkedIssue['linkedBy'] }>();
  const gaps: string[] = [];
  const { owner, repo: name } = splitRepo(pr.repo);

  try {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    do {
      const res: { repository: { pullRequest: { closingIssuesReferences: { nodes: { number: number; repository: { nameWithOwner: string } }[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } } } } } = await gh.octokit.graphql(
      `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            closingIssuesReferences(first: 100, after: $cursor) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage endCursor } }
          }
        }
      }`,
      { owner, name, number: pr.number, cursor },
    );
    const connection = res.repository.pullRequest.closingIssuesReferences;
    for (const n of connection.nodes) {
      refs.set(`${n.repository.nameWithOwner}#${n.number}`, { repo: n.repository.nameWithOwner, number: n.number, linkedBy: 'closes' });
    }
    if (!complete || !connection.pageInfo?.hasNextPage) break;
    const next = connection.pageInfo.endCursor;
    if (!next || seenCursors.has(next)) throw new Error('closing-issue pagination did not advance');
    seenCursors.add(next);
    cursor = next;
    } while (true);
  } catch {
    // GraphQL can be unavailable for some tokens; description references still work.
    if (complete) gaps.push('Could not retrieve all closing-issue references from GitHub');
  }

  for (const m of pr.body.matchAll(ISSUE_REF)) {
    const repo = m[3] ?? m[1] ?? pr.repo;
    const number = Number(m[4] ?? m[2]);
    const key = `${repo}#${number}`;
    if (number && !refs.has(key)) refs.set(key, { repo, number, linkedBy: 'mentioned' });
  }

  const issues: LinkedIssue[] = [];
  const prs: LinkedPr[] = [];
  for (const ref of complete ? refs.values() : [...refs.values()].slice(0, limit * 2)) {
    if (!complete && issues.length >= limit) break;
    try {
      const { data } = await gh.octokit.rest.issues.get({ ...splitRepo(ref.repo), issue_number: ref.number });
      if (data.pull_request) {
        prs.push({ repo: ref.repo, number: ref.number, title: data.title, url: data.html_url });
        continue;
      }
      const params = {
        ...splitRepo(ref.repo),
        issue_number: ref.number,
        per_page: complete ? 100 : 10,
      };
      const comments = complete
        ? await gh.octokit.paginate(gh.octokit.rest.issues.listComments, params)
        : (await gh.octokit.rest.issues.listComments(params)).data;
      issues.push({
        repo: ref.repo,
        number: ref.number,
        title: data.title,
        body: data.body ?? '',
        url: data.html_url,
        comments: comments.map((c) => ({ author: c.user?.login ?? 'unknown', body: c.body ?? '' })),
        linkedBy: ref.linkedBy,
      });
    } catch {
      // No access to that repo, or the number isn't an issue. Skip it.
      if (complete) gaps.push(`Could not retrieve the complete issue and comments for ${ref.repo}#${ref.number}`);
    }
  }
  return { issues, prs, gaps };
}
