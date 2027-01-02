import { isConfig, readConfig, toForm } from './algorithmConfig';
import type { Draft, SessionItem, SessionRef } from './contract';
import { isStored, MAX_SELECTED_SESSIONS, sessionKey } from './sessionTasks';

const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const turn = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;

function pointer(row: SessionItem, index?: number) {
  return {
    id: row.session_id, revision: row.stored_revision, turn: index,
    content: row.content_sha256, metadata: row.metadata_sha256,
  };
}

// Browser-persistent state contains references and settings, never previews, generated tasks,
// authorization to use a trace as evidence, plan confirmations or requests to replay.
export function draftReferences(draft: Draft) {
  const target = draft.target;
  const imports = draft.imported ?? draft.restoreSessions;
  return {
    source: draft.source?.source_id,
    // Stable property order across the in-memory writer and restored tab snapshots.
    write: draft.write && {expId:draft.write.expId, round:draft.write.round, candidateHash:draft.write.candidateHash,
      requestId:draft.write.requestId, verifiedVersion:draft.write.verifiedVersion},
    connector: draft.connector, history: draft.history, planRef: draft.planRef, retainedRound: draft.retainedRound,
    backup: target?.backup_ref, backupPath: target?.backup_path, path: target?.path,
    content: draft.benchmark?.content_sha256, split: draft.benchmark?.split_digest,
    target: target && { id: target.target_id, scope: target.scope, version: target.version, binding: target.binding_id },
    bank: draft.benchmark?.benchmark_id, draftOnly:draft.benchmark?.draft_only || undefined,
    // Only an ID, never plan approval. Do not reuse an unconfirmed evidence grant on reload.
    allocation: draft.evidence?.length ? undefined : draft.reservedExpId,
    independent: draft.useExistingBank,
    notice: draft.pendingNoticeBenchmark?.benchmark_id ?? draft.pendingBenchmarkId ?? draft.restoredBenchmarkId,
    ...(readConfig(draft.algorithmForm) && {algorithmConfig:readConfig(draft.algorithmForm)}),
    trainRuns: draft.trainRuns, runs: draft.runs, algorithm: draft.algorithm, mode: draft.mode, concurrency: draft.concurrency,
    sessions: imports?.filter(isStored).map(row => pointer(row, row.turn ?? 0)),
    selected: draft.selectedSessions?.map(row => pointer(row, draft.selectedTurns?.[sessionKey(row)])),
  };
}

// The same canvas can switch targets in a different tab while this tab retains its inputs.
export function inputTarget(target: Draft['target']) {
  return target && JSON.stringify([target.source_id, target.scope, target.target_id, target.binding_id, target.version]);
}

// Keep user-authored overrides in the current tab, separate from the shared resources.
export function draftInputs(draft: Draft) {
  const edits = (draft.imported ?? draft.restoreSessions ?? []).flatMap(row =>
    row.edits ? [{ ...pointer(row, row.turn ?? 0), statement: row.edits.statement, rubric: row.edits.rubric }] : []);
  return {
    source: draft.source?.source_id, target: inputTarget(draft.target),
    edits, goal: draft.improvementGoal, candidate: draft.candidate, editor: draft.bankEditor,
  };
}

function editor(value: unknown): Draft['bankEditor'] {
  if (!record(value) || typeof value.title !== 'string') return;
  const items = (group: unknown) => Array.isArray(group) ? group.flatMap(item =>
    record(item) && typeof item.statement === 'string' && typeof item.rubric === 'string'
      ? [{ statement: item.statement, rubric: item.rubric }] : []) : [];
  return { title: value.title, diagnostic: items(value.diagnostic), holdout: items(value.holdout) };
}

