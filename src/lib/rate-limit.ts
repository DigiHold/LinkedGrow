// A rate limiter held in memory, for the auth endpoints.
//
// The store below is per process. One self hosted container is one process, so
// there the counts are the whole truth. The hosted service runs many instances
// and each keeps its own map, so every cap in this file is a cap per instance,
// and a caller spread across instances gets a fresh count on each one. Read
// every number here as the worst a single instance will allow, never as a
// global total. A shared store is what would make them absolute.

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const rateLimitStore = new Map<string, RateLimitEntry>();

// Clean up expired entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    if (entry.resetAt < now) {
      rateLimitStore.delete(key);
    }
  }
}, 5 * 60 * 1000);

interface RateLimitOptions {
  maxRequests: number; // Max requests allowed
  windowMs: number; // Time window in milliseconds
}

interface RateLimitResult {
  success: boolean;
  remaining: number;
  resetAt: number;
}

export function rateLimit(
  identifier: string,
  options: RateLimitOptions
): RateLimitResult {
  const now = Date.now();
  const entry = rateLimitStore.get(identifier);

  // If no entry or expired, create new one
  if (!entry || entry.resetAt < now) {
    const newEntry: RateLimitEntry = {
      count: 1,
      resetAt: now + options.windowMs,
    };
    rateLimitStore.set(identifier, newEntry);
    return {
      success: true,
      remaining: options.maxRequests - 1,
      resetAt: newEntry.resetAt,
    };
  }

  // Increment count
  entry.count++;

  // Check if over limit
  if (entry.count > options.maxRequests) {
    return {
      success: false,
      remaining: 0,
      resetAt: entry.resetAt,
    };
  }

  return {
    success: true,
    remaining: options.maxRequests - entry.count,
    resetAt: entry.resetAt,
  };
}

// Rate limit configurations for different endpoints
export const AUTH_RATE_LIMITS = {
  // Six digits is guessable at volume, so a verification code gets a tight
  // window. A real person mistypes once or twice, never ten times a minute.
  challengeCode: {
    maxRequests: 6,
    windowMs: 60 * 1000,
  },
  // Sending an email confirmation code costs a mail, and the code itself is
  // limited per account. Five sends a quarter of an hour per address covers a
  // person who asks twice, and stops a loop mailing every inbox it knows.
  emailCodeSend: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  // Allocating a dedicated address can place a paid order with the proxy
  // supplier, so this is money rather than compute. Ten an hour is far above
  // any real customer, who allocates once per LinkedIn account, and far below
  // what a loop could spend.
  proxyPurchase: {
    maxRequests: 10,
    windowMs: 60 * 60 * 1000,
  },
  /**
   * Google sign in: 20 in a quarter of an hour per address, on the route that
   * asks for the redirect and on the callback that comes back, each counted on
   * its own key. Well above a person retrying a blocked popup, well below a
   * script minting state cookies in a loop.
   */
  googleOAuth: {
    maxRequests: 20,
    windowMs: 15 * 60 * 1000,
  },
  // The two factor step of Google sign in, per address. A person who mistyped
  // starts over a handful of times at most.
  googleTwoFactor: {
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
  },
  /**
   * Wrong codes on one Google challenge, keyed by the challenge's own id, which
   * is minted by the server and cannot be chosen by the caller. The window
   * outlives the challenge, so on the instance holding the count it lasts as
   * long as the challenge is usable. The store is per process, so on the hosted
   * service a retry landing on another instance starts from zero: read this as
   * 5 wrong codes per challenge per instance, not 5 in total.
   */
  googleTwoFactorAttempts: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  // Login: 5 attempts per 15 minutes per IP
  login: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  /**
   * Register: 10 an hour per IP.
   *
   * An IP is a building, not a person. At 3 the fourth colleague signing up on
   * one office connection, or the fourth attendee on a conference wifi, met a
   * wall for an hour. 10 is still far below anything a script would produce and
   * removes that. Raised by Nicolas, 2026-08-07.
   */
  register: {
    maxRequests: 10,
    windowMs: 60 * 60 * 1000,
  },
  // Forgot password: 3 attempts per hour per IP (to prevent spam)
  forgotPassword: {
    maxRequests: 3,
    windowMs: 60 * 60 * 1000,
  },
  // Reset password: 5 attempts per 15 minutes per IP
  resetPassword: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  // 2FA verify/disable: 5 attempts per 15 minutes per user
  twoFactor: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  // 2FA setup: 3 attempts per 15 minutes per user
  twoFactorSetup: {
    maxRequests: 3,
    windowMs: 15 * 60 * 1000,
  },
  // Cron secret rotation: 3 per 15 minutes per admin, nobody rotates it in a loop
  cronSecretRotate: {
    maxRequests: 3,
    windowMs: 15 * 60 * 1000,
  },
  // Setup wizard and instance settings: 30 a minute per admin, every save and test counted
  setup: {
    maxRequests: 30,
    windowMs: 60 * 1000,
  },
  // Blog comments: 5 per 15 minutes per IP
  blogComment: {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
  },
  // AI generation: 30 per minute per user
  aiGeneration: {
    maxRequests: 30,
    windowMs: 60 * 1000,
  },
  // Docs feedback: 10 per 15 minutes per IP
  docsFeedback: {
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
  },
  // Google fonts proxy: 10 per minute per IP
  fontsProxy: {
    maxRequests: 10,
    windowMs: 60 * 1000,
  },
};

// Helper to check AI generation rate limit for authenticated user
export function checkAIRateLimit(userId: string): RateLimitResult {
  return rateLimit(`ai-gen:${userId}`, AUTH_RATE_LIMITS.aiGeneration);
}

// Helper to get client IP from request headers
export function getClientIP(request: Request): string {
  const vercelForwardedFor = request.headers.get("x-vercel-forwarded-for");
  if (vercelForwardedFor) {
    return vercelForwardedFor.split(",")[0].trim();
  }

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    return forwardedFor.split(",")[0].trim();
  }

  const realIP = request.headers.get("x-real-ip");
  if (realIP) {
    return realIP;
  }

  return "127.0.0.1";
}
