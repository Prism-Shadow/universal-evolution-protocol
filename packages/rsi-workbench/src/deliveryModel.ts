import type { Overview } from './contract';
import type {
  ApplyEligibility,
  ClassifiedWriteError,
  ConfirmationTargetInfo,
  LegacySkillRollbackRequestBody,
  NextRoundGate,
  PendingDeployState,
  PendingRollbackState,
  PendingWriteState,
  RollbackEligibility,
  TargetRollbackRequestBody,
} from './deliveryTypes';
import { isRoundRolledBack, type ReportStatusView } from './reportModel';
import type {
  BindingVersion,
  WriteReceipt,
  ExperimentDetail,
  ExperimentRoundSummary,
  RoundReport,
  SessionPermissions,
  TargetVersionRow,
} from './reportTypes';

export function stableDeployRequestId(
  expId: string,
  round: number,
  candidateHash: string,
): string {
  const shortHash = (candidateHash || 'none').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'none';
  return `dep-${expId}-r${round}-${shortHash}`;
}

export function stableRollbackRequestId(
  expId: string,
  round: number,
  restoreRef: string,
): string {
  const shortRef = (restoreRef || 'none').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'none';
  return `rbk-${expId}-r${round}-${shortRef}`;
}

export function resolveCandidateHash(
  roundSummary: ExperimentRoundSummary | undefined,
  report: RoundReport | null | undefined,
): string | null {
  if (roundSummary?.candidate_hash) return roundSummary.candidate_hash;
  if (roundSummary?.candidate_binding?.candidate_digest) {
    return roundSummary.candidate_binding.candidate_digest;
  }
  if (roundSummary?.candidate_binding?.digest) {
    return roundSummary.candidate_binding.digest;
  }
  const selectedIdx = report?.selected_attempt;
  if (typeof selectedIdx === 'number' && Array.isArray(report?.attempts)) {
    const attempt = report.attempts[selectedIdx - 1];
    if (attempt?.candidate_hash) return attempt.candidate_hash;
  }
  return null;
}

export function isProjectExperiment(detail: ExperimentDetail | null | undefined): boolean {
  if (!detail) return false;
  return detail.project != null || detail.exp_id.startsWith('exp_p_');
}

export function resolveConfirmationTargetInfo(
  detail: ExperimentDetail | null | undefined,
  overview: Overview | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
  report: RoundReport | null | undefined,
): ConfirmationTargetInfo {
  const sourceId = detail?.source_id ?? '';
  const sourceObj = overview?.sources.find((s) => s.source_id === sourceId);
  const replica = detail?.target_replica;
  const targetObj = overview?.targets.find(
    (t) =>
      t.source_id === sourceId &&
      (t.target_id === (replica?.target_id ?? detail?.target_id) ||
        t.binding_id === (replica?.binding_id ?? detail?.binding_id)),
  );

  const scope = replica?.scope ?? detail?.scope ?? targetObj?.scope ?? 'default';
  const targetId = replica?.target_id ?? detail?.target_id ?? targetObj?.target_id ?? detail?.skill_name ?? 'default';
  const bindingId =
    replica?.binding_id ??
    detail?.binding_id ??
    targetObj?.binding_id ??
    roundSummary?.write_receipt?.binding_id ??
    roundSummary?.candidate_binding?.binding_id ??
    targetId;

  const locator =
    roundSummary?.write_receipt?.locator ??
    replica?.locator ??
    (detail?.skill_name ? `skills/${detail.skill_name}/SKILL.md` : targetId);

  const baseBinding = roundSummary?.base_binding;
  const candBinding = roundSummary?.candidate_binding;
  const candidateHash = resolveCandidateHash(roundSummary, report);

  const beforeText =
    report?.before ??
    (typeof roundSummary?.base_value === 'string' ? roundSummary.base_value : null);
  const candidateText =
    report?.candidate ??
    (typeof roundSummary?.candidate_value === 'string' ? roundSummary.candidate_value : null);

  return {
    sourceId,
    sourceName: sourceObj?.name ?? (sourceId || '未知来源'),
    driver: sourceObj?.driver ?? 'unknown',
    scope,
    targetId,
    bindingId,
    locator,
    baseDigest: baseBinding?.digest ?? replica?.current_version?.digest ?? null,
    baseGeneration: baseBinding?.generation ?? replica?.current_version?.generation ?? null,
    candidateDigest: candBinding?.digest ?? candidateHash,
    candidateGeneration: candBinding?.generation ?? null,
    candidateHash,
    restoreRef:
      roundSummary?.write_receipt?.restore_ref ??
      roundSummary?.deployed?.restore_ref ??
      roundSummary?.deployed?.backup_id ??
      null,
    liveVersion: replica?.live_version ?? null,
    liveSyncState: replica?.live_sync_state ?? null,
    beforeText,
    candidateText,
  };
}

