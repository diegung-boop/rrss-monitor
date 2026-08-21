import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceJobPoller } from '../lib/workspace-job-poller.js';

describe('workspace job poller', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const activeJob = { id: 'job-1', status: 'running' };
  const reference = { jobId: 'job-1', entityId: 'entity-1', linkId: 'link-1' };

  it('uses one recursive timeout and never overlaps a slow request', async () => {
    let resolveFirst!: (job: typeof activeJob) => void;
    const firstRequest = new Promise<typeof activeJob>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchJob = vi.fn()
      .mockReturnValueOnce(firstRequest)
      .mockResolvedValue(activeJob);
    const poller = createWorkspaceJobPoller({
      workspaceId: 'workspace-1',
      fetchJob,
      onJobUpdate: vi.fn(),
      intervalMs: 3_000,
    });

    poller.replaceJobs([reference]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJob).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchJob).toHaveBeenCalledTimes(1);

    resolveFirst(activeJob);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    poller.stop();
  });

  it('stops polling and aborts the in-flight request during cleanup', async () => {
    let receivedSignal: AbortSignal | null = null;
    const fetchJob = vi.fn((_workspaceId, _jobId, signal: AbortSignal) => {
      receivedSignal = signal;
      return new Promise<typeof activeJob>(() => undefined);
    });
    const poller = createWorkspaceJobPoller({
      workspaceId: 'workspace-1',
      fetchJob,
      onJobUpdate: vi.fn(),
    });

    poller.replaceJobs([reference]);
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedSignal?.aborted).toBe(false);

    poller.stop();
    expect(receivedSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchJob).toHaveBeenCalledTimes(1);
  });

  it('pauses while hidden and resumes immediately when visible', async () => {
    let visible = false;
    let visibilityListener: () => void = () => undefined;
    const fetchJob = vi.fn().mockResolvedValue(activeJob);
    const poller = createWorkspaceJobPoller({
      workspaceId: 'workspace-1',
      fetchJob,
      onJobUpdate: vi.fn(),
      intervalMs: 3_000,
      isVisible: () => visible,
      subscribeVisibility: (listener) => {
        visibilityListener = listener;
        return () => undefined;
      },
    });

    poller.replaceJobs([reference]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchJob).not.toHaveBeenCalled();

    visible = true;
    visibilityListener();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJob).toHaveBeenCalledTimes(1);

    visible = false;
    visibilityListener();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    poller.stop();
  });

  it('stops at the foreground limit and can be explicitly resumed', async () => {
    const fetchJob = vi.fn().mockResolvedValue(activeJob);
    const onLimitReached = vi.fn();
    const poller = createWorkspaceJobPoller({
      workspaceId: 'workspace-1',
      fetchJob,
      onJobUpdate: vi.fn(),
      onLimitReached,
      intervalMs: 100,
      maxForegroundCycles: 2,
    });

    poller.replaceJobs([reference]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    expect(onLimitReached).toHaveBeenCalledTimes(1);

    poller.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJob).toHaveBeenCalledTimes(3);
    poller.stop();
  });

  it('removes terminal jobs while continuing the same workspace loop for active jobs', async () => {
    const fetchJob = vi.fn(async (_workspaceId: string, jobId: string) => ({
      id: jobId,
      status: jobId === 'job-terminal' ? 'partial' : 'processing',
    }));
    const onJobTerminal = vi.fn();
    const poller = createWorkspaceJobPoller({
      workspaceId: 'workspace-1',
      fetchJob,
      onJobUpdate: vi.fn(),
      onJobTerminal,
      intervalMs: 100,
    });

    poller.replaceJobs([
      { jobId: 'job-terminal', entityId: 'entity-1', linkId: 'link-1' },
      { jobId: 'job-active', entityId: 'entity-2', linkId: 'link-2' },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchJob).toHaveBeenCalledTimes(2);
    expect(onJobTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-terminal' }),
      expect.objectContaining({ status: 'partial' })
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(fetchJob).toHaveBeenCalledTimes(3);
    expect(fetchJob.mock.calls[2][1]).toBe('job-active');
    poller.stop();
  });
});
