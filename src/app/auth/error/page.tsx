import { Suspense } from 'react'
import AuthErrorContent from './AuthErrorContent'

export default function AuthErrorPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gray-50 flex items-center justify-center">
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent" />
        </div>
      }
    >
      <AuthErrorContent />
    </Suspense>
  )
}