export function evaluateApplyEligibility(
  report: RoundReport | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
  permissions: SessionPermissions,
  status: ReportStatusView,
): ApplyEligibility {
  const candidateHash = resolveCandidateHash(roundSummary, report);
  const blockers = [...(report?.blockers ?? []), ...(roundSummary?.blockers ?? [])];

  if (report?.gate_policy === 'holdout_mean_gt_3pp_v1') {
    const split = report.statistics?.holdout;
    const pair = split?.comparisons.find(c => c.attempt === report.selected_attempt);
    if (report.gate !== 'approved' || !report.proof_issued || !report.proof_valid || report.can_apply === false ||
        !candidateHash || !split?.planned_cases || !pair || pair.paired_cases !== split.planned_cases ||
        !pair.baseline || !pair.candidate || pair.mean_delta == null || !(pair.mean_delta > 3) ||
        [pair.baseline,pair.candidate].some(side => side.scored_trials !== split.planned_cases * report.runs_per_case)) {
      return {allowed:false, isReadyToApply:false, canOverride:false, candidateHash, blockers,
        reason:'需要完整配对、有效凭证和独立测试均分绝对提升超过 3 个百分点。'};
    }
  }

  if (status.isRunning || status.isPaused) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: '当前轮次尚未结束，不可应用',
    };
  }

  if (status.isApplied) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: '当前轮次候选版本已应用',
    };
  }

  if (status.isRolledBack) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: '当前轮次已回滚',
    };
  }

  if (status.isComparison || status.isObserve) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: status.isComparison ? '只读对照模式不可写回' : '仅观察模式不可写回',
    };
  }

  if (status.isPushOnly) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: 'Push-only 来源不可在线写回，请导出 Proof Bundle 并在源仓库验证应用',
    };
  }

  if (!candidateHash) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash: null,
      blockers,
      reason: '没有可写回的候选版本哈希',
    };
  }

  if (status.verdictKind === 'inconclusive') {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: '目标执行结果无法确认或证明失效，严禁应用',
    };
  }

  if (!status.holdoutTested) {
    return {
      allowed: false,
      isReadyToApply: false,
      canOverride: false,
      candidateHash,
      blockers,
      reason: '缺少独立测试集（Holdout）测试结果，不可应用',
    };
  }

  if (status.verdictKind === 'ready_apply' && status.gate === 'approved') {
    if (!status.proofIssued || !status.proofValid) {
      return {
        allowed: false,
        isReadyToApply: false,
        canOverride: false,
        candidateHash,
        blockers,
        reason: status.proofIssued ? '验证证明已过期，不可应用' : '缺少验证证明（Proof）',
      };
    }

    if (blockers.length > 0) {
      return {
        allowed: false,
        isReadyToApply: false,
        canOverride: false,
        candidateHash,
        blockers,
        reason: `存在阻断项：${blockers[0]}`,
      };
    }

    if (!permissions.canDeploy) {
      return {
        allowed: false,
        isReadyToApply: true,
        canOverride: false,
        candidateHash,
        blockers,
        reason: '当前权限缺少写回许可（需要 skills:deploy_approved）',
      };
    }

    return {
      allowed: true,
      isReadyToApply: true,
      canOverride: false,
      candidateHash,
      blockers: [],
      reason: null,
    };
  }


  return {
    allowed: false,
    isReadyToApply: false,
    canOverride: false,
    candidateHash,
    blockers,
    reason: status.gate === 'rejected' ? '独立测试未通过验收门槛' : '当前状态不满足应用条件',
  };
}

