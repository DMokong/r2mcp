import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CompletionFailure, CompletionFailureCounts } from '../completion-failures.js';

export interface StageRecord {
  run_id: string;
  pair_hash: string;
  stage:
    | 'haiku_pass'
    | 'haiku_skip'
    | 'opus_complete'
    | 'cap_reached'
    | 'rejection_skip'
    /** The model declined the pair; asking again would not change that. */
    | 'refused'
    /** The reply was cut off or malformed; a resume tries the pair again. */
    | 'completion_failed';
  timestamp: string;
  cost_usd?: number;
  edge_id?: string;
  failure?: CompletionFailure;
}

const TERMINAL_STAGES: ReadonlySet<StageRecord['stage']> = new Set([
  'opus_complete',
  'haiku_skip',
  'rejection_skip',
  'refused',
]);

export function pairHash(idA: string, idB: string): string {
  const [first, second] = [idA, idB].sort();
  return createHash('sha256').update(`${first}|${second}`).digest('hex').slice(0, 16);
}

/** What an earlier part of a run already settled, by pair_hash. */
export interface RunProgress {
  /** Finished pairs, not to be classified again. */
  terminal: Set<string>;
  /** Pairs whose stage 1 passed and is paid for; stage 2 may still be due. */
  stage1Passed: Set<string>;
}

export class StateStore {
  constructor(
    private readonly path: string,
    private readonly lastRunPath?: string,
  ) {}

  async append(record: StageRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(record) + '\n', 'utf-8');
  }

  async markActiveRun(runId: string): Promise<void> {
    if (!this.lastRunPath) return;
    await mkdir(dirname(this.lastRunPath), { recursive: true });
    await writeFile(this.lastRunPath, runId, 'utf-8');
  }

  /**
   * Read all terminal stage records for a run_id, returning the set of pair_hashes
   * that should NOT be re-classified on resume. Tolerates a truncated final line
   * (jsonl partial write from a hard kill).
   */
  async terminalPairs(runId: string): Promise<Set<string>> {
    return (await this.progress(runId)).terminal;
  }

  /** Like terminalPairs, plus the pairs that need only stage 2. */
  async progress(runId: string): Promise<RunProgress> {
    const terminal = new Set<string>();
    const stage1Passed = new Set<string>();
    if (!existsSync(this.path)) return { terminal, stage1Passed };
    const raw = await readFile(this.path, 'utf-8');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      // The final element of split is '' when the file ends in '\n' (good).
      // If the file does NOT end in '\n', the final element is a partial line —
      // skip it because it was truncated mid-write.
      if (i === lines.length - 1 && !raw.endsWith('\n')) continue;
      try {
        const rec = JSON.parse(line) as StageRecord;
        if (rec.run_id !== runId) continue;
        if (TERMINAL_STAGES.has(rec.stage)) terminal.add(rec.pair_hash);
        else if (rec.stage === 'haiku_pass') stage1Passed.add(rec.pair_hash);
      } catch {
        // Defensive: skip malformed line rather than crash on resume
        continue;
      }
    }
    return { terminal, stage1Passed };
  }
}

export interface RunSummary {
  run_id: string;
  started_at: string;
  ended_at: string;
  candidate_pairs: number;
  stage1_total: number;
  stage1_pass: number;
  stage1_skip: number;
  stage2_total: number;
  stage2_classified: number;
  edges_written: number;
  total_cost_usd: number;
  hit_cost_cap: boolean;
  /** Pairs skipped because the model did not finish its reply, by reason. */
  completion_failures?: CompletionFailureCounts;
  error?: string;
  /** Active LLM provider (D.R3, surfaces in run summary). */
  provider?: string;
}

export class RunSummaryWriter {
  constructor(private readonly dir: string) {}

  async write(summary: RunSummary): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${summary.run_id}.json`);
    await writeFile(path, JSON.stringify(summary, null, 2), 'utf-8');
    return path;
  }
}
