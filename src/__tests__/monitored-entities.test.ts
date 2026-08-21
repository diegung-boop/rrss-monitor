import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { query } from '../lib/db';
import { GET as getEntities, POST as createEntity } from '../app/api/workspaces/[workspaceId]/monitored-entities/route';
import { GET as getEntity, PUT as updateEntity, DELETE as deleteEntity } from '../app/api/workspaces/[workspaceId]/monitored-entities/[entityId]/route';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

describe('Monitored Entities API Integration Tests', () => {
  let orgId1: string;
  let orgId2: string;
  let workspaceId1: string;
  let workspaceId2: string;
  let entityId1: string;

  const mockUser1 = { id: '33333333-3333-3333-3333-333333333333', email: 'user1@sentinela.ai' };
  const mockUser2 = { id: '44444444-4444-4444-4444-444444444444', email: 'user2@sentinela.ai' };

  beforeAll(async () => {
    // 1. Create test organizations
    const o1 = await query("INSERT INTO organizations (name, slug) VALUES ('Org 1', 'org-1') RETURNING id");
    orgId1 = o1.rows[0].id;
    const o2 = await query("INSERT INTO organizations (name, slug) VALUES ('Org 2', 'org-2') RETURNING id");
    orgId2 = o2.rows[0].id;

    // 2. Create test workspaces
    const w1 = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace 1', 'ws-1') RETURNING id", [orgId1]);
    workspaceId1 = w1.rows[0].id;
    const w2 = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace 2', 'ws-2') RETURNING id", [orgId2]);
    workspaceId2 = w2.rows[0].id;

    // 3. Create memberships
    await query("INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [orgId1, mockUser1.id]);
    await query("INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [orgId2, mockUser2.id]);
  });

  afterAll(async () => {
    // Cleanup
    await query("DELETE FROM organization_memberships WHERE organization_id IN ($1, $2)", [orgId1, orgId2]);
    await query(
      "DELETE FROM entity_source_links WHERE monitored_entity_id IN (SELECT id FROM monitored_entities WHERE workspace_id IN ($1, $2))",
      [workspaceId1, workspaceId2]
    );
    await query("DELETE FROM monitored_entities WHERE workspace_id IN ($1, $2)", [workspaceId1, workspaceId2]);
    await query("DELETE FROM workspaces WHERE id IN ($1, $2)", [workspaceId1, workspaceId2]);
    await query("DELETE FROM organizations WHERE id IN ($1, $2)", [orgId1, orgId2]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should create a monitored entity with normalized instagram handle', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser1);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true);

    const req = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Entity 1',
        entity_type: 'person',
        description: 'First test subject',
        instagram_handle: ' @NASA_Profile/?igsh=123 ' // test normalization
      })
    });

    const response = await createEntity(req, { params: Promise.resolve({ workspaceId: workspaceId1 }) });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.entity.name).toBe('Test Entity 1');
    expect(body.entity.entity_type).toBe('person');
    expect(body.entity.source_links.length).toBe(1);
    expect(body.entity.source_links[0].platform_identifier).toBe('nasa_profile'); // normalized username

    entityId1 = body.entity.id;
  });

  it('should retrieve monitored entities in workspace', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser1);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true);

    const req = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities`);
    const response = await getEntities(req, { params: Promise.resolve({ workspaceId: workspaceId1 }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.entities.length).toBe(1);
    expect(body.entities[0].name).toBe('Test Entity 1');
    expect(body.entities[0].source_links[0].platform_identifier).toBe('nasa_profile');
  });

  it('should block cross-tenant write operations (Forbidden 403)', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser2); // user 2
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(false); // not authorized for ws1

    const req = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Malicious Entity',
        entity_type: 'organization'
      })
    });

    const response = await createEntity(req, { params: Promise.resolve({ workspaceId: workspaceId1 }) });
    expect(response.status).toBe(403);
  });

  it('should block cross-tenant read/update/delete operations on entity', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValue(mockUser2); // user 2
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValue(false);

    // PUT
    const reqPut = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities/${entityId1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacked name', entity_type: 'person' })
    });
    const resPut = await updateEntity(reqPut, { params: Promise.resolve({ workspaceId: workspaceId1, entityId: entityId1 }) });
    expect(resPut.status).toBe(403);

    // DELETE
    const reqDel = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities/${entityId1}`, {
      method: 'DELETE'
    });
    const resDel = await deleteEntity(reqDel, { params: Promise.resolve({ workspaceId: workspaceId1, entityId: entityId1 }) });
    expect(resDel.status).toBe(403);
  });

  it('should update monitored entity fields and toggle active state', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser1);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true);

    const req = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities/${entityId1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Updated Entity 1',
        entity_type: 'organization',
        description: 'New desc',
        is_active: false,
        instagram_handle: 'updated_handle'
      })
    });

    const response = await updateEntity(req, { params: Promise.resolve({ workspaceId: workspaceId1, entityId: entityId1 }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.entity.name).toBe('Updated Entity 1');
    expect(body.entity.entity_type).toBe('organization');
    expect(body.entity.is_active).toBe(false);
    expect(body.entity.source_links[0].platform_identifier).toBe('updated_handle');
  });

  it('should delete monitored entity', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser1);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true);

    const req = new Request(`http://localhost/api/workspaces/${workspaceId1}/monitored-entities/${entityId1}`, {
      method: 'DELETE'
    });

    const response = await deleteEntity(req, { params: Promise.resolve({ workspaceId: workspaceId1, entityId: entityId1 }) });
    expect(response.status).toBe(200);

    // Verify it is gone
    const check = await query('SELECT * FROM monitored_entities WHERE id = $1', [entityId1]);
    expect(check.rows.length).toBe(0);
  });
});
