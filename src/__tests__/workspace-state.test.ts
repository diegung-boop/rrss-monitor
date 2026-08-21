import { describe, expect, it } from 'vitest';
import { classifyWorkspaceResponse } from '../context/workspace-state';

describe('WorkspaceContext response states', () => {
  it('distinguishes unauthenticated responses', () => {
    expect(classifyWorkspaceResponse(401, 0)).toBe('unauthenticated');
  });

  it('distinguishes workspace loading errors', () => {
    expect(classifyWorkspaceResponse(500, 0)).toBe('load_error');
    expect(classifyWorkspaceResponse(403, 0)).toBe('load_error');
  });

  it('distinguishes authenticated accounts without a workspace', () => {
    expect(classifyWorkspaceResponse(200, 0)).toBe('authenticated_without_workspace');
  });

  it('marks an authenticated account with a workspace as ready', () => {
    expect(classifyWorkspaceResponse(200, 1)).toBe('ready');
  });
});
