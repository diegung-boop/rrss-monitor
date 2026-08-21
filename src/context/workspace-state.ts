export type WorkspaceStatus =
  | 'loading'
  | 'unauthenticated'
  | 'authenticated_without_workspace'
  | 'load_error'
  | 'ready';

export function classifyWorkspaceResponse(
  responseStatus: number,
  workspaceCount: number
): Exclude<WorkspaceStatus, 'loading'> {
  if (responseStatus === 401) return 'unauthenticated';
  if (responseStatus < 200 || responseStatus >= 300) return 'load_error';
  return workspaceCount > 0 ? 'ready' : 'authenticated_without_workspace';
}
