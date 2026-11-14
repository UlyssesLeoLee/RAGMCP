'use client'

import { useState } from 'react'
import { ChatInterface } from '@/components/ChatInterface'
import { MemoryLibrary } from '@/components/MemoryLibrary'
import { TransferPanel } from '@/components/TransferPanel'
import { ConnectionsPanel } from '@/components/ConnectionsPanel'
import { useSession, signIn, signOut } from 'next-auth/react'

type Tab = 'chat' | 'memories' | 'transfers' | 'connections'

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'chat', label: '对话' },
  { id: 'memories', label: '记忆库' },
  { id: 'transfers', label: '自动导入' },
  { id: 'connections', label: '接入管理' },
]

export default function Home() {
  const { data: session, status } = useSession()
  const [tab, setTab] = useState<Tab>('chat')

  if (status === 'loading') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent"></div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto">
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold text-gray-900 mb-4">RAGMCP</h1>
          <p className="text-xl text-gray-600">
            Personal Context RAG - Bridge AI memories across providers
          </p>
        </div>

        {!session ? (
          <div className="max-w-md mx-auto bg-white rounded-lg shadow-lg p-8 text-center">
            <p className="text-gray-600 mb-6">
              Sign in with your Google account to access your personal RAG context.
            </p>
            <button
              onClick={() => signIn('google', { callbackUrl: '/' })}
              className="w-full py-3 px-4 bg-white border border-gray-300 rounded-lg font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent transition-colors flex items-center justify-center gap-3 mx-auto"
            >
              <svg className="w-5 h-5" viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="currentColor"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="currentColor"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                />
                <path
                  fill="currentColor"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                />
              </svg>
              Continue with Google
            </button>
          </div>
        ) : (
          <>
            <div className="mb-6 flex items-center justify-between">
              <div className="flex items-center gap-3">
                {session.user?.image && (
                  <img
                    src={session.user.image}
                    alt={session.user.name || 'User'}
                    className="w-10 h-10 rounded-full"
                  />
                )}
                <div>
                  <p className="font-medium text-gray-900">{session.user?.name}</p>
                  <p className="text-sm text-gray-500">{session.user?.email}</p>
                </div>
              </div>
              <button
                onClick={() => signOut({ callbackUrl: '/' })}
                className="px-4 py-2 text-sm text-gray-600 hover:text-gray-900"
              >
                Sign out
              </button>
            </div>
            <div className="mb-4 flex gap-1 border-b border-gray-200">
              {TABS.map(t => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                    tab === t.id
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-gray-500 hover:text-gray-700'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {tab === 'chat' && <ChatInterface />}
            {tab === 'memories' && <MemoryLibrary />}
            {tab === 'transfers' && <TransferPanel />}
            {tab === 'connections' && <ConnectionsPanel />}
          </>
        )}
      </div>
    </div>
  )
}
