import { getSupabaseServer } from './supabase-server';
import { query } from './db';

export interface AuthUser {
  id: string;
  email?: string;
}

/**
 * Extracts and verifies the Supabase Auth JWT token from request Authorization header or cookies.
 */
export async function getUserFromRequest(req: Request): Promise<AuthUser> {
  let token: string | null = null;

  // 1. Try to read from Authorization header
  const authHeader = req.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7);
  }

  // 2. Try to read from cookies
  if (!token) {
    const cookieHeader = req.headers.get('Cookie') || '';
    // Look for sb-access-token or supabase-auth-token
    const match = cookieHeader.match(/sb-access-token=([^;]+)/) || cookieHeader.match(/supabase-auth-token=([^;]+)/);
    if (match) {
      token = match[1];
    }
  }

  if (!token) {
    throw new Error('Unauthorized: No authentication token found');
  }

  const supabase = getSupabaseServer();
  const { data: { user }, error } = await supabase.auth.getUser(token);

  if (error || !user) {
    throw new Error(`Unauthorized: Invalid session token - ${error?.message || 'User not found'}`);
  }

  return {
    id: user.id,
    email: user.email,
  };
}

/**
 * Returns organizations and workspaces that are authorized for the given user ID.
 */
export async function getAuthorizedTenantData(userId: string) {
  // Query organization memberships
  const membershipsRes = await query<{ organization_id: string }>(
    'SELECT organization_id FROM organization_memberships WHERE user_id = $1',
    [userId]
  );

  const orgIds = membershipsRes.rows.map(r => r.organization_id);

  if (orgIds.length === 0) {
    return {
      organizations: [],
      workspaces: [],
    };
  }

  // Query authorized organizations
  const orgsRes = await query(
    'SELECT id, name, slug FROM organizations WHERE id = ANY($1) ORDER BY name ASC',
    [orgIds]
  );

  // Query authorized workspaces
  const workspacesRes = await query(
    'SELECT id, organization_id, name, slug FROM workspaces WHERE organization_id = ANY($1) ORDER BY name ASC',
    [orgIds]
  );

  return {
    organizations: orgsRes.rows,
    workspaces: workspacesRes.rows,
  };
}

/**
 * Confirms if a user is authorized to access a specific workspace.
 */
export async function checkWorkspaceAuthorization(userId: string, workspaceId: string): Promise<boolean> {
  const res = await query(
    `SELECT 1 FROM workspaces w
     JOIN organization_memberships m ON w.organization_id = m.organization_id
     WHERE m.user_id = $1 AND w.id = $2`,
    [userId, workspaceId]
  );

  return res.rows.length > 0;
}