export function sameBindingVersion(a?: BindingVersion, b?: BindingVersion): boolean {
  return a?.binding_id === b?.binding_id && a?.digest === b?.digest && a?.generation === b?.generation;
}

// A rollback restores the bytes but advances the generation. Only the server's
// confirmed rollback receipt can replace the original optimistic lock.
function rollbackExpectedCurrent(
  detail: ExperimentDetail, write: WriteReceipt,
): BindingVersion | undefined {
  const replica = detail.target_replica;
  const live = replica?.current_version;
  const applied = write.applied_version;
  const binding = write.binding_id;
  if (!binding || !write.restore_ref || !applied?.digest || applied.binding_id !== binding ||
      !Number.isSafeInteger(applied.generation) || applied.generation < 0 ||
      (write.previous_version && write.previous_version.binding_id !== binding) ||
      (detail.binding_id && detail.binding_id !== binding) ||
      (replica && (replica.binding_id !== binding || (detail.scope && replica.scope !== detail.scope) ||
        (detail.target_kind && replica.kind && detail.target_kind !== replica.kind) ||
        (detail.target_id && replica.target_id !== detail.target_id)))) return;

  // Older servers may not return a replica. Keep the original CAS in that case.
  if (!live || sameBindingVersion(live, applied)) return applied;

  const last = replica?.last_rollback_receipt;
  const restored = last?.applied_version;
  const previous = last?.previous_version;
  if (last?.binding_id !== binding || !last.restore_ref || last.restore_ref === write.restore_ref ||
      previous?.binding_id !== binding || !previous.digest || !Number.isSafeInteger(previous.generation) ||
      previous.generation <= applied.generation || restored?.binding_id !== binding ||
      !Number.isSafeInteger(restored.generation) || restored.generation !== previous.generation + 1 ||
      restored.digest !== applied.digest || !sameBindingVersion(live, restored)) return;
  return restored;
}

export function evaluateRollbackEligibility(
  detail: ExperimentDetail | null | undefined,
  roundSummary: ExperimentRoundSummary | undefined,
  permissions: SessionPermissions,
  status: ReportStatusView,
): RollbackEligibility {
  const restoreRef =
    roundSummary?.write_receipt?.restore_ref ??
    roundSummary?.deployed?.restore_ref ??
    roundSummary?.deployed?.backup_id ??
    null;

  const useTargetsMode = Boolean(
    roundSummary?.write_receipt?.restore_ref ||
    roundSummary?.deployed?.restore_ref ||
    (detail?.scope && detail.scope !== 'default') ||
    (detail?.target_kind && detail.target_kind !== 'skill') ||
    (detail?.operation && detail.operation !== 'bind_artifact') ||
    detail?.target_id?.includes('#'),
  );
  const mode: 'targets' | 'skills' = useTargetsMode ? 'targets' : 'skills';

  if (status.isRolledBack) {
    return { allowed: false, mode, restoreRef, reason: '当前版本已经回滚' };
  }

  if (!status.isApplied) {
    return { allowed: false, mode, restoreRef, reason: '当前版本尚未应用，无需回滚' };
  }

  if (status.isPushOnly) {
    return { allowed: false, mode, restoreRef, reason: 'Push-only 来源需在源侧自行回滚' };
  }

  if (!permissions.canRollback) {
    return { allowed: false, mode, restoreRef, reason: '缺少回滚权限（需要 skills:rollback）' };
  }

  if (useTargetsMode && !roundSummary?.write_receipt?.applied_version) {
    return { allowed: false, mode, restoreRef, reason: '缺少写回版本回执，无法安全回滚。' };
  }
  if (!restoreRef) {
    return { allowed: false, mode, restoreRef: null, reason: '缺少恢复点凭证（restore_ref / backup_id）' };
  }

  if (useTargetsMode) {
    const expectedCurrent = detail && roundSummary?.write_receipt &&
      rollbackExpectedCurrent(detail, roundSummary.write_receipt);
    if (!expectedCurrent) {
      return { allowed: false, mode, restoreRef, reason: '当前版本与写回或回滚回执不一致，请刷新并核对目标。' };
    }
    return { allowed: true, mode, restoreRef, expectedCurrent, reason: null };
  }
  return { allowed: true, mode, restoreRef, reason: null };
}

