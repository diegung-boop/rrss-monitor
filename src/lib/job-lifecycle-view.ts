export interface RetryBudgetView {
  used: number;
  remaining: number;
  additional_retries: number;
  maximum_attempts: number;
}

const EVENT_LABELS: Record<string, string> = {
  'attempt.dispatch_claimed': 'Dispatch claimed',
  'attempt.dispatch_call_started': 'Provider call started',
  'attempt.dispatched': 'Provider run created',
  'attempt.dispatch_failed': 'Dispatch failed',
  'attempt.dispatch_ambiguous_recovered': 'Ambiguous dispatch quarantined',
  'attempt.dispatch_claim_recovered': 'Dispatch claim recovered',
  'attempt.provider_pending': 'Provider queued',
  'attempt.provider_running': 'Provider running',
  'attempt.provider_failed': 'Provider failed',
  'attempt.reconciliation_claimed': 'Provider reconciliation claimed',
  'attempt.reconciliation_retry_scheduled': 'Reconciliation retry scheduled',
  'attempt.reconciliation_failed': 'Provider reconciliation failed',
  'attempt.processing_claimed': 'Processing claimed',
  'attempt.processing_retry_scheduled': 'Processing retry scheduled',
  'attempt.completed': 'Attempt completed',
  'attempt.partial': 'Attempt partially completed',
  'attempt.processing_failed': 'Processing failed',
  'attempt.retry_scheduled': 'Retry scheduled',
  'webhook.succeeded_accepted': 'Provider success accepted',
  'webhook.duplicate': 'Duplicate webhook ignored',
  'webhook.late': 'Late webhook ignored',
  'webhook.conflict': 'Conflicting webhook ignored',
};

export function formatAttemptPosition(attemptNumber: number, maximumAttempts: number): string {
  return `Attempt ${attemptNumber} of ${maximumAttempts}`;
}

export function formatRetryBudget(budget: RetryBudgetView): string {
  const retryWord = budget.additional_retries === 1 ? 'retry' : 'retries';
  return `${budget.used}/${budget.additional_retries} ${retryWord} used · ${budget.remaining} remaining`;
}

export function formatLifecycleLabel(value: string | null | undefined): string {
  if (!value) return '—';
  return value
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function formatEventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? formatLifecycleLabel(eventType);
}

export function isTerminalJobStatus(status: string): boolean {
  return status === 'completed' || status === 'partial' || status === 'failed';
}

export function summarizeRecentJobOutcomes(statuses: string[]) {
  const completed = statuses.filter((status) => status === 'completed').length;
  const partial = statuses.filter((status) => status === 'partial').length;
  const failed = statuses.filter((status) => status === 'failed').length;
  const active = statuses.filter((status) => (
    ['pending', 'dispatching', 'dispatched', 'running', 'processing'].includes(status)
  )).length;
  const terminal = completed + partial + failed;

  return {
    completed,
    partial,
    failed,
    active,
    terminal,
    successRate: terminal > 0 ? Math.round((completed / terminal) * 100) : null,
  };
}
