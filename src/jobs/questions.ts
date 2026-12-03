import { bus } from '../bus.ts';
import { nowIso, type Db } from '../db.ts';
import { rateLimited, type GitHub } from '../github/client.ts';
import { isOwnComment } from '../github/publish.ts';
import type { RepoWatcher } from '../github/watch.ts';
import type { SettingsStore } from '../settings.ts';
import type { Question } from '../types.ts';

const CHECK_EVERY_MS = 60_000;

export function mentions(text: string, me: string): boolean {
  const prose: string[] = [];
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*>/.test(line)) {
      prose.push('');
      continue;
    }
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      prose.push('');
      continue;
    }
    prose.push(line);
  }

  const login = me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = new RegExp(`(?<![A-Za-z0-9_/.-])@${login}(?![A-Za-z0-9_-])`, 'i');
  // A code span closes with the same number of backticks, even across lines in a paragraph.
  return prose.join('\n').split(/\n[ \t]*\n/).some((paragraph) =>
    mention.test(paragraph.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')),
  );
}

export class QuestionWatcher {
  private readonly gh: GitHub;
  private readonly cfg: SettingsStore;
  private readonly db: Db;
  private readonly lastChecked = new Map<string, number>();

  constructor(gh: GitHub, cfg: SettingsStore, db: Db) {
    this.gh = gh;
    this.cfg = cfg;
    this.db = db;
  }

  async check(repos: string[], watcher: RepoWatcher): Promise<void> {
    for (const repo of repos) {
      if (!this.cfg.forRepo(repo).answers.enabled) continue;
      const key = repo.toLowerCase();
      const now = Date.now();
      if (now - (this.lastChecked.get(key) ?? -Infinity) < CHECK_EVERY_MS) continue;
      this.lastChecked.set(key, now);
      try {
        await this.checkRepo(repo, `questions_cursor:${key}`, new Date(now).toISOString(), watcher);
      } catch (err) {
        if (rateLimited(err)) throw err;
        console.error(`[questions] ${repo}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  private async checkRepo(repo: string, key: string, now: string, watcher: RepoWatcher) {
    const since = this.db.getKv(key);
    if (!since) {
      this.db.setKv(key, now);
      return;
    }

    const comments = await watcher.issueComments(repo, since);
    const issues = await watcher.issuesSince(repo, since);
    if (!comments.length && !issues.length) return;

    const sinceMs = Date.parse(since);
    const me = this.gh.me.toLowerCase();
    const detectedAt = nowIso();
    let nextSince = since;
    let nextSinceMs = sinceMs;
    const inserted: string[] = [];
    // Keep the batch and its cursor together, so a failed check can retry the same window.
    this.db.sql.exec('BEGIN');
    try {
      for (const item of [...comments, ...issues]) {
        const updatedAt = Date.parse(item.updated_at);
        if (updatedAt > nextSinceMs) {
          nextSince = item.updated_at;
          nextSinceMs = updatedAt;
        }
        const comment = 'issue_url' in item;
        if (!comment && 'pull_request' in item) continue;
        // At or after the cursor: timestamps are to the second, and repeats are ignored by the
        // table's unique keys, so nothing posted in the cursor's own second is missed.
        if (!(Date.parse(item.created_at) >= sinceMs)) continue;
        const author = item.user?.login ?? '';
        const login = author.toLowerCase();
        const body = item.body;
        if (!author || login === me || login.endsWith('[bot]') || !body || isOwnComment(body) || !mentions(body, me)) continue;
        const number = comment ? Number(/\/(\d+)$/.exec(item.issue_url)?.[1]) : item.number;
        if (!number) continue;
        const result = this.db.run(
          `INSERT OR IGNORE INTO questions (repo, number, is_pr, source, comment_id, author, url, title, body, asked_at, detected_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          repo, number, comment && item.html_url.includes('/pull/') ? 1 : 0, comment ? 'comment' : 'issue',
          comment ? item.id : null, author, item.html_url, comment ? '' : item.title, body.slice(0, 4000), item.created_at, detectedAt,
        );
        if (result.changes) inserted.push(`[questions] ${repo}#${number}: @${author} asked (${item.html_url})`);
      }
      if (nextSince !== since) this.db.setKv(key, nextSince);
      this.db.sql.exec('COMMIT');
    } catch (err) {
      this.db.sql.exec('ROLLBACK');
      throw err;
    }
    if (nextSince !== since) watcher.forgetQuestionPages(repo, nextSince);
    for (const message of inserted) console.log(message);
    if (inserted.length) bus.questionsChanged();
  }

  rows(limit = 200): Question[] {
    return this.db.all<Question>('SELECT * FROM questions ORDER BY asked_at DESC, id DESC LIMIT ?', limit);
  }
}
