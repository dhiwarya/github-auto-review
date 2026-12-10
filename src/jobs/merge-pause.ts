import { nowIso, type Db } from '../db.ts';

const KEY = 'auto-merge-paused';
type Pause = { by: string; at: string };

export class MergePause {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  paused(): Pause | null {
    const value = this.db.getKv(KEY);
    return value === null ? null : JSON.parse(value) as Pause;
  }

  set(paused: boolean, by: string): void {
    this.db.setKv(KEY, paused ? JSON.stringify(this.paused() ?? { by, at: nowIso() }) : null);
  }
}
