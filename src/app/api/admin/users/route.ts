import { NextRequest, NextResponse } from 'next/server'
import { auth, getAuthorizedUsers, ADMIN_EMAIL } from '@/lib/auth'

export async function GET() {
  try {
    const session = await auth()
    
    // Only admin can list authorized users
    if (session?.user?.email !== ADMIN_EMAIL) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Admin only' },
        { status: 403 }
      )
    }

    const users = await getAuthorizedUsers()
    return NextResponse.json({ success: true, data: users })
  } catch (error) {
    console.error('Get authorized users error:', error)
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth()
    
    // Only admin can add authorized users
    if (session?.user?.email !== ADMIN_EMAIL) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Admin only' },
        { status: 403 }
      )
    }

    const body = await request.json()
    const { email } = body

    if (!email || !email.includes('@')) {
      return NextResponse.json(
        { success: false, error: 'Invalid email' },
        { status: 400 }
      )
    }

    const { addAuthorizedUser } = await import('@/lib/auth')
    await addAuthorizedUser(email)

    return NextResponse.json({ success: true, data: { email } })
  } catch (error) {
    console.error('Add authorized user error:', error)
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    )
  }
}