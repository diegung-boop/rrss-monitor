import { describe, expect, it } from 'vitest';
import {
  formatAttemptPosition,
  formatEventLabel,
  formatLifecycleLabel,
  formatRetryBudget,
  isTerminalJobStatus,
  summarizeRecentJobOutcomes,
} from '../lib/job-lifecycle-view.js';

describe('job lifecycle UI labels', () => {
  it('documents max_retries as additional retries in user-facing labels', () => {
    expect(formatAttemptPosition(2, 4)).toBe('Attempt 2 of 4');
    expect(formatRetryBudget({
      used: 2,
      remaining: 1,
      additional_retries: 3,
      maximum_attempts: 4,
    })).toBe('2/3 retries used · 1 remaining');
  });

  it('formats lifecycle stages and known audit events without leaking internal punctuation', () => {
    expect(formatLifecycleLabel('normalization_persistence')).toBe('Normalization Persistence');
    expect(formatEventLabel('attempt.dispatch_ambiguous_recovered')).toBe('Ambiguous dispatch quarantined');
    expect(formatEventLabel('custom.event_name')).toBe('Custom Event Name');
  });

  it('treats partial as a distinct terminal result', () => {
    expect(isTerminalJobStatus('completed')).toBe(true);
    expect(isTerminalJobStatus('partial')).toBe(true);
    expect(isTerminalJobStatus('failed')).toBe(true);
    expect(isTerminalJobStatus('processing')).toBe(false);
  });

  it('includes partial in the terminal metric denominator and reports it separately', () => {
    expect(summarizeRecentJobOutcomes([
      'completed',
      'completed',
      'partial',
      'failed',
      'dispatching',
      'processing',
    ])).toEqual({
      completed: 2,
      partial: 1,
      failed: 1,
      active: 2,
      terminal: 4,
      successRate: 50,
    });
  });
});
