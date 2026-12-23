import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClassifier, type ClassifierDeps } from '../../src/edges/classifier.js';
import { StateStore, RunSummaryWriter } from '../../src/edges/state.js';
import type { CandidatePair } from '../../src/edges/candidate-pairs.js';
import {
  RefusedResponseError,
  TruncatedResponseError,
  withBilledCost,
} from '../../src/providers/errors.js';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'edges-cls-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

function makeDeps(overrides: Partial<ClassifierDeps>): ClassifierDeps {
  const defaultMemoryById = new Map([
    ['a', { id: 'a', content: 'memory A', type: 'context' }],
    ['b', { id: 'b', content: 'memory B', type: 'context' }],
    ['c', { id: 'c', content: 'memory C', type: 'context' }],
  ]);
  return {
    findCandidatePairs: vi.fn().mockResolvedValue([] as CandidatePair[]),
    fetchMemoryById: vi.fn(async (id: string) => defaultMemoryById.get(id) ?? null),
    stage1Filter: vi.fn().mockResolvedValue({ pass: true, comment: '', cost_usd: 0.0005 }),
    stage2Classify: vi.fn().mockResolvedValue({ kind: 'classified', relation: 'related_to', confidence: 0.4, rationale: 'r', cost_usd: 0.018 }),
    insertEdge: vi.fn().mockResolvedValue('edge-id'),
    state: new StateStore(join(tmp, 's.jsonl'), join(tmp, 's.last-run')),
    summaryWriter: new RunSummaryWriter(join(tmp, 'runs')),
    classifierVersion: 'v1-test',
    ...overrides,
  };
}