export function restoreDraft(refs: unknown, inputs: unknown): Draft {
  if (!record(refs)) return {};
  const source = text(refs.source);
  const fields = record(inputs) && inputs.source === source ? inputs : {};
  const draft: Draft = {};
  if (source) {
    // Until reconciliation finds the actual authorized source, isSessionFault keeps this offline.
    draft.source = { source_id: source, name: '已选来源', driver: '' };
    const link = refs.connector;
    if (record(link) && link.sourceId === source && typeof link.driver === 'string') {
      draft.connector = {sourceId: source, driver: link.driver, version: text(link.version), name:text(link.name)};
    }
    const write = refs.write;
    if (record(write) && typeof write.expId === 'string' && turn(write.round) && typeof write.candidateHash === 'string' && typeof write.requestId === 'string') {
      draft.write = {expId:write.expId, round:turn(write.round), candidateHash:write.candidateHash, requestId:write.requestId, verifiedVersion:text(write.verifiedVersion)};
    }
    const plan = refs.planRef;
    if (record(plan) && typeof plan.expId === 'string' && typeof plan.planId === 'string' && turn(plan.round)) {
      draft.planRef = {expId: plan.expId, planId: plan.planId, round: turn(plan.round)};
    }
    if (turn(refs.retainedRound)) draft.retainedRound = turn(refs.retainedRound);
    if (refs.history === 'skipped' || refs.history === 'confirmed') draft.history = refs.history;
    const target = refs.target;
    if (record(target) && typeof target.id === 'string' && typeof target.scope === 'string') {
      draft.target = { source_id: source, target_id: target.id, scope: target.scope,
        backup_ref: text(refs.backup), backup_path: text(refs.backupPath), path: text(refs.path), version: text(target.version), binding_id: text(target.binding) };
    }
    const read = (rows: unknown) => {
      const seen = new Set<string>();
      return (Array.isArray(rows) ? rows : []).slice(0, MAX_SELECTED_SESSIONS).flatMap(p => {
        if (!record(p) || typeof p.id !== 'string' || !p.id || seen.has(p.id)) return [];
        seen.add(p.id);
        const row: SessionItem = {
          source_id: source, session_id: p.id, stored_revision: typeof p.revision === 'number' ? p.revision : undefined,
          content_sha256: text(p.content), metadata_sha256: text(p.metadata),
        };
        if (p.revision !== undefined && !isStored(row)) return [];
        return [{ row, index: p.turn === undefined ? undefined : turn(p.turn) }];
      });
    };
    const saved: SessionRef[] = [];
    for (const { row, index = 0 } of read(refs.sessions)) {
      if (!isStored(row)) continue;
      const edit = Array.isArray(fields.edits) && fields.edits.find(item => record(item) &&
        item.id === row.session_id && item.revision === row.stored_revision && item.turn === index &&
        item.content === row.content_sha256 && item.metadata === row.metadata_sha256);
      const ref: SessionRef = { ...row, turn: index };
      if (edit) ref.edits = {
        ...(typeof edit.statement === 'string' ? { statement: edit.statement } : {}),
        ...(typeof edit.rubric === 'string' ? { rubric: edit.rubric } : {}),
      };
      saved.push(ref);
    }
    if (saved.length) draft.restoreSessions = saved;
    if (Array.isArray(refs.selected)) {
      const selection = read(refs.selected);
      draft.selectedSessions = selection.map(({row}) => row);
      draft.selectedTurns = Object.fromEntries(selection.flatMap(({row, index}) =>
        index === undefined ? [] : [[sessionKey(row), index]]));
    }
  }
  if (typeof refs.bank === 'string' && refs.bank) {
    draft.benchmark = { benchmark_id: refs.bank, name: '已选题库', content_sha256: text(refs.content), split_digest: text(refs.split) };
    if (refs.draftOnly===true) draft.benchmark.draft_only=true;
    if (refs.independent === true) draft.useExistingBank = true;
  }
  if (draft.target && draft.benchmark && typeof refs.allocation === 'string' && refs.allocation) {
    draft.reservedExpId = refs.allocation;
  }
  if (typeof refs.notice === 'string' && refs.notice) draft.restoredBenchmarkId = refs.notice;
  if (typeof refs.trainRuns === 'string') draft.trainRuns = refs.trainRuns;
  if (typeof refs.runs === 'string') draft.runs = refs.runs;
  if (isConfig(refs.algorithmConfig)) draft.algorithmForm = toForm(refs.algorithmConfig);
  if (typeof refs.algorithm === 'string') draft.algorithm = refs.algorithm;
  if (typeof refs.concurrency === 'string') draft.concurrency = refs.concurrency;
  if (refs.mode === 'observe' || refs.mode === 'comparison' || refs.mode === 'evolve') draft.mode = refs.mode;
  if (fields.target === inputTarget(draft.target)) {
    if (typeof fields.goal === 'string') draft.improvementGoal = fields.goal;
    if (draft.target && typeof fields.candidate === 'string') draft.candidate = fields.candidate;
  }
  if (fields.editor) draft.bankEditor = editor(fields.editor);
  return draft;
}
