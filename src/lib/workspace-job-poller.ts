import { isTerminalJobStatus } from './job-lifecycle-view';

export interface PollingJobReference {
  jobId: string;
  entityId: string;
  linkId: string;
}

export interface PolledJob {
  id: string;
  status: string;
  [key: string]: unknown;
}

export interface WorkspaceJobPollerOptions {
  workspaceId: string;
  fetchJob: (
    workspaceId: string,
    jobId: string,
    signal: AbortSignal
  ) => Promise<PolledJob>;
  onJobUpdate: (reference: PollingJobReference, job: PolledJob) => void;
  onJobTerminal?: (reference: PollingJobReference, job: PolledJob) => void;
  onPollError?: (reference: PollingJobReference, error: unknown) => void;
  onLimitReached?: (activeJobs: PollingJobReference[]) => void;
  intervalMs?: number;
  maxForegroundCycles?: number;
  isVisible?: () => boolean;
  subscribeVisibility?: (listener: () => void) => () => void;
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelScheduled?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface WorkspaceJobPoller {
  replaceJobs(jobs: PollingJobReference[]): void;
  restart(): void;
  stop(): void;
}

function browserIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function browserSubscribeVisibility(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

/**
 * One non-overlapping polling loop for a workspace. A new timeout is created
 * only after the previous cycle settles, so slow requests cannot stack.
 */
export function createWorkspaceJobPoller(
  options: WorkspaceJobPollerOptions
): WorkspaceJobPoller {
  const intervalMs = options.intervalMs ?? 3_000;
  const maxForegroundCycles = options.maxForegroundCycles ?? 100;
  const isVisible = options.isVisible ?? browserIsVisible;
  const schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancelScheduled = options.cancelScheduled ?? ((handle) => clearTimeout(handle));
  const subscribeVisibility = options.subscribeVisibility ?? browserSubscribeVisibility;

  let jobs = new Map<string, PollingJobReference>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: AbortController | null = null;
  let stopped = false;
  let foregroundCycles = 0;
  let limitNotified = false;

  const clearTimer = () => {
    if (timer !== null) cancelScheduled(timer);
    timer = null;
  };

  const scheduleNext = (delayMs: number) => {
    if (stopped || timer !== null || inFlight || jobs.size === 0 || !isVisible()) return;
    if (foregroundCycles >= maxForegroundCycles) {
      if (!limitNotified) {
        limitNotified = true;
        options.onLimitReached?.([...jobs.values()]);
      }
      return;
    }
    timer = schedule(() => {
      timer = null;
      void runCycle();
    }, delayMs);
  };

  const runCycle = async () => {
    if (stopped || jobs.size === 0 || !isVisible()) return;
    if (foregroundCycles >= maxForegroundCycles) {
      scheduleNext(0);
      return;
    }

    foregroundCycles += 1;
    const controller = new AbortController();
    inFlight = controller;

    for (const reference of [...jobs.values()]) {
      if (stopped || controller.signal.aborted || !isVisible()) break;
      try {
        const job = await options.fetchJob(
          options.workspaceId,
          reference.jobId,
          controller.signal
        );
        if (stopped || controller.signal.aborted) break;
        options.onJobUpdate(reference, job);
        if (isTerminalJobStatus(job.status)) {
          jobs.delete(reference.jobId);
          options.onJobTerminal?.(reference, job);
        }
      } catch (error) {
        if (!controller.signal.aborted && !stopped) {
          options.onPollError?.(reference, error);
        }
      }
    }

    if (inFlight === controller) inFlight = null;
    scheduleNext(intervalMs);
  };

  const unsubscribeVisibility = subscribeVisibility(() => {
    if (stopped) return;
    if (!isVisible()) {
      clearTimer();
      inFlight?.abort();
      inFlight = null;
      return;
    }
    scheduleNext(0);
  });

  return {
    replaceJobs(nextJobs) {
      if (stopped) return;
      const next = new Map(nextJobs.map((job) => [job.jobId, job]));
      const previousSignature = [...jobs.keys()].sort().join(',');
      const nextSignature = [...next.keys()].sort().join(',');
      jobs = next;
      if (previousSignature !== nextSignature) {
        foregroundCycles = 0;
        limitNotified = false;
      }
      if (jobs.size === 0) {
        clearTimer();
        return;
      }
      scheduleNext(0);
    },
    restart() {
      if (stopped) return;
      foregroundCycles = 0;
      limitNotified = false;
      scheduleNext(0);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer();
      inFlight?.abort();
      inFlight = null;
      jobs.clear();
      unsubscribeVisibility();
    },
  };
}
