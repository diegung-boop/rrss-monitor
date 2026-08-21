import { NextResponse } from 'next/server';
import { getUserFromRequest, getAuthorizedTenantData } from '../../../lib/auth';

export async function GET(request: Request) {
  try {
    // 1. Authenticate user from the request
    let user;
    try {
      user = await getUserFromRequest(request);
    } catch (authErr: any) {
      return NextResponse.json(
        { error: 'Unauthorized', message: authErr.message },
        { status: 401 }
      );
    }

    // 2. Fetch only authorized organization and workspace data
    const tenantData = await getAuthorizedTenantData(user.id);

    return NextResponse.json({
      user: {
        id: user.id,
        email: user.email ?? null,
      },
      ...tenantData,
    });
  } catch (err: any) {
    console.error('API Error in /api/workspaces:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
