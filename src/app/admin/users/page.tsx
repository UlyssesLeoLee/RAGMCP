'use client'

import { useState, useEffect } from 'react'
import { useSession } from 'next-auth/react'
import Link from 'next/link'

export default function AdminUsersPage() {
  const { data: session, status } = useSession()
  const [users, setUsers] = useState<string[]>([])
  const [newUserEmail, setNewUserEmail] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const fetchUsers = async () => {
    try {
      const response = await fetch('/api/admin/users')
      const data = await response.json()
      if (data.success) {
        setUsers(data.data)
      }
    } catch (error) {
      console.error('Failed to fetch users:', error)
    }
  }

  useEffect(() => {
    if (status === 'authenticated' && session?.user?.email === 'lidian727@gmail.com') {
      // Use setTimeout to avoid synchronous setState in effect
      setTimeout(() => {
        fetchUsers()
      }, 0)
    }
  }, [session, status])

  const addUser = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newUserEmail.trim() || isLoading) return

    setIsLoading(true)
    setMessage(null)

    try {
      const response = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: newUserEmail.trim() }),
      })
      const data = await response.json()

      if (data.success) {
        setUsers(prev => [...prev, newUserEmail.trim()])
        setNewUserEmail('')
        setMessage({ type: 'success', text: `User ${newUserEmail.trim()} added successfully` })
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to add user' })
      }
    } catch (error) {
      setMessage({ type: 'error', text: 'Failed to add user' })
    } finally {
      setIsLoading(false)
    }
  }

  const removeUser = async (email: string) => {
    if (isLoading) return

    setIsLoading(true)
    setMessage(null)

    try {
      const response = await fetch(`/api/admin/users/${encodeURIComponent(email)}`, {
        method: 'DELETE',
      })
      const data = await response.json()

      if (data.success) {
        setUsers(prev => prev.filter(u => u !== email))
        setMessage({ type: 'success', text: `User ${email} removed successfully` })
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to remove user' })
      }
    } catch (error) {
      setMessage({ type: 'error', text: 'Failed to remove user' })
    } finally {
      setIsLoading(false)
    }
  }

  if (status === 'loading') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent" />
      </div>
    )
  }

  if (session?.user?.email !== 'lidian727@gmail.com') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-white rounded-lg shadow-lg p-8 text-center">
          <div className="w-16 h-16 mx-auto mb-6 bg-red-100 rounded-full flex items-center justify-center">
            <svg className="w-8 h-8 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold text-gray-900 mb-2">Access Denied</h1>
          <p className="text-gray-600 mb-6">Only administrators can access this page.</p>
          <Link href="/" className="inline-block px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors">
            Go Home
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-3xl mx-auto">
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold text-gray-900 mb-4">User Management</h1>
          <p className="text-xl text-gray-600">
            Manage authorized users for RAGMCP
          </p>
        </div>

        {/* Add User Form */}
        <div className="bg-white rounded-lg shadow-lg p-6 mb-8">
          <h2 className="text-xl font-semibold text-gray-800 mb-4">Add Authorized User</h2>
          <form onSubmit={addUser} className="flex gap-2">
            <input
              type="email"
              value={newUserEmail}
              onChange={e => setNewUserEmail(e.target.value)}
              placeholder="user@example.com"
              className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              disabled={isLoading}
              required
            />
            <button
              type="submit"
              disabled={isLoading || !newUserEmail.trim()}
              className="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {isLoading ? 'Adding...' : 'Add User'}
            </button>
          </form>
        </div>

        {/* Messages */}
        {message && (
          <div className={`mb-6 p-4 rounded-lg ${message.type === 'success' ? 'bg-green-50 border border-green-200 text-green-700' : 'bg-red-50 border border-red-200 text-red-700'}`}>
            {message.text}
          </div>
        )}

        {/* Users List */}
        <div className="bg-white rounded-lg shadow-lg overflow-hidden">
          <div className="p-6 border-b border-gray-200">
            <h2 className="text-xl font-semibold text-gray-800">Authorized Users ({users.length})</h2>
          </div>
          <div className="divide-y divide-gray-200">
            {users.map((email, index) => (
              <div key={email} className="p-4 flex items-center justify-between hover:bg-gray-50">
                <div className="flex items-center gap-3">
                  <span className="text-gray-500">{index + 1}.</span>
                  <div>
                    <p className="font-medium text-gray-900">{email}</p>
                    {email === 'lidian727@gmail.com' && (
                      <span className="text-xs text-blue-600 bg-blue-50 px-2 py-0.5 rounded">Admin</span>
                    )}
                  </div>
                </div>
                {email !== 'lidian727@gmail.com' && (
                  <button
                    onClick={() => removeUser(email)}
                    disabled={isLoading}
                    className="px-3 py-1.5 text-sm text-red-600 hover:text-red-800 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50"
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
            {users.length === 0 && (
              <div className="p-8 text-center text-gray-500">
                No authorized users yet. Add users above.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
