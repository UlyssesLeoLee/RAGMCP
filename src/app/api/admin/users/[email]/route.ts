import { NextRequest, NextResponse } from 'next/server'
import { auth, removeAuthorizedUser, ADMIN_EMAIL } from '@/lib/auth'

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ email: string }> }
) {
  try {
    const session = await auth()
    
    // Only admin can remove authorized users
    if (session?.user?.email !== ADMIN_EMAIL) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Admin only' },
        { status: 403 }
      )
    }

    const { email } = await params

    if (!email || !email.includes('@')) {
      return NextResponse.json(
        { success: false, error: 'Invalid email' },
        { status: 400 }
      )
    }

    // Prevent removing admin
    if (email === ADMIN_EMAIL) {
      return NextResponse.json(
        { success: false, error: 'Cannot remove admin user' },
        { status: 400 }
      )
    }

    await removeAuthorizedUser(email)

    return NextResponse.json({ success: true, data: { email } })
  } catch (error) {
    console.error('Remove authorized user error:', error)
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    )
  }
}