export function rollbackRetryLabel(mode: 'targets' | 'skills'): string {
  return mode === 'skills' ? '重新尝试回滚' : '用原请求号重试回滚';
}

export function buildRollbackPayload(
  detail: ExperimentDetail,
  roundSummary: ExperimentRoundSummary | undefined,
  eligibility: RollbackEligibility,
  reason: string,
  requestId: string,
): { mode: 'targets'; body: TargetRollbackRequestBody } | { mode: 'skills'; body: LegacySkillRollbackRequestBody } {
  const restoreRef = eligibility.restoreRef ?? '';
  if (eligibility.mode === 'targets') {
    const scope = detail.target_replica?.scope ?? detail.scope ?? 'default';
    const receipt = roundSummary?.write_receipt;
    if (!receipt?.applied_version || receipt.restore_ref !== restoreRef) {
      throw new Error('恢复点与写回回执不一致，请刷新报告。');
    }
    const bindingId = receipt.binding_id;
    const expectedCurrent = rollbackExpectedCurrent(detail, receipt);
    const confirmed = eligibility.expectedCurrent;
    if (!expectedCurrent || (confirmed && !sameBindingVersion(confirmed, expectedCurrent))) {
      throw new Error('回滚前目标版本已变化，请刷新报告并重新确认。');
    }

    return {
      mode: 'targets',
      body: {
        scope,
        binding_id: bindingId,
        restore_ref: restoreRef,
        expected_current: expectedCurrent,
        reason: reason.trim() || 'Workbench rollback confirmation',
        request_id: requestId,
      },
    };
  }

  const skillName = detail.skill_name ?? detail.target_id ?? 'default';
  const expectedHash =
    roundSummary?.candidate_hash ??
    roundSummary?.write_receipt?.applied_version?.digest ??
    '';

  return {
    mode: 'skills',
    body: {
      backup_id: restoreRef,
      expected_current_hashes: {
        [skillName]: expectedHash,
      },
    },
  };
}

