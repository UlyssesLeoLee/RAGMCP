import NextAuth from "next-auth"
import Google from "next-auth/providers/google"
import { UpstashRedisAdapter } from "@auth/upstash-redis-adapter"
import { Redis } from "@upstash/redis"

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_URL!,
  token: process.env.UPSTASH_REDIS_TOKEN!,
})

const ADMIN_EMAIL = "lidian727@gmail.com"
const AUTHORIZED_USERS_KEY = "ragmcp:authorized_users"

async function isUserAuthorized(email: string): Promise<boolean> {
  if (email === ADMIN_EMAIL) return true
  const authorizedUsers = await redis.smembers(AUTHORIZED_USERS_KEY)
  return authorizedUsers.includes(email)
}

async function addAuthorizedUser(email: string): Promise<void> {
  await redis.sadd(AUTHORIZED_USERS_KEY, email)
}

async function removeAuthorizedUser(email: string): Promise<void> {
  await redis.srem(AUTHORIZED_USERS_KEY, email)
}

async function getAuthorizedUsers(): Promise<string[]> {
  return redis.smembers(AUTHORIZED_USERS_KEY)
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: UpstashRedisAdapter(redis),
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      // Only allow admin and authorized users
      if (!user.email) return false
      return isUserAuthorized(user.email)
    },
    async session({ session, user }) {
      if (session.user) {
        session.user.id = user.id
      }
      return session
    },
  },
  pages: {
    signIn: "/auth/signin",
    error: "/auth/error",
  },
  trustHost: true,
})

export { isUserAuthorized, addAuthorizedUser, removeAuthorizedUser, getAuthorizedUsers, ADMIN_EMAIL }