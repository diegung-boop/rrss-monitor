import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApifyCollector } from '../collectors/apify/client.js';

// Use vi.hoisted to declare mock functions before they are referenced in vi.mock
const { mockCall, mockRunGet, mockListItems } = vi.hoisted(() => {
  return {
    mockCall: vi.fn(),
    mockRunGet: vi.fn(),
    mockListItems: vi.fn(),
  };
});

vi.mock('apify-client', () => {
  return {
    ApifyClient: class {
      actor = vi.fn().mockImplementation(() => {
        return {
          call: mockCall,
        };
      });
      run = vi.fn().mockImplementation(() => {
        return {
          get: mockRunGet,
        };
      });
      dataset = vi.fn().mockImplementation(() => {
        return {
          listItems: mockListItems,
        };
      });
    },
  };
});

describe('ApifyCollector Client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APIFY_API_TOKEN = 'mock-token';
    process.env.APP_BASE_URL = 'https://app.example.com';
    process.env.APIFY_WEBHOOK_SECRET = 'test-webhook-secret';
  });

  it('should initialize successfully with token from env', () => {
    const collector = new ApifyCollector();
    expect(collector.provider).toBe('apify');
  });

  it('should throw error if token is not provided', () => {
    delete process.env.APIFY_API_TOKEN;
    expect(() => new ApifyCollector()).toThrow('Apify API token not provided');
  });

  it('should format inputs and call startRun asynchronously', async () => {
    mockCall.mockResolvedValue({ id: 'run-id-123' });

    const collector = new ApifyCollector();
    const result = await collector.startRun({
      sourceType: 'instagram',
      targetIdentifier: '@politicox',
      jobType: 'posts',
      params: { resultsLimit: 10 },
    });

    expect(result.provider).toBe('apify');
    expect(result.providerRunId).toBe('run-id-123');
    expect(mockCall).toHaveBeenCalledWith(
      expect.objectContaining({
        directUrls: ['https://www.instagram.com/politicox/'],
        resultsType: 'posts',
        resultsLimit: 10,
        addParentData: true,
      }),
      expect.objectContaining({
        waitSecs: 0,
        webhooks: [
          expect.objectContaining({
            eventTypes: ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.ABORTED', 'ACTOR.RUN.TIMED_OUT'],
            requestUrl: 'https://app.example.com/api/webhooks/apify',
            headersTemplate: JSON.stringify({ 'x-webhook-secret': 'test-webhook-secret' }),
          }),
        ],
      })
    );
  });

  it('should include the attempt id as the webhook idempotency key when provided', async () => {
    mockCall.mockResolvedValue({ id: 'run-id-124' });

    const collector = new ApifyCollector();
    await collector.startRun({
      sourceType: 'instagram',
      targetIdentifier: 'politicox',
      jobType: 'posts',
      attemptId: 'attempt-abc-123',
    });

    const [, options] = mockCall.mock.calls[0];
    expect(options.webhooks[0].idempotencyKey).toBe('attempt-abc-123');
  });

  it('should throw when dispatching an async run without webhook configuration', async () => {
    delete process.env.APP_BASE_URL;

    const collector = new ApifyCollector();
    await expect(
      collector.startRun({
        sourceType: 'instagram',
        targetIdentifier: 'politicox',
        jobType: 'posts',
      })
    ).rejects.toThrow('webhook configuration');
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('should map getStatus states correctly', async () => {
    const collector = new ApifyCollector();

    mockRunGet.mockResolvedValueOnce({ status: 'RUNNING' });
    expect(await collector.getStatus('run-id')).toBe('running');

    mockRunGet.mockResolvedValueOnce({ status: 'SUCCEEDED' });
    expect(await collector.getStatus('run-id')).toBe('completed');

    mockRunGet.mockResolvedValueOnce({ status: 'FAILED' });
    expect(await collector.getStatus('run-id')).toBe('failed');
  });

  it('should wait for completion and fetch results in collect sync method', async () => {
    mockCall.mockResolvedValue({
      id: 'run-id-123',
      status: 'SUCCEEDED',
      defaultDatasetId: 'dataset-id-456',
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    mockListItems.mockResolvedValue({
      items: [
        { id: '1', shortCode: 'A1', caption: 'Hi' },
        { id: '2', shortCode: 'A2', caption: 'Hello' },
      ],
    });

    const collector = new ApifyCollector();
    const result = await collector.collect({
      sourceType: 'instagram',
      targetIdentifier: 'politicox',
      jobType: 'posts',
      params: { resultsLimit: 2 },
    });

    expect(result.status).toBe('completed');
    expect(result.itemCount).toBe(2);
    expect(result.items[0]).toHaveProperty('shortCode', 'A1');
    expect(mockListItems).toHaveBeenCalled();
  });

  it('should handle provider errors or status failures correctly', async () => {
    mockCall.mockResolvedValue({
      id: 'run-id-123',
      status: 'FAILED',
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    const collector = new ApifyCollector();
    const result = await collector.collect({
      sourceType: 'instagram',
      targetIdentifier: 'politicox',
      jobType: 'posts',
    });

    expect(result.status).toBe('failed');
    expect(result.itemCount).toBe(0);
    expect(result.errorMessage).toContain('Run ended with status: FAILED');
  });
});