export function evaluateNextRoundGate(
  detail: ExperimentDetail | null | undefined,
  report: RoundReport | null | undefined,
  round: number,
  permissions: SessionPermissions,
  status: ReportStatusView,
  applyEligibility: ApplyEligibility,
  pendingDeploy: PendingDeployState | null | undefined,
  pendingRollback?: PendingRollbackState | null,
): NextRoundGate {
  const isProjectPlan = isProjectExperiment(detail);
  if (isProjectPlan) {
    return {
      allowed: false,
      isProjectPlan: true,
      reason: '专用项目计划仅对应第 1 轮，如需继续优化请新建下一轮计划（自动保留历史关联）',
    };
  }

  if (!detail || !report) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '正在等待实验详情与本轮报告加载完成，暂不可开启下一轮',
    };
  }

  if (!permissions.canRun) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '当前权限缺少运行许可（需要 experiment:run）',
    };
  }

  if (round !== detail.current_round) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: `当前正在回看第 ${round} 轮，请切回最新第 ${detail.current_round} 轮再开启下一轮`,
    };
  }

  if (status.isRunning || status.isPaused) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: status.isPaused
        ? '当前轮次处于暂停状态，请先恢复或中止后再开启下一轮'
        : '当前轮次仍在运行中，暂不可开启下一轮',
    };
  }

  if (status.verdictKind === 'untested') {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '当前轮次尚未完成验证，暂不可开启下一轮',
    };
  }

  if (applyEligibility.isReadyToApply) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '当前有待确认应用的通过版本，请先确认写回或处理完毕后再开启下一轮',
    };
  }

  if (
    pendingDeploy &&
    (pendingDeploy.phase === 'submitting' ||
      pendingDeploy.phase === 'reconciling' ||
      pendingDeploy.phase === 'uncertain' ||
      pendingDeploy.phase === 'conflict')
  ) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '当前写回确认或超时查单尚未结束，暂不可开启下一轮',
    };
  }

  if (
    pendingRollback &&
    (pendingRollback.phase === 'submitting' ||
      pendingRollback.phase === 'reconciling' ||
      pendingRollback.phase === 'uncertain' ||
      pendingRollback.phase === 'conflict')
  ) {
    return {
      allowed: false,
      isProjectPlan: false,
      reason: '当前回滚确认或查单尚未结束，暂不可开启下一轮',
    };
  }

  return {
    allowed: true,
    isProjectPlan: false,
    reason: null,
  };
}

export function classifyWriteError(error: unknown): ClassifiedWriteError {
  const obj = (error && typeof error === 'object' ? error : null) as Record<string, unknown> | null;
  const name = typeof obj?.name === 'string' ? obj.name : '';
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof obj?.message === 'string'
        ? obj.message
        : String(error ?? '未知错误');

  let status: number | null = null;
  if (typeof obj?.status === 'number') status = obj.status;
  else if (typeof obj?.httpStatus === 'number') status = obj.httpStatus;
  else {
    const m = /\bHTTP\s+(\d{3})\b/i.exec(rawMessage);
    if (m?.[1]) status = Number(m[1]);
  }

  const code = typeof obj?.code === 'string' ? obj.code : null;
  const lower = `${code ?? ''} ${rawMessage}`.toLowerCase();

  if (
    status === 409 ||
    lower.includes('version_conflict') ||
    lower.includes('binding_conflict') ||
    lower.includes('candidate_hash_mismatch') ||
    lower.includes('stale_target') ||
    lower.includes('conflict')
  ) {
    return {
      kind: 'conflict',
      status,
      code,
      message: rawMessage,
    };
  }

  if (
    status === 403 ||
    lower.includes('forbidden') ||
    lower.includes('insufficient_scope') ||
    lower.includes('permission')
  ) {
    return {
      kind: 'permission_denied',
      status,
      code,
      message: rawMessage,
    };
  }

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    name === 'TypeError' ||
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('超时') ||
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('econnreset') ||
    lower.includes('l3_unreachable') ||
    lower.includes('source_unavailable')
  ) {
    return {
      kind: 'uncertain',
      status,
      code,
      message: rawMessage,
    };
  }

  if (status === 400 || status === 422) {
    return {
      kind: 'validation',
      status,
      code,
      message: rawMessage,
    };
  }

  return {
    kind: 'other',
    status,
    code,
    message: rawMessage,
  };
}

export interface ReconcileResult {
  settled: boolean;
  outcome: 'confirmed' | 'rolled_back' | 'conflict_external' | 'not_found_yet';
  message: string;
}

const revertedMessage = '本轮曾写回，但已回滚。当前未应用本轮候选。';

