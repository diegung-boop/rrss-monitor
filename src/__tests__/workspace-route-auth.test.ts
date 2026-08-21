import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../app/api/workspaces/route';
import { getAuthorizedTenantData, getUserFromRequest } from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  getAuthorizedTenantData: vi.fn(),
}));

describe('workspace bootstrap route authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps unauthenticated API requests as 401 responses', async () => {
    vi.mocked(getUserFromRequest).mockRejectedValue(new Error('No valid session'));

    const response = await GET(new Request('http://localhost/api/workspaces'));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'Unauthorized' });
    expect(getAuthorizedTenantData).not.toHaveBeenCalled();
  });

  it('returns the authenticated identity even when it has no membership', async () => {
    vi.mocked(getUserFromRequest).mockResolvedValue({
      id: '11111111-1111-1111-1111-111111111111',
      email: 'member@sentinela.ai',
    });
    vi.mocked(getAuthorizedTenantData).mockResolvedValue({
      organizations: [],
      workspaces: [],
    });

    const response = await GET(new Request('http://localhost/api/workspaces'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      user: {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'member@sentinela.ai',
      },
      organizations: [],
      workspaces: [],
    });
  });
});
