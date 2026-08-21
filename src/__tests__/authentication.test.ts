import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { query } from '../lib/db';
import { getUserFromRequest, getAuthorizedTenantData, checkWorkspaceAuthorization } from '../lib/auth';
import * as supabaseServer from '../lib/supabase-server';
import * as supabaseSession from '../lib/supabase-session';

vi.mock('../lib/supabase-server', () => ({
  getSupabaseServer: vi.fn(),
}));

vi.mock('../lib/supabase-session', () => ({
  createSupabaseRequestClient: vi.fn(),
}));

describe('Multi-Tenant Isolation and Authentication Unit Tests', () => {
  let orgId1: string;
  let orgId2: string;
  let workspaceId1: string;
  let workspaceId2: string;

  const mockUser1 = { id: '11111111-1111-1111-1111-111111111111', email: 'user1@sentinela.ai' };
  const mockUser2 = { id: '22222222-2222-2222-2222-222222222222', email: 'user2@sentinela.ai' };

  beforeAll(async () => {
    // Setup clean test tenants in DB
    const o1 = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Tenant Organization 1', 'tenant-org-1') RETURNING id"
    );
    orgId1 = o1.rows[0].id;

    const o2 = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Tenant Organization 2', 'tenant-org-2') RETURNING id"
    );
    orgId2 = o2.rows[0].id;

    const w1 = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace 1-A', 'ws-1-a') RETURNING id",
      [orgId1]
    );
    workspaceId1 = w1.rows[0].id;

    const w2 = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace 2-A', 'ws-2-a') RETURNING id",
      [orgId2]
    );
    workspaceId2 = w2.rows[0].id;

    // Associate user 1 with organization 1 only
    await query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [orgId1, mockUser1.id, 'member']
    );

    // Associate user 2 with organization 2 only
    await query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [orgId2, mockUser2.id, 'member']
    );
  });

  afterAll(async () => {
    // Cleanup memberships first due to FKs
    await query('DELETE FROM organization_memberships WHERE organization_id IN ($1, $2)', [orgId1, orgId2]);
    await query('DELETE FROM workspaces WHERE id IN ($1, $2)', [workspaceId1, workspaceId2]);
    await query('DELETE FROM organizations WHERE id IN ($1, $2)', [orgId1, orgId2]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Token Verification & User Identification', () => {
    it('should throw an error if no token or session cookie is present', async () => {
      const mockRequest = new Request('http://localhost/api/workspaces', {
        headers: {},
      });

      vi.spyOn(supabaseSession, 'createSupabaseRequestClient').mockReturnValue({
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: { user: null },
            error: new Error('Auth session missing'),
          }),
        },
      } as any);

      await expect(getUserFromRequest(mockRequest)).rejects.toThrow('No valid authentication session');
    });

    it('should extract and verify a valid token from Authorization Bearer header', async () => {
      const mockRequest = new Request('http://localhost/api/workspaces', {
        headers: {
          Authorization: 'Bearer valid-session-token-123',
        },
      });

      const mockGetUser = vi.fn().mockResolvedValueOnce({
        data: { user: { id: mockUser1.id, email: mockUser1.email } },
        error: null,
      });

      vi.spyOn(supabaseServer, 'getSupabaseServer').mockReturnValue({
        auth: { getUser: mockGetUser },
      } as any);

      const user = await getUserFromRequest(mockRequest);
      expect(user.id).toBe(mockUser1.id);
      expect(user.email).toBe(mockUser1.email);
      expect(mockGetUser).toHaveBeenCalledWith('valid-session-token-123');
    });

    it('should extract and verify a valid token from cookies (sb-access-token)', async () => {
      const mockRequest = new Request('http://localhost/api/workspaces', {
        headers: {
          Cookie: `some-cookie=abc; sb-access-token=session-cookie-token-456; other=xyz`,
        },
      });

      const mockGetUser = vi.fn().mockResolvedValueOnce({
        data: { user: { id: mockUser2.id, email: mockUser2.email } },
        error: null,
      });

      vi.spyOn(supabaseServer, 'getSupabaseServer').mockReturnValue({
        auth: { getUser: mockGetUser },
      } as any);

      const user = await getUserFromRequest(mockRequest);
      expect(user.id).toBe(mockUser2.id);
      expect(user.email).toBe(mockUser2.email);
      expect(mockGetUser).toHaveBeenCalledWith('session-cookie-token-456');
    });

    it('should verify chunked SSR cookies through a request-scoped client', async () => {
      const mockRequest = new Request('http://localhost/api/workspaces', {
        headers: {
          Cookie: 'sb-project-auth-token.0=chunk-one; sb-project-auth-token.1=chunk-two',
        },
      });
      const mockGetUser = vi.fn().mockResolvedValue({
        data: { user: { id: mockUser1.id, email: mockUser1.email } },
        error: null,
      });

      vi.spyOn(supabaseSession, 'createSupabaseRequestClient').mockReturnValue({
        auth: { getUser: mockGetUser },
      } as any);

      const user = await getUserFromRequest(mockRequest);

      expect(user).toEqual(mockUser1);
      expect(supabaseSession.createSupabaseRequestClient).toHaveBeenCalledWith(mockRequest);
      expect(mockGetUser).toHaveBeenCalledWith();
    });
  });

  describe('Tenant and Workspace Access Isolation', () => {
    it('should retrieve only workspaces and organizations that the user belongs to', async () => {
      const tenantData1 = await getAuthorizedTenantData(mockUser1.id);
      
      // User 1 only has access to Organization 1 and Workspace 1-A
      expect(tenantData1.organizations.length).toBe(1);
      expect(tenantData1.organizations[0].id).toBe(orgId1);
      expect(tenantData1.workspaces.length).toBe(1);
      expect(tenantData1.workspaces[0].id).toBe(workspaceId1);

      const tenantData2 = await getAuthorizedTenantData(mockUser2.id);
      
      // User 2 only has access to Organization 2 and Workspace 2-A
      expect(tenantData2.organizations.length).toBe(1);
      expect(tenantData2.organizations[0].id).toBe(orgId2);
      expect(tenantData2.workspaces.length).toBe(1);
      expect(tenantData2.workspaces[0].id).toBe(workspaceId2);
    });

    it('should block a user trying to access or manipulate workspace data from another tenant', async () => {
      const user1HasAccessToWorkspace1 = await checkWorkspaceAuthorization(mockUser1.id, workspaceId1);
      const user1HasAccessToWorkspace2 = await checkWorkspaceAuthorization(mockUser1.id, workspaceId2);

      expect(user1HasAccessToWorkspace1).toBe(true);
      expect(user1HasAccessToWorkspace2).toBe(false); // blocked!

      const user2HasAccessToWorkspace2 = await checkWorkspaceAuthorization(mockUser2.id, workspaceId2);
      const user2HasAccessToWorkspace1 = await checkWorkspaceAuthorization(mockUser2.id, workspaceId1);

      expect(user2HasAccessToWorkspace2).toBe(true);
      expect(user2HasAccessToWorkspace1).toBe(false); // blocked!
    });
  });
});