// A successful idempotent replay can return a historical receipt after a rollback.
export function writeNotice(action: 'deploy' | 'rollback' | 'replay', status: ReportStatusView, message?: string) {
  if (action !== 'rollback' && status.isRolledBack) return { tone: 'warn', message: revertedMessage };
  if (action === 'replay') return { tone: 'info', message: '收到历史写回回执，未再次写入。请刷新核对当前版本。' };
  if (action === 'deploy' ? !status.isApplied : !status.isRolledBack) {
    return { tone: 'warn', message: '报告尚未确认本次操作的结果，请刷新后核对，避免重复操作。' };
  }
  return { tone: 'good', message: message ?? (action === 'deploy' ? '已确认写回目标并记录回滚点。' : '已回滚到写回前版本。') };
}

export function writeFailure(operation: '写回' | '回滚', error: unknown) {
  const { kind, status, message } = classifyWriteError(error);
  const phase = kind === 'conflict' || kind === 'uncertain' ? kind : 'error';
  const http = status == null ? '' : `（HTTP ${status}）`;
  return {
    phase,
    status: status ?? undefined,
    lastCheckedAt: null,
    checkError: undefined,
    message: phase === 'conflict'
      ? `${operation}冲突${http}，已停止操作。请核对目标版本和执行条件。${message}`
      : phase === 'uncertain'
        ? `${operation}结果未明${http}，请先查单确认。${message}`
        : message,
  } as const;
}

// A successful read with no receipt cannot turn a rejected write into a retryable one.
export function checkedWrite<T extends PendingWriteState>(pending: T, result: ReconcileResult): T | null {
  if (result.outcome === 'confirmed' || result.outcome === 'rolled_back') return null;
  const conflict = result.outcome === 'conflict_external';
  return {
    ...pending,
    phase: conflict ? 'conflict' : pending.phase,
    message: conflict || pending.phase === 'uncertain' ? result.message : pending.message,
    lastCheckedAt: new Date().toLocaleTimeString(),
    checkError: undefined,
  };
}

export function canRetryWrite(pending: PendingWriteState): boolean {
  return pending.phase === 'uncertain' && Boolean(pending.lastCheckedAt) && !pending.checkError;
}

// A refresh can confirm a receipt, but an incomplete read is not an explicit lookup.
export function refreshedWrite<T extends PendingWriteState>(pending: T, result: ReconcileResult): T | null {
  if (pending.phase !== 'uncertain') return pending;
  if (result.settled) return checkedWrite(pending, result);
  return { ...pending, lastCheckedAt: null, message: '刷新尚未确认操作结果，请重新查单。' };
}

export function reconcileDeployFromState(
  detail: ExperimentDetail | null | undefined,
  report: RoundReport | null | undefined,
  round: number,
  expectedRequestId: string,
  expectedCandidateHash: string,
): ReconcileResult {
  const roundSummary = detail?.rounds?.find((r) => r.round === round);
  const deployed = roundSummary?.deployed;
  const receipt = roundSummary?.write_receipt;

  if (isRoundRolledBack(detail, report, roundSummary)) {
    return { settled: true, outcome: 'rolled_back', message: revertedMessage };
  }

  if (report?.gate_policy === 'holdout_mean_gt_3pp_v1' || detail?.gate_policy === 'holdout_mean_gt_3pp_v1') {
    const applied = receipt?.applied_version;
    const current = detail?.target_replica?.current_version;
    if (!applied || !current || !receipt.restore_ref || !applied.digest || !applied.binding_id) {
      return {settled:false,outcome:'not_found_yet',message:'等待写回凭据与版本回读，不可重复提交。'};
    }
    if ((deployed?.request_id && deployed.request_id !== expectedRequestId) ||
        resolveCandidateHash(roundSummary, report) !== expectedCandidateHash ||
        applied.binding_id !== receipt.binding_id || applied.generation !== current.generation ||
        applied.binding_id !== current.binding_id || applied.digest !== current.digest) {
      return {settled:true,outcome:'conflict_external',message:'写回回执与目标版本不一致，已停止操作。'};
    }
    return {settled:true,outcome:'confirmed',message:'回执与目标副本版本一致。'};
  }

  if (deployed?.request_id && deployed.request_id === expectedRequestId) {
    return {
      settled: true,
      outcome: 'confirmed',
      message: '已查单确认：目标写回已成功落盘并记录凭据。',
    };
  }

  if (report?.applied || Boolean(deployed) || Boolean(receipt)) {
    const appliedDigest =
      receipt?.applied_version?.digest ??
      roundSummary?.candidate_binding?.digest ??
      roundSummary?.candidate_hash;
    if (!appliedDigest || !expectedCandidateHash || appliedDigest === expectedCandidateHash) {
      return {
        settled: true,
        outcome: 'confirmed',
        message: '已查单确认：服务端已记录本轮应用结果。',
      };
    }
    return {
      settled: true,
      outcome: 'conflict_external',
      message: '查单发现目标已被其他版本或外部操作更新，未继续覆盖。',
    };
  }

  const replicaDigest = detail?.target_replica?.current_version?.digest;
  const baseDigest = roundSummary?.base_binding?.digest;
  if (replicaDigest && baseDigest && replicaDigest !== baseDigest) {
    if (replicaDigest === expectedCandidateHash) {
      return {
        settled: true,
        outcome: 'confirmed',
        message: '已查单确认：目标副本摘要已更新为本轮候选版本。',
      };
    }
    return {
      settled: true,
      outcome: 'conflict_external',
      message: '查单发现外部目标版本已发生变化，为避免覆盖外部修改已停止重试。',
    };
  }

  return {
    settled: false,
    outcome: 'not_found_yet',
    message: '服务端暂未记录本次写回成功，请核对目标和候选版本后再决定是否重试。',
  };
}

