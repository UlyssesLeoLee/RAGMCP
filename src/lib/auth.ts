import NextAuth from "next-auth"
import Google from "next-auth/providers/google"
import { UpstashRedisAdapter } from "@auth/upstash-redis-adapter"
import { Redis } from "@upstash/redis"

// Single-user personal RAG: only the owner may sign in.
export const OWNER_EMAIL = "ulysses@sayatelier.com"

// The Redis client must NOT be constructed at module-load time: `new Redis()`
// validates its URL eagerly and would break `next build` whenever the env
// vars are missing or still placeholders (Vercel collects route data at build
// time). Instead the adapter receives a lazy proxy that builds the real
// client on first use, so auth only touches Redis at runtime.
let redisClient: Redis | null = null

function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.UPSTASH_REDIS_URL ?? ""
    const token = process.env.UPSTASH_REDIS_TOKEN ?? ""
    if (!url.startsWith("https") || !token) {
      throw new Error(
        "UPSTASH_REDIS_URL/UPSTASH_REDIS_TOKEN are not configured (required for web sign-in sessions)."
      )
    }
    redisClient = new Redis({ url, token })
  }
  return redisClient
}

const lazyRedis = new Proxy({} as Redis, {
  get(_target, prop) {
    const real = getRedis() as unknown as Record<PropertyKey, unknown>
    const value = real[prop]
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value
  },
})

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: UpstashRedisAdapter(lazyRedis),
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),
  ],
  callbacks: {
    async signIn({ user }) {
      // Owner-only: reject every other Google account.
      return user.email === OWNER_EMAIL
    },
    async session({ session, user }) {
      if (session.user && user) {
        session.user.id = user.id
      }
      return session
    },
  },
  pages: {
    signIn: "/auth/signin",
    error: "/auth/error",
  },
  // The default PKCE/state cookies expire after 15 minutes, which makes the
  // Google callback fail with `InvalidCheck: pkceCodeVerifier` whenever the
  // account chooser / consent flow takes longer. Widen both to 1 hour.
  cookies: {
    pkceCodeVerifier: {
      name: "__Secure-authjs.pkce.code_verifier",
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: true,
        maxAge: 60 * 60,
      },
    },
    state: {
      name: "__Secure-authjs.state",
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: true,
        maxAge: 60 * 60,
      },
    },
  },
  trustHost: true,
})