describe('runClassifier — cost cap', () => {
  it('stops issuing Stage 2 calls once running cost would exceed cap', async () => {
    // 5 pairs, all pass Stage 1, each Stage 2 costs 0.018. Cap 0.05 → 2 Stage-2 calls then stop.
    const pairs: CandidatePair[] = [
      { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
      { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
      { from_id: 'b', to_id: 'c', shared_topics: ['t'], shared_people: [] },
    ];
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs),
      stage1Filter: vi.fn().mockResolvedValue({ pass: true, comment: '', cost_usd: 0.0005 }),
      stage2Classify: vi.fn().mockResolvedValue({ kind: 'classified', relation: 'related_to', confidence: 0.4, rationale: 'r', cost_usd: 0.04 }),
    });
    const summary = await runClassifier({ runId: 'r1', maxCostUsd: 0.05, dryRun: false }, deps);
    expect(summary.hit_cost_cap).toBe(true);
    // First pair: stage1 (0.0005) + stage2 (0.04) = 0.0405 — under cap, both ran
    // Second pair: stage1 would push to 0.0410, then stage2 to 0.081 → would exceed → cap_reached before stage2
    // So Stage 2 was called exactly once.
    expect((deps.stage2Classify as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(summary.total_cost_usd).toBeLessThanOrEqual(0.05);
  });
});

describe('runClassifier — resume', () => {
  it('skips pair_hashes already terminal in the state file for the same run_id', async () => {
    const pairs: CandidatePair[] = [
      { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
      { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
    ];
    const deps = makeDeps({ findCandidatePairs: vi.fn().mockResolvedValue(pairs) });
    // Pre-populate state to mark pair (a,b) as already opus_complete
    const { pairHash } = await import('../../src/edges/state.js');
    await deps.state.append({
      run_id: 'r1',
      pair_hash: pairHash('a', 'b'),
      stage: 'opus_complete',
      timestamp: new Date().toISOString(),
    });
    const summary = await runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps);
    // Stage1 should only be called for the un-skipped pair
    expect((deps.stage1Filter as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(summary.candidate_pairs).toBe(2);
    expect(summary.stage1_total).toBe(1);
  });
});

describe('runClassifier — dry-run', () => {
  it('writes no edges, makes no API calls, returns total_cost_usd=0', async () => {
    const pairs: CandidatePair[] = [
      { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
    ];
    const deps = makeDeps({ findCandidatePairs: vi.fn().mockResolvedValue(pairs) });
    const summary = await runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: true }, deps);
    expect(summary.total_cost_usd).toBe(0);
    expect(summary.edges_written).toBe(0);
    expect((deps.stage1Filter as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((deps.stage2Classify as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((deps.insertEdge as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(existsSync(join(tmp, 's.last-run'))).toBe(false);
  });
});

describe('runClassifier — counter invariants', () => {
  it('stage1_total = stage1_pass + stage1_skip on a mixed run', async () => {
    const pairs: CandidatePair[] = [
      { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
      { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
      { from_id: 'b', to_id: 'c', shared_topics: ['t'], shared_people: [] },
    ];
    // Pair 1 → Stage 1 PASS → Stage 2 classifies related_to (no edge written, confidence 0.4 > 0)
    // Pair 2 → Stage 1 NO → haiku_skip
    // Pair 3 → Stage 1 PASS → pre-Stage-2 cap fires (0.0415 + 0.04 = 0.0815 > 0.045)
    let s1Calls = 0;
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs),
      stage1Filter: vi.fn(async () => {
        s1Calls++;
        // Call 2 (pair 2) → skip; calls 1 and 3 → pass
        return s1Calls === 2
          ? { pass: false, comment: 'no', cost_usd: 0.0005 }
          : { pass: true,  comment: 'ok', cost_usd: 0.0005 };
      }),
      stage2Classify: vi.fn(async () => ({
        kind: 'classified' as const,
        relation: 'related_to' as const,
        confidence: 0.4,
        rationale: 'r',
        cost_usd: 0.04,
      })),
    });
    // Cap = 0.045:
    //   Pair 1: S1 0.0005 (total=0.0005), S2 pre-check 0.0005+0.04=0.0405 ≤ 0.045 → S2 runs, cost 0.04 (total=0.0405)
    //   Pair 2: S1 pre-check 0.0405+0.0005=0.041 ≤ 0.045 → S1 runs, skip, cost 0.0005 (total=0.041)
    //   Pair 3: S1 pre-check 0.041+0.0005=0.0415 ≤ 0.045 → S1 runs, pass, cost 0.0005 (total=0.0415)
    //           S2 pre-check 0.0415+0.04=0.0815 > 0.045 → cap_reached, break
    const summary = await runClassifier({ runId: 'rmix', maxCostUsd: 0.045, dryRun: false }, deps);
    expect(summary.stage1_pass + summary.stage1_skip).toBe(summary.stage1_total);
    expect(summary.stage1_total).toBe(3);
    expect(summary.stage1_pass).toBe(2);
    expect(summary.stage1_skip).toBe(1);
    expect(summary.stage2_total).toBe(1);
    expect(summary.hit_cost_cap).toBe(true);
  });
});

describe('runClassifier — AC10 contradicts-downgrade records terminal stage', () => {
  it('marks AC10-downgraded pairs as terminal (no edge written, opus_complete stage)', async () => {
    const pairs: CandidatePair[] = [
      { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
    ];
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs),
      // Simulate stage2OpusClassify's AC10 guard output
      stage2Classify: vi.fn().mockResolvedValue({
        kind: 'classified', relation: 'none', confidence: 0.85,
        rationale: '[AC10] downgraded contradicts→none for rejection pair',
        cost_usd: 0, downgraded: true,
      }),
    });
    const summary = await runClassifier({ runId: 'r-rej', maxCostUsd: 1, dryRun: false }, deps);
    expect(summary.edges_written).toBe(0);
    // Resume should now find this pair as terminal
    const { pairHash } = await import('../../src/edges/state.js');
    const terminals = await deps.state.terminalPairs('r-rej');
    expect(terminals.has(pairHash('a', 'b'))).toBe(true);
  });
});

describe('runClassifier — a pair the model does not finish (trk-q3t0.7)', () => {
  const pairs: CandidatePair[] = [
    { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
    { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
    { from_id: 'b', to_id: 'c', shared_topics: ['t'], shared_people: [] },
  ];
  const details = { provider: 'anthropic' as const, cost_usd: 0.002 };

  it('skips the pair, keeps its cost, and classifies the others', async () => {
    const { pairHash } = await import('../../src/edges/state.js');
    const pass = { pass: true, comment: '', cost_usd: 0.0005 };
    const classified = {
      kind: 'classified', relation: 'supports', confidence: 0.9, rationale: 'r', cost_usd: 0.01,
    };
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs),
      stage1Filter: vi.fn()
        .mockRejectedValueOnce(new RefusedResponseError(details))
        .mockResolvedValue(pass),
      stage2Classify: vi.fn()
        .mockRejectedValueOnce(new TruncatedResponseError(details))
        .mockResolvedValue(classified),
    });
    const summary = await runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps);
    expect(summary.edges_written).toBe(1);
    expect(summary.completion_failures).toEqual({
      truncated: 1, refused: 1, schema_enforcement_failed: 0,
    });
    expect(summary.total_cost_usd).toBeCloseTo(0.002 + 0.0005 + 0.002 + 0.0005 + 0.01, 8);

    // On resume: the refused pair is done, the truncated one is tried again.
    const terminal = await deps.state.terminalPairs('r1');
    expect(terminal.has(pairHash('a', 'b'))).toBe(true);
    expect(terminal.has(pairHash('a', 'c'))).toBe(false);
  });

  it('still aborts on a transport error', async () => {
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs.slice(0, 1)),
      stage1Filter: vi.fn().mockRejectedValue(new Error('upstream 503')),
    });
    await expect(
      runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps),
    ).rejects.toThrow('upstream 503');
  });
});

describe('runClassifier — resuming a run that hit its cost cap (trk-q3t0.7)', () => {
  const pairs: CandidatePair[] = [
    { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
    { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
    { from_id: 'b', to_id: 'c', shared_topics: ['t'], shared_people: [] },
  ];

  it('finishes the capped pair with a larger budget, without paying for its stage 1 again', async () => {
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue(pairs),
      stage1Filter: vi.fn().mockResolvedValue({ pass: true, comment: '', cost_usd: 0.001 }),
      stage2Classify: vi.fn().mockResolvedValue({
        kind: 'classified', relation: 'supports', confidence: 0.9, rationale: 'r', cost_usd: 0.02,
      }),
    });
    // Pair 1 costs 0.021. Pair 2 pays for stage 1, then stage 2 would pass the cap.
    const first = await runClassifier({ runId: 'r1', maxCostUsd: 0.03, dryRun: false }, deps);
    expect(first).toMatchObject({ hit_cost_cap: true, edges_written: 1, stage1_total: 2 });

    const second = await runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps);
    expect(second.edges_written).toBe(2);
    expect(deps.stage1Filter).toHaveBeenCalledTimes(3); // once per pair over both runs
    expect(deps.stage2Classify).toHaveBeenCalledTimes(3);
    expect(second.total_cost_usd).toBeCloseTo(0.001 + 2 * 0.02, 8);
    expect(second.stage1_pass + second.stage1_skip).toBe(second.stage1_total);

    const third = await runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps);
    expect(third.total_cost_usd).toBe(0);
  });
});

describe('runClassifier — cost of a run that aborts (trk-q3t0.7)', () => {
  it('writes a summary with everything billed, then rethrows', async () => {
    const deps = makeDeps({
      findCandidatePairs: vi.fn().mockResolvedValue([
        { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
      ]),
      stage1Filter: vi.fn().mockResolvedValue({ pass: true, comment: '', cost_usd: 0.001 }),
      stage2Classify: vi.fn().mockRejectedValue(withBilledCost(new Error('upstream 503'), 0.02)),
    });
    await expect(
      runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps),
    ).rejects.toThrow('upstream 503');
    const summary = JSON.parse(readFileSync(join(tmp, 'runs', 'r1.json'), 'utf-8'));
    expect(summary.error).toContain('upstream 503');
    expect(summary.total_cost_usd).toBeCloseTo(0.021, 8);
  });

  it('lets the calls already in flight finish and counts them', async () => {
    let calls = 0;
    const deps = makeDeps({
      concurrencyLimit: 2,
      findCandidatePairs: vi.fn().mockResolvedValue([
        { from_id: 'a', to_id: 'b', shared_topics: ['t'], shared_people: [] },
        { from_id: 'a', to_id: 'c', shared_topics: ['t'], shared_people: [] },
        { from_id: 'b', to_id: 'c', shared_topics: ['t'], shared_people: [] },
      ]),
      stage1Filter: vi.fn(async () => {
        if (++calls === 1) throw new Error('upstream 503');
        await new Promise((r) => setTimeout(r, 20));
        return { pass: false, comment: '', cost_usd: 0.004 };
      }),
    });
    await expect(
      runClassifier({ runId: 'r1', maxCostUsd: 1, dryRun: false }, deps),
    ).rejects.toThrow('upstream 503');
    expect(calls).toBe(2); // nothing new was started after the failure
    const summary = JSON.parse(readFileSync(join(tmp, 'runs', 'r1.json'), 'utf-8'));
    expect(summary.total_cost_usd).toBeCloseTo(0.004, 8);
  });
});