export function reconcileRollbackFromState(
  detail: ExperimentDetail | null | undefined,
  report: RoundReport | null | undefined,
  round: number,
  targetVersions: TargetVersionRow[] | undefined,
): ReconcileResult {
  const roundSummary = detail?.rounds?.find((r) => r.round === round);
  if (report?.rolled_back || (detail?.status === 'rolled_back' && detail.current_round === round)) {
    return {
      settled: true,
      outcome: 'confirmed',
      message: '已查单确认：目标已成功回滚至前一版本。',
    };
  }

  const expId = detail?.exp_id ?? null;
  const restoreRef =
    roundSummary?.write_receipt?.restore_ref ??
    roundSummary?.deployed?.restore_ref ??
    roundSummary?.deployed?.backup_id ??
    null;

  if (Array.isArray(targetVersions)) {
    const hit = targetVersions.some((row) => {
      if (row.status !== 'rolled_back') return false;
      if (restoreRef && row.restore_ref === restoreRef) return true;
      if (expId && row.exp_id === expId && row.round === round) return true;
      return false;
    });
    if (hit) {
      return {
        settled: true,
        outcome: 'confirmed',
        message: '已查单确认：目标版本台账已标记为已回滚。',
      };
    }
  }

  const replica = detail?.target_replica?.current_version;
  const appliedVersion = roundSummary?.write_receipt?.applied_version;
  const baseDigest = roundSummary?.base_binding?.digest;
  if (
    appliedVersion &&
    replica?.digest &&
    baseDigest &&
    appliedVersion.digest !== baseDigest &&
    replica.digest === baseDigest &&
    typeof replica.generation === 'number' &&
    typeof appliedVersion.generation === 'number' &&
    replica.generation > appliedVersion.generation
  ) {
    return {
      settled: true,
      outcome: 'confirmed',
      message: '已查单确认：目标摘要已恢复为基线版本。',
    };
  }

  if (replica && appliedVersion && replica.generation > appliedVersion.generation &&
      replica.digest !== appliedVersion.digest && replica.digest !== baseDigest) {
    return {
      settled: true,
      outcome: 'conflict_external',
      message: '查单发现目标已更新为其他版本，已停止重试。请先核对外部修改。',
    };
  }

  return {
    settled: false,
    outcome: 'not_found_yet',
    message: '服务端尚未记录回滚完成，请核对目标与恢复点后再决定是否重试。',
  };
}
