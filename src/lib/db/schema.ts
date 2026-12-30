import { sqliteTable, text, integer, real, index, primaryKey, uniqueIndex } from "drizzle-orm/sqlite-core";

// Users table
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name"),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "timestamp" }),
  /**
   * The 6 digit code a new account confirms its address with on the hosted
   * service, stored as an HMAC so a database read never shows a usable code.
   * Cleared once used, and after 5 wrong tries.
   */
  emailCodeHash: text("email_code_hash"),
  emailCodeExpiresAt: integer("email_code_expires_at", { mode: "timestamp" }),
  emailCodeAttempts: integer("email_code_attempts").notNull().default(0),
  /** When the last code went out, so a resend waits a minute. */
  emailCodeSentAt: integer("email_code_sent_at", { mode: "timestamp" }),
  image: text("image"),
  password: text("password"), // Hashed password for credentials auth
  /** How far the trial onboarding nudges have gone: 0 none, 1 day 2, 2 day 3, 3 day 4. */
  onboardingStage: integer("onboarding_stage").default(0),
  /** When the subscription ended, which starts the winback clock. */
  churnedAt: integer("churned_at", { mode: "timestamp" }),
  /** How far the winback sequence has gone: 0 none, 1 day 3 sent, 2 day 7 sent. */
  churnStage: integer("churn_stage").default(0),
  /** When Stripe first reported a declined payment. Cleared on recovery. */
  paymentFailedAt: integer("payment_failed_at", { mode: "timestamp" }),
  /** When the "you stopped at the card" warning went out, so it goes out once. */
  uncardedWarnedAt: integer("uncarded_warned_at", { mode: "timestamp" }),
  /** Agents bought on top of the plan. Mirrors the add-on quantity on Stripe. */
  extraAgents: integer("extra_agents").default(0),
  passwordChangedAt: text("password_changed_at"), // ISO timestamp - invalidates JWTs issued before this time

  // 2FA fields
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).default(false),
  twoFactorSecret: text("two_factor_secret"),

  // Admin flag
  isAdmin: integer("is_admin", { mode: "boolean" }).default(false),

  // Subscription fields
  plan: text("plan", { enum: ["free", "pro", "business"] }).default("free"),
  isLifetimeDeal: integer("is_lifetime_deal", { mode: "boolean" }).default(false),
  // 7-day Pro trial lifecycle
  trialStartedAt: integer("trial_started_at", { mode: "timestamp" }),
  trialEndedAt: integer("trial_ended_at", { mode: "timestamp" }),
  hasUsedTrial: integer("has_used_trial", { mode: "boolean" }).default(false),
  // Last time the abandoned-checkout email went out, so retries never spam.
  abandonEmailedAt: integer("abandon_emailed_at"),
  ltdSource: text("ltd_source", { enum: ["stripe", "dealify", "dealmirror", "dealfuel"] }),
  /**
   * A lifetime licence bought through a marketplace code. No card, no Stripe
   * row and no end date: the plan follows the codes held, and every month of a
   * connected account is paid by a credit (addressCredits).
   */
  dealSource: text("deal_source", { enum: ["appsumo"] }),
  /**
   * Months paid up front, one taken per bought or renewed month of dedicated
   * address. For a v1 lifetime licence a month is the address alone, for an
   * AppSumo licence it is the whole connected account, agent included.
   */
  addressCredits: integer("address_credits").notNull().default(0),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  billingInterval: text("billing_interval", { enum: ["month", "year"] }),
  couponCode: text("coupon_code"), // Stored coupon code (e.g., "WELCOME10" for 10% off 3 months)
  referredBy: text("referred_by"), // Affiliate referral code that referred this user

  // LinkedIn connection
  linkedinAccessToken: text("linkedin_access_token"),
  linkedinRefreshToken: text("linkedin_refresh_token"),
  linkedinTokenExpiry: integer("linkedin_token_expiry", { mode: "timestamp" }),
  linkedinProfileId: text("linkedin_profile_id"),
  linkedinMemberId: text("linkedin_member_id"),
  linkedinProfileName: text("linkedin_profile_name"),
  linkedinHeadline: text("linkedin_headline"), // User's headline from r_basicprofile
  linkedinVanityName: text("linkedin_vanity_name"), // User's vanity name (e.g., "jane-doe-1a2b")

  // LinkedIn posting target selection
  linkedinPostingTarget: text("linkedin_posting_target", { enum: ["profile", "organization"] }).default("profile"),
  linkedinSelectedOrgId: text("linkedin_selected_org_id"), // Organization URN ID if posting to company page
  linkedinSelectedOrgName: text("linkedin_selected_org_name"), // Organization name for display
  linkedinOrganizations: text("linkedin_organizations"), // JSON array of administered organizations [{id, name, logoUrl}]

  // AI API keys (encrypted) - per-provider storage
  aiProvider: text("ai_provider"), // Currently selected provider
  // Per-provider API keys and models (all encrypted)
  openaiApiKey: text("openai_api_key"),
  openaiModel: text("openai_model"),
  anthropicApiKey: text("anthropic_api_key"),
  anthropicModel: text("anthropic_model"),
  googleApiKey: text("google_api_key"),
  googleModel: text("google_model"),
  grokApiKey: text("grok_api_key"),
  grokModel: text("grok_model"),
  perplexityApiKey: text("perplexity_api_key"),
  perplexityModel: text("perplexity_model"),
  kimiApiKey: text("kimi_api_key"),
  kimiModel: text("kimi_model"),

  // Voice/style settings for AI content generation
  samplePosts: text("sample_posts"), // JSON array of sample posts for voice matching
  neverMention: text("never_mention"), // Topics/words AI should never mention
  businessDescription: text("business_description"), // Composite field for AI prompts (auto-built from fields below)
  businessName: text("business_name"), // Company or personal brand name
  businessNiche: text("business_niche"), // Industry / niche
  businessProducts: text("business_products"), // Products or services offered
  businessTopics: text("business_topics"), // Key topics for content
  businessContext: text("business_context"), // Additional context / FAQ
  targetAudience: text("target_audience"), // Who they're writing for
  writingTone: text("writing_tone"), // e.g., "professional", "casual", "witty"

  // Image generation API keys (encrypted, BYOK) - per-provider storage
  imageProvider: text("image_provider"), // Currently selected: "google", "openai", "replicate"
  // Per-provider image settings (API key + model + settings)
  // Google AI
  googleImageApiKey: text("google_image_api_key"),
  googleImageModel: text("google_image_model"),
  googleImageResolution: text("google_image_resolution"),
  googleImageAspectRatio: text("google_image_aspect_ratio"),
  // OpenAI
  openaiImageApiKey: text("openai_image_api_key"),
  openaiImageModel: text("openai_image_model"),
  openaiImageResolution: text("openai_image_resolution"),
  openaiImageQuality: text("openai_image_quality"),
  openaiImageStyle: text("openai_image_style"),
  // Replicate
  replicateImageApiKey: text("replicate_image_api_key"),
  replicateImageModel: text("replicate_image_model"),
  replicateImageResolution: text("replicate_image_resolution"),
  replicateImageAspectRatio: text("replicate_image_aspect_ratio"),

  // Timestamps
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),

  // Custom branding (Business plan)
  brandLogoUrl: text("brand_logo_url"),
  brandColors: text("brand_colors"), // JSON array of hex strings e.g. '["#ff0000","#0891b2"]'

  // Timezone (for scheduling posts)
  timezone: text("timezone"), // IANA timezone (e.g., "America/Los_Angeles", "Europe/Paris")

  // Content generation language (overrides any language in samples/context)
  contentLanguage: text("content_language").default("en"),

  // Free plan usage counter (resets monthly via generations_period YYYY-MM)
  generationsUsed: integer("generations_used").default(0),
  generationsPeriod: text("generations_period"),

  // Publishing preferences
  autoLikeAfterPublish: integer("auto_like_after_publish", { mode: "boolean" }).default(true),

});

// Sessions table for NextAuth
export const sessions = sqliteTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: integer("expires", { mode: "timestamp" }).notNull(),
});

// Accounts table for OAuth providers
export const accounts = sqliteTable(
  "accounts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (account) => ({
    compoundKey: primaryKey({
      columns: [account.provider, account.providerAccountId],
    }),
  })
);

// Verification tokens for email verification
export const verificationTokens = sqliteTable(
  "verification_tokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: integer("expires", { mode: "timestamp" }).notNull(),
  },
  (vt) => ({
    compoundKey: primaryKey({ columns: [vt.identifier, vt.token] }),
  })
);

// Posts table
export const posts = sqliteTable("posts", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  /**
   * This table is also the publish queue.
   *
   * v2 publishes through the browser, so the app cannot do it: it hands the
   * work to the worker and the worker reads it back from here. A separate queue
   * table would have carried a second copy of the status, the time, the URL and
   * the error, and those two copies would disagree the first time a publish
   * failed halfway.
   *
   * queued     the user pressed Publish and the worker has not picked it up yet
   * scheduled  waiting for its slot, and due once scheduled_at has passed
   * publishing claimed by a worker, browser open
   */
  status: text("status", {
    enum: ["draft", "scheduled", "queued", "publishing", "published", "failed"],
  }).default("draft"),
  postType: text("post_type", { enum: ["text", "image", "carousel", "video"] }).default("text"),
  scheduledAt: integer("scheduled_at", { mode: "timestamp" }),
  publishedAt: integer("published_at", { mode: "timestamp" }),
  /**
   * Which LinkedIn account this went out from, written when the worker claims
   * the post rather than when the user writes it. A workspace can hold several
   * accounts and the answer to "where did this appear" has to survive somebody
   * later disconnecting one of them.
   */
  linkedinAccountId: text("linkedin_account_id"),
  /** Publish attempts so far. Three failures stop the retries and tell the user. */
  publishAttempts: integer("publish_attempts").notNull().default(0),
  /** When a worker claimed it. A claim older than the lease is a dead worker, and the post is freed. */
  publishClaimedAt: integer("publish_claimed_at", { mode: "timestamp" }),
  /**
   * When the owner was emailed that this post did not go out.
   *
   * A failed post used to say so on its own row and nowhere else, so the only
   * way to learn about it was to open the dashboard and notice. Set once, so a
   * post is never mailed about twice, and left alone afterwards.
   */
  failureNotifiedAt: integer("failure_notified_at", { mode: "timestamp" }),
  /** Set once the first comment lands, so a retried post never comments twice. */
  firstCommentPostedAt: integer("first_comment_posted_at", { mode: "timestamp" }),
  /**
   * How many times the first comment has been tried.
   *
   * The comment happens after the post is already published, so a failure there
   * cannot cost the post an attempt and cannot go back through the queue. Until
   * this column existed it could not be retried either: a post published while
   * the feed lagged, or a comment box that refused the text, left the comment
   * unwritten for good (Mohamed, 2026-09-23). The sweep reads this to stop
   * after a few honest tries instead of visiting the post every minute.
   */
  firstCommentAttempts: integer("first_comment_attempts").notNull().default(0),
  /**
   * When this post was handed to LinkedIn's own scheduler.
   *
   * A scheduled post is not published by us at its minute. Hours earlier, in
   * the account's evening, the session writes it into the composer and uses
   * LinkedIn's Schedule control, exactly as a person planning tomorrow's post
   * does. LinkedIn then publishes it itself. Nothing of ours is awake at 09:00,
   * which is the whole point: a session that opens at the same minute every
   * time is the pattern, not the post.
   *
   * Null on a scheduled post means it has not been handed over yet.
   */
  linkedinScheduledAt: integer("linkedin_scheduled_at", { mode: "timestamp" }),
  linkedinPostId: text("linkedin_post_id"),
  linkedinPostUrl: text("linkedin_post_url"),
  linkedinImageUrl: text("linkedin_image_url"), // R2 URL of the post's image (synced from LinkedIn)
  syncedFromLinkedin: integer("synced_from_linkedin", { mode: "boolean" }).default(false),
  // QStash message ID for scheduled posts (used to cancel/reschedule)
  qstashMessageId: text("qstash_message_id"),
  // First comment to auto-post after publication (1-5 min delay)
  firstComment: text("first_comment"),
  // Store metadata like formatting options, hashtags, etc.
  metadata: text("metadata"), // JSON string
  // Error message if publishing failed
  errorMessage: text("error_message"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
}, (table) => [
  // The worker asks "what is due" every minute, across every customer, so this
  // one is the difference between an index scan and a full table read.
  index("idx_posts_publish_due").on(table.status, table.scheduledAt),
]);

// Media table for images, carousels, videos
export const media = sqliteTable("media", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  postId: text("post_id")
    .references(() => posts.id, { onDelete: "cascade" }),
  // Storage info
  storageKey: text("storage_key").notNull(), // R2 object key
  storageUrl: text("storage_url").notNull(), // Public URL
  // File info
  fileName: text("file_name"),
  mimeType: text("mime_type").notNull(),
  fileSize: integer("file_size"), // bytes
  width: integer("width"),
  height: integer("height"),
  // For carousels - order of slides
  sortOrder: integer("sort_order").default(0),
  // Metadata like alt text, captions
  altText: text("alt_text"),
  caption: text("caption"),
  // Status
  status: text("status", { enum: ["uploading", "ready", "deleted"] }).default("uploading"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Ideas table
export const ideas = sqliteTable("ideas", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  content: text("content"),
  source: text("source"), // e.g., "reddit", "manual", "ai"
  sourceUrl: text("source_url"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Waitlist table for pre-launch email capture
export const waitlist = sqliteTable("waitlist", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name"),
  status: text("status", { enum: ["pending", "invited", "converted"] }).default("pending"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Beta users table - separate from waitlist, for beta testers who get free business plan
export const betaUsers = sqliteTable("beta_users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name"),
  converted: integer("converted", { mode: "boolean" }).default(false), // True when user signs up
  convertedAt: integer("converted_at", { mode: "timestamp" }), // When they signed up
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Password reset tokens table
// Note: We store a hash of the token, not the token itself
// This way if the DB is breached, tokens can't be used directly
export const passwordResetTokens = sqliteTable("password_reset_tokens", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(), // SHA-256 hash of the token
  expires: integer("expires", { mode: "timestamp" }).notNull(),
  used: integer("used", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// BUSINESS PLAN FEATURES
// ============================================

// A/B Testing table
export const abTests = sqliteTable("ab_tests", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  status: text("status", { enum: ["draft", "running", "paused", "completed"] }).default("draft"),
  variantAContent: text("variant_a_content").notNull(),
  variantBContent: text("variant_b_content").notNull(),
  variantAPostId: text("variant_a_post_id").references(() => posts.id),
  variantBPostId: text("variant_b_post_id").references(() => posts.id),
  // Variant A stats
  variantAImpressions: integer("variant_a_impressions").default(0),
  variantAReactions: integer("variant_a_reactions").default(0),
  variantAComments: integer("variant_a_comments").default(0),
  variantAShares: integer("variant_a_shares").default(0),
  // Variant B stats
  variantBImpressions: integer("variant_b_impressions").default(0),
  variantBReactions: integer("variant_b_reactions").default(0),
  variantBComments: integer("variant_b_comments").default(0),
  variantBShares: integer("variant_b_shares").default(0),
  winningVariant: text("winning_variant", { enum: ["a", "b"] }),
  startedAt: integer("started_at", { mode: "timestamp" }),
  endedAt: integer("ended_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Teams table
export const teams = sqliteTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Team members table
export const teamMembers = sqliteTable("team_members", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "admin", "member"] }).default("member"),
  notifyOnCompanyPost: integer("notify_on_company_post", { mode: "boolean" }).default(true),
  invitedAt: integer("invited_at", { mode: "timestamp" }).default(new Date()),
  acceptedAt: integer("accepted_at", { mode: "timestamp" }),
});

// Team invites table
export const teamInvites = sqliteTable("team_invites", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role", { enum: ["admin", "member"] }).default("member"),
  token: text("token").notNull().unique(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// API keys table
export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(), // SHA-256 of the key
  keyPrefix: text("key_prefix").notNull(), // First 8 chars for identification
  scopes: text("scopes"), // JSON array: ["posts:read", "posts:write", etc.]
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// API logs table
export const apiLogs = sqliteTable("api_logs", {
  id: text("id").primaryKey(),
  apiKeyId: text("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull(),
  method: text("method").notNull(),
  statusCode: integer("status_code"),
  responseTime: integer("response_time"), // ms
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Post analytics table (for advanced analytics)
/**
 * One follower count per account per day, read off the profile by the worker.
 *
 * There is no API to ask any more, so the number comes from the same place a
 * person reads it: their own profile. One row a day is enough to draw the
 * growth line and small enough to keep for ever.
 */
export const accountFollowers = sqliteTable(
  "account_followers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    linkedinAccountId: text("linkedin_account_id")
      .notNull()
      .references(() => linkedinAccounts.id, { onDelete: "cascade" }),
    /** Days since the epoch, so one reading a day is enforced by the index. */
    day: integer("day").notNull(),
    count: integer("count").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("uq_account_followers_day").on(table.linkedinAccountId, table.day),
  ]
);

export const postAnalytics = sqliteTable("post_analytics", {
  id: text("id").primaryKey(),
  postId: text("post_id")
    .notNull()
    .references(() => posts.id, { onDelete: "cascade" }),
  date: integer("date", { mode: "timestamp" }).notNull(),
  impressions: integer("impressions").default(0),
  reactions: integer("reactions").default(0),
  comments: integer("comments").default(0),
  shares: integer("shares").default(0),
  clicks: integer("clicks").default(0),
  engagementRate: text("engagement_rate"), // stored as decimal string
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// ENGAGEMENT TRACKING
// ============================================

// Daily engagement actions tracking
export const engagementActions = sqliteTable("engagement_actions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type", { enum: ["like", "comment"] }).notNull(),
  linkedinPostId: text("linkedin_post_id"), // The LinkedIn post URN that was liked/commented
  commentContent: text("comment_content"),
  reactionType: text("reaction_type").default("LIKE"), // LIKE, PRAISE, APPRECIATION, EMPATHY, INTEREST, ENTERTAINMENT
  date: text("date").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// User engagement objectives (settings)
export const engagementObjectives = sqliteTable("engagement_objectives", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  dailyLikes: integer("daily_likes").default(10),
  dailyComments: integer("daily_comments").default(5),
  postsPerProfile: integer("posts_per_profile").default(2),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// NETWORK NOTIFICATIONS
// ============================================

export const networkNotificationGroups = sqliteTable("network_notification_groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

export const networkNotificationMembers = sqliteTable("network_notification_members", {
  id: text("id").primaryKey(),
  groupId: text("group_id")
    .notNull()
    .references(() => networkNotificationGroups.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  status: text("status", { enum: ["invited", "accepted", "declined"] }).default("invited"),
  inviteToken: text("invite_token").unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  acceptedAt: integer("accepted_at", { mode: "timestamp" }),
});

export const networkNotificationPosts = sqliteTable("network_notification_posts", {
  id: text("id").primaryKey(),
  groupId: text("group_id")
    .notNull()
    .references(() => networkNotificationGroups.id, { onDelete: "cascade" }),
  postId: text("post_id")
    .references(() => posts.id, { onDelete: "cascade" }),
  linkedinPostId: text("linkedin_post_id").notNull(),
  publishedByUserId: text("published_by_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  postContent: text("post_content").notNull(),
  notifiedAt: integer("notified_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// ABANDONED CART RECOVERY
// ============================================

// Track abandoned checkout sessions for email recovery sequence
export const abandonedCheckouts = sqliteTable("abandoned_checkouts", {
  id: text("id").primaryKey(),
  // User info
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  name: text("name"),
  // Stripe info
  stripeSessionId: text("stripe_session_id").notNull().unique(),
  // "starter" is historical: the tier is gone, but rows created while it
  // existed still have to be readable in the admin view.
  planId: text("plan_id", { enum: ["starter", "pro", "business"] }).notNull(),
  recoveryUrl: text("recovery_url"), // Stripe recovery URL (valid for 30 days)
  recoveryUrlExpiresAt: integer("recovery_url_expires_at", { mode: "timestamp" }),
  // Status
  status: text("status", { enum: ["pending", "recovered", "expired", "unsubscribed"] }).default("pending"),
  recoveredAt: integer("recovered_at", { mode: "timestamp" }), // When they completed checkout
  // Timestamps
  abandonedAt: integer("abandoned_at", { mode: "timestamp" }).notNull(), // When checkout session expired
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// ADMIN FEATURES
// ============================================

// Cookie consent tracking table
export const cookieConsents = sqliteTable("cookie_consents", {
  id: text("id").primaryKey(),
  visitorId: text("visitor_id").notNull(), // Anonymous visitor identifier
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }), // Optional if user is logged in
  // Consent choices
  necessary: integer("necessary", { mode: "boolean" }).default(true), // Always true
  analytics: integer("analytics", { mode: "boolean" }).default(false),
  marketing: integer("marketing", { mode: "boolean" }).default(false),
  // Status
  status: text("status", { enum: ["accepted_all", "rejected_all", "customized"] }).notNull(),
  // Metadata
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  country: text("country"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
});

// Data removal requests table
export const dataRemovalRequests = sqliteTable("data_removal_requests", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  status: text("status", { enum: ["pending", "processing", "completed", "rejected"] }).default("pending"),
  reason: text("reason"), // Optional reason from user
  adminNotes: text("admin_notes"), // Admin notes about the request
  processedAt: integer("processed_at", { mode: "timestamp" }),
  processedBy: text("processed_by").references(() => users.id), // Admin who processed it
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// User saved carousel templates
export const userTemplates = sqliteTable("user_templates", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  thumbnail: text("thumbnail"), // Base64 or URL to thumbnail image
  canvasJson: text("canvas_json").notNull(), // Fabric.js canvas JSON
  category: text("category").default("custom"), // custom, or copied from template category
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
});

// User saved carousels (multi-slide)
export const savedCarousels = sqliteTable("saved_carousels", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  thumbnail: text("thumbnail"), // Base64 data URL of first slide preview
  slidesJson: text("slides_json").notNull(), // JSON array of all slides with their Fabric.js canvas data
  slideCount: integer("slide_count").default(1),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
});

// ============================================
// BLOG
// ============================================

// Blog comments table
export const blogComments = sqliteTable("blog_comments", {
  id: text("id").primaryKey(),
  blogSlug: text("blog_slug").notNull(),
  authorName: text("author_name").notNull(),
  authorEmail: text("author_email").notNull(),
  content: text("content").notNull(),
  isApproved: integer("is_approved", { mode: "boolean" }).default(false),
  parentId: text("parent_id"),
  isTeam: integer("is_team", { mode: "boolean" }).default(false),
  createdAt: text("created_at"),
});

// ============================================
// AFFILIATE PROGRAM
// ============================================

// Affiliates table - partners who earn commission
export const affiliates = sqliteTable("affiliates", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  referralCode: text("referral_code").notNull().unique(),
  status: text("status", { enum: ["pending", "approved", "rejected", "suspended"] }).default("pending"),
  promotionPlan: text("promotion_plan"), // How they plan to promote LinkedGrow
  paypalEmail: text("paypal_email"),
  totalClicks: integer("total_clicks").default(0),
  totalSignups: integer("total_signups").default(0),
  totalConversions: integer("total_conversions").default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(new Date()),
});

// Affiliate referrals - users who signed up via an affiliate link
export const affiliateReferrals = sqliteTable("affiliate_referrals", {
  id: text("id").primaryKey(),
  affiliateId: text("affiliate_id")
    .notNull()
    .references(() => affiliates.id, { onDelete: "cascade" }),
  referredUserId: text("referred_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["signed_up", "converted", "churned"] }).default("signed_up"),
  convertedAt: integer("converted_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Affiliate commissions - earnings per invoice payment (actual amount paid)
export const affiliateCommissions = sqliteTable("affiliate_commissions", {
  id: text("id").primaryKey(),
  affiliateId: text("affiliate_id")
    .notNull()
    .references(() => affiliates.id, { onDelete: "cascade" }),
  referralId: text("referral_id")
    .notNull()
    .references(() => affiliateReferrals.id, { onDelete: "cascade" }),
  stripeInvoiceId: text("stripe_invoice_id").notNull(),
  invoiceAmount: integer("invoice_amount").notNull(), // cents - actual amount paid after discounts
  commissionAmount: integer("commission_amount").notNull(), // cents (30% of invoiceAmount)
  commissionRate: integer("commission_rate").default(30),
  availableAt: integer("available_at", { mode: "timestamp" }).notNull(), // 30 days after payment
  paidOut: integer("paid_out", { mode: "boolean" }).default(false),
  paidOutAt: integer("paid_out_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

// Affiliate payouts - manual PayPal payouts
export const affiliatePayouts = sqliteTable("affiliate_payouts", {
  id: text("id").primaryKey(),
  affiliateId: text("affiliate_id")
    .notNull()
    .references(() => affiliates.id, { onDelete: "cascade" }),
  amount: integer("amount").notNull(), // cents
  method: text("method").default("paypal"),
  paypalEmail: text("paypal_email").notNull(),
  status: text("status", { enum: ["pending", "completed", "failed"] }).default("pending"),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
  completedAt: integer("completed_at", { mode: "timestamp" }),
});

// ============================================
// TYPE EXPORTS
// ============================================

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Post = typeof posts.$inferSelect;
export type NewPost = typeof posts.$inferInsert;
export type Media = typeof media.$inferSelect;
export type NewMedia = typeof media.$inferInsert;
export type Idea = typeof ideas.$inferSelect;
export type NewIdea = typeof ideas.$inferInsert;
export type Waitlist = typeof waitlist.$inferSelect;
export type NewWaitlist = typeof waitlist.$inferInsert;
export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type NewPasswordResetToken = typeof passwordResetTokens.$inferInsert;
export type AbTest = typeof abTests.$inferSelect;
export type NewAbTest = typeof abTests.$inferInsert;
export type Team = typeof teams.$inferSelect;
export type NewTeam = typeof teams.$inferInsert;
export type TeamMember = typeof teamMembers.$inferSelect;
export type NewTeamMember = typeof teamMembers.$inferInsert;
export type TeamInvite = typeof teamInvites.$inferSelect;
export type NewTeamInvite = typeof teamInvites.$inferInsert;
export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;
export type ApiLog = typeof apiLogs.$inferSelect;
export type NewApiLog = typeof apiLogs.$inferInsert;
export type PostAnalytics = typeof postAnalytics.$inferSelect;
export type NewPostAnalytics = typeof postAnalytics.$inferInsert;
export type EngagementAction = typeof engagementActions.$inferSelect;
export type NewEngagementAction = typeof engagementActions.$inferInsert;
export type UserTemplate = typeof userTemplates.$inferSelect;
export type NewUserTemplate = typeof userTemplates.$inferInsert;
export type SavedCarousel = typeof savedCarousels.$inferSelect;
export type NewSavedCarousel = typeof savedCarousels.$inferInsert;
export type EngagementObjective = typeof engagementObjectives.$inferSelect;
export type NewEngagementObjective = typeof engagementObjectives.$inferInsert;
export type CookieConsent = typeof cookieConsents.$inferSelect;
export type NewCookieConsent = typeof cookieConsents.$inferInsert;
export type DataRemovalRequest = typeof dataRemovalRequests.$inferSelect;
export type NewDataRemovalRequest = typeof dataRemovalRequests.$inferInsert;
export type BetaUser = typeof betaUsers.$inferSelect;
export type NewBetaUser = typeof betaUsers.$inferInsert;
export type AbandonedCheckout = typeof abandonedCheckouts.$inferSelect;
export type NewAbandonedCheckout = typeof abandonedCheckouts.$inferInsert;
export type BlogComment = typeof blogComments.$inferSelect;
export type NewBlogComment = typeof blogComments.$inferInsert;

// Blog post status tracking (content stays in static page.tsx files)
export const blogPosts = sqliteTable("blog_posts", {
  slug: text("slug").primaryKey(),
  status: text("status", { enum: ["draft", "scheduled", "published"] }).default("draft").notNull(),
  scheduledAt: integer("scheduled_at", { mode: "timestamp" }),
  publishedAt: integer("published_at", { mode: "timestamp" }),
  qstashMessageId: text("qstash_message_id"),
  createdAt: integer("created_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

export type BlogPostStatus = typeof blogPosts.$inferSelect;
export type NewBlogPostStatus = typeof blogPosts.$inferInsert;

// Docs feedback
export const docsFeedback = sqliteTable("docs_feedback", {
  id: text("id").primaryKey(),
  articleSlug: text("article_slug").notNull(),
  categorySlug: text("category_slug").notNull(),
  helpful: integer("helpful", { mode: "boolean" }).notNull(),
  reason: text("reason"),
  createdAt: integer("created_at", { mode: "timestamp" }).default(new Date()),
});

export type DocsFeedback = typeof docsFeedback.$inferSelect;
export type NewDocsFeedback = typeof docsFeedback.$inferInsert;

// ============================================
// REDEMPTION CODES (marketplace LTDs)
// ============================================

export const redemptionCodes = sqliteTable("redemption_codes", {
  code: text("code").primaryKey(),
  batch: text("batch").notNull(),
  source: text("source", { enum: ["dealify", "dealmirror", "dealfuel", "appsumo"] }).notNull(),
  plan: text("plan", { enum: ["business"] }).notNull().default("business"),
  status: text("status", { enum: ["unused", "redeemed", "revoked"] }).notNull().default("unused"),
  redeemedBy: text("redeemed_by").references(() => users.id, { onDelete: "set null" }),
  redeemedAt: integer("redeemed_at", { mode: "timestamp" }),
  /** Set when an annual code is redeemed: one year later. Null on the lifetime codes of v1. */
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export type RedemptionCode = typeof redemptionCodes.$inferSelect;
export type NewRedemptionCode = typeof redemptionCodes.$inferInsert;

// ============================================
// SUPPORT TICKETS
// ============================================

export const supportTickets = sqliteTable("support_tickets", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  subject: text("subject").notNull(),
  category: text("category", {
    enum: ["billing", "bug", "feature_request", "account", "other"],
  })
    .notNull()
    .default("other"),
  status: text("status", {
    enum: ["open", "in_progress", "resolved", "closed"],
  })
    .notNull()
    .default("open"),
  priority: text("priority", { enum: ["low", "normal", "high"] })
    .notNull()
    .default("normal"),
  // Tracks the source so chatbot-originated tickets can be distinguished from
  // dashboard-originated ones in the admin view.
  source: text("source", { enum: ["dashboard", "chatbot"] })
    .notNull()
    .default("dashboard"),
  // Set when the admin sends a review-request after resolving. Used to hide
  // the "Send review request" button on subsequent admin views (one ask per
  // ticket - we don't want to spam happy customers).
  reviewRequestSentAt: integer("review_request_sent_at", { mode: "timestamp" }),
  // Activity tracking - drives the 14-day auto-close cron and unread badges.
  lastUserReplyAt: integer("last_user_reply_at", { mode: "timestamp" }),
  lastAdminReplyAt: integer("last_admin_reply_at", { mode: "timestamp" }),
  hasUnreadForUser: integer("has_unread_for_user", { mode: "boolean" })
    .notNull()
    .default(false),
  hasUnreadForAdmin: integer("has_unread_for_admin", { mode: "boolean" })
    .notNull()
    .default(true),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  closedAt: integer("closed_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const supportMessages = sqliteTable("support_messages", {
  id: text("id").primaryKey(),
  ticketId: text("ticket_id")
    .notNull()
    .references(() => supportTickets.id, { onDelete: "cascade" }),
  // senderId can be null for system messages (e.g. the auto-close template).
  senderId: text("sender_id").references(() => users.id, {
    onDelete: "set null",
  }),
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
  // System messages are admin-side templated messages (auto-close, review
  // request, thank-you) - rendered with a different style on the frontend.
  isSystem: integer("is_system", { mode: "boolean" }).notNull().default(false),
  // Drives the frontend renderer:
  //   text             -> plain prose (default for both user + admin replies)
  //   review_request   -> renders the 3 brand logo cards inline
  //   thank_you        -> renders a thank-you panel with "Open another" CTA
  //   auto_close       -> renders the 14-day auto-close notice
  kind: text("kind", { enum: ["text", "review_request", "thank_you", "auto_close"] })
    .notNull()
    .default("text"),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export type SupportTicket = typeof supportTickets.$inferSelect;
export type NewSupportTicket = typeof supportTickets.$inferInsert;
export type SupportMessage = typeof supportMessages.$inferSelect;
export type NewSupportMessage = typeof supportMessages.$inferInsert;
export type Affiliate = typeof affiliates.$inferSelect;
export type NewAffiliate = typeof affiliates.$inferInsert;
export type AffiliateReferral = typeof affiliateReferrals.$inferSelect;
export type NewAffiliateReferral = typeof affiliateReferrals.$inferInsert;
export type AffiliateCommission = typeof affiliateCommissions.$inferSelect;
export type NewAffiliateCommission = typeof affiliateCommissions.$inferInsert;
export type AffiliatePayout = typeof affiliatePayouts.$inferSelect;
export type NewAffiliatePayout = typeof affiliatePayouts.$inferInsert;

// ===== v2: agents =====
// "workspace" is the owner user id, resolved through getAISettingsUser. The
// product has teams but no workspaces table, and adding one would fork
// ownership across two places.

// A connected LinkedIn account. Credentials are AES-256-GCM ciphertext and are
// never selected into an API response.
export const linkedinAccounts = sqliteTable("linkedin_accounts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  passwordEncrypted: text("password_encrypted").notNull(),
  /**
   * Optional, and deliberately not asked for by default.
   *
   * Nicolas, 2026-07-30: asking a normal person for the TOTP *setup key*, the
   * long string behind the QR code, is unusable. LinkedIn shows it once when
   * two-factor is switched on and never again, so anybody who already has 2FA
   * would have to turn it off and back on to find it. The default flow asks for
   * the 6-digit code at the moment LinkedIn asks for it, which is what people
   * already know how to do. This field stays for the few who want the session
   * to re-authenticate with no human at all, and it is the only thing that
   * makes a re-login months later fully unattended.
   */
  totpSecretEncrypted: text("totp_secret_encrypted"),
  /**
   * The live handoff for a sign-in challenge.
   *
   * `awaiting_code` means a browser is sitting on LinkedIn's verification page
   * right now with the customer's session half open, and the dashboard should
   * be showing an input. The code is short-lived by nature, a TOTP one lasts 30
   * seconds, so the worker polls every couple of seconds and clears the field
   * the moment it is used.
   */
  challengeState: text("challenge_state", {
    // `awaiting_approval` is the one a real account actually meets: LinkedIn
    // pushes a notification to the phones already carrying its app and waits
    // for a tap on Yes, with no code and no input anywhere on the page.
    enum: ["none", "awaiting_code", "awaiting_approval", "submitted", "failed"],
  })
    .notNull()
    .default("none"),
  /** What the page is asking for, so the dashboard can name it: an
   *  authenticator app, a text message, or an email. */
  challengeKind: text("challenge_kind"),
  challengeCodeEncrypted: text("challenge_code_encrypted"),
  challengeAskedAt: integer("challenge_asked_at", { mode: "timestamp" }),
  /**
   * The last time LinkedIn asked this account to prove itself, kept for good.
   *
   * challengeAskedAt is cleared the moment the account signs back in, which is
   * right for "is there a challenge open" and destroys the only record that one
   * ever happened. The health panel then read the current status and told the
   * customer "LinkedIn has not asked this account to verify anything since it
   * was connected", hours after LinkedIn had asked exactly that.
   *
   * This one is never cleared. A verification in the past is a fact about the
   * account and it is the fact somebody wants when they are deciding how hard
   * to push it.
   */
  lastChallengeAt: integer("last_challenge_at", { mode: "timestamp" }),
  /**
   * When the owner was emailed about the challenge this account is sitting in.
   *
   * The alert used to hang off an agent_events row, which only `flagAccount`
   * ever wrote, and `flagAccount` needs an agent. The sign-in pass sets
   * `status = 'challenged'` with its own SQL and no event, so a challenge that
   * came from a sign-in was never mailed to anybody: Nicolas's own account sat
   * challenged from 2026-09-08 19:50 with nothing sent, and two others had been
   * in that state for three weeks. Reading the account's own status instead
   * cannot be forgotten by a code path that sets it.
   *
   * Cleared whenever the account leaves the challenge, so the next one mails.
   */
  challengeNotifiedAt: integer("challenge_notified_at", { mode: "timestamp" }),
  profileId: text("profile_id"),
  profileUrl: text("profile_url"),
  fullName: text("full_name"),
  headline: text("headline"),
  avatarUrl: text("avatar_url"),
  country: text("country").notNull(),
  proxyAllocationId: text("proxy_allocation_id"),
  // R2 key for the archived Chrome profile. The blob never lives in Turso.
  sessionRef: text("session_ref"),
  // Warm-up belongs to the ACCOUNT, not the agent: LinkedIn watches the
  // account, so an aged account that gets a new agent must keep its earned
  // pace, and only a freshly connected account starts the ramp over.
  warmupStartedAt: integer("warmup_started_at", { mode: "timestamp" }),
  /**
   * Invitations a day this profile may send once it is warmed up.
   *
   * It lives here rather than on the agent because LinkedIn watches the
   * profile. Several agents can drive one account and they share this one
   * budget; a per-agent cap cannot see its siblings, so two agents at 25 each
   * would send 50 a day from one profile and lose it.
   *
   * 20 is LinkedIn's own daily soft cap on a free or Premium account in 2026:
   * past roughly 20 to 25 a day it starts throttling. The weekly ceiling of 100
   * usually binds first anyway, which is why the envelope takes the smallest of
   * the three limits. The old default of 8 was ours and was invented.
   */
  dailyInviteCap: integer("daily_invite_cap").notNull().default(20),
  // Moving an account to another country reallocates its address and resets
  // the trust that address had built, so section 5b bounds how often it can
  // happen. Counted here rather than in the interface alone.
  countryChanges: integer("country_changes").notNull().default(0),
  lastCountryChangeAt: integer("last_country_change_at", { mode: "timestamp" }),
  status: text("status", {
    // These are the values the product actually writes and renders. The type
    // used to say connected/checkpoint, which nothing wrote and nothing read,
    // so an account that signed in successfully was invisible to every query
    // that trusted the type. Found on 2026-07-31.
    enum: ["pending", "active", "challenged", "restricted", "disconnected"],
  })
    .notNull()
    .default("pending"),
  statusReason: text("status_reason"),
  /**
   * How many times the worker has tried to sign this account in, and when it
   * last tried.
   *
   * The connect loop reads every account still `pending`, so without a counter
   * a wrong password means another sign-in attempt every few seconds, from one
   * address, until somebody notices. LinkedIn restricts real profiles for less.
   * Three tries with a growing gap, then the account is marked `challenged`
   * with a sentence naming the likely cause. Reset to 0 on a successful
   * sign-in, so a re-login months later starts with a full budget.
   */
  signInAttempts: integer("sign_in_attempts").notNull().default(0),
  lastCheckAt: integer("last_check_at", { mode: "timestamp" }),
  /**
   * How this account signs in to LinkedIn.
   *
   * `password` is the form the product always had: the email and password are
   * stored encrypted and the worker signs in, and back in, on its own.
   * `window` means the owner signed in themselves on LinkedIn's own page,
   * streamed from the worker's Chrome (src/lib/remote-login.ts). There is no
   * password on the row, so the worker never signs a window account in by
   * itself: when LinkedIn ends the session, the owner opens the window again.
   */
  loginMethod: text("login_method", { enum: ["password", "window"] })
    .notNull()
    .default("password"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * One remote login window: LinkedIn's sign in page, streamed from the worker's
 * Chrome on the account's dedicated address, driven by its owner from the
 * dashboard.
 *
 * The worker writes the newest frame here and the dashboard polls it. The
 * frame is a JPEG of LinkedIn's page, the person's own screen, so it is only
 * ever served to the workspace that owns the account and it is cleared the
 * moment the window closes.
 */
export const remoteLogins = sqliteTable("remote_logins", {
  id: text("id").primaryKey(),
  linkedinAccountId: text("linkedin_account_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  status: text("status", { enum: ["waiting", "live", "done", "failed", "expired"] })
    .notNull()
    .default("waiting"),
  message: text("message"),
  /** The newest JPEG, base64. */
  frame: text("frame"),
  frameSeq: integer("frame_seq").notNull().default(0),
  /** CSS pixels of the page, which is what a click is expressed in. */
  frameWidth: integer("frame_width"),
  frameHeight: integer("frame_height"),
  /** The last dashboard poll, so a window nobody watches is closed. */
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
});

/**
 * What the owner did in the window, waiting for the worker to replay it.
 *
 * Text typed here can be the LinkedIn password, so a row lives only until the
 * worker's next poll, which applies it and deletes it in the same breath.
 * Nothing reads this table but the worker, and nothing logs it.
 */
export const remoteLoginInputs = sqliteTable("remote_login_inputs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  loginId: text("login_id").notNull(),
  kind: text("kind", { enum: ["click", "text", "key", "scroll"] }).notNull(),
  x: integer("x"),
  /** The vertical position of a click, or the distance of a scroll. */
  y: integer("y"),
  /** The typed text, or the name of the key. */
  text: text("text"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// Section 5c: an IP belongs to a (workspace, country) pair, never to an agent.
// A partial unique index on (workspace_id, country) WHERE status = 'active'
// enforces that in the database rather than in application code.
export const proxyAllocations = sqliteTable("proxy_allocations", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  country: text("country").notNull(),
  provider: text("provider").notNull(),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  usernameEncrypted: text("username_encrypted").notNull(),
  passwordEncrypted: text("password_encrypted").notNull(),
  /** The provider's own order identifier, needed to prolong or release. */
  providerRef: text("provider_ref"),
  status: text("status", {
    // No `cooling`. A spare address is `active` with no account bound to it,
    // and a second word for the same state is what let the dashboard and the
    // worker each fail to find addresses the other had released.
    enum: ["ordering", "active", "burned", "released"],
  })
    .notNull()
    .default("ordering"),
  /** Managed by us, or supplied by the customer through the advanced panel.
   *  A custom address is never ordered, never renewed and never released. */
  source: text("source", { enum: ["managed", "custom"] })
    .notNull()
    .default("managed"),
  /**
   * The one LinkedIn account this address serves, and never a second one.
   *
   * Section 5c, corrected 2026-07-30: the earlier model allocated per
   * (workspace, country) and let up to 3 accounts share an address. One
   * account per address costs about $2.64 a month more and removes the only
   * case where two accounts are seen from one place.
   */
  linkedinAccountId: text("linkedin_account_id").references(
    () => linkedinAccounts.id,
    { onDelete: "set null" }
  ),
  /** End of the paid term. Auto-renewal keeps the same address, so this moves
   *  forward rather than the address changing. */
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  autoRenew: integer("auto_renew", { mode: "boolean" }).notNull().default(true),
  /** The monthly exit check: an address that was residential when bought can
   *  be reclassified later, and we want to move before LinkedIn notices. */
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
  lastExitIp: text("last_exit_ip"),
  lastAsn: text("last_asn"),
  lastAsnOrg: text("last_asn_org"),
  /** True when the last check said the exit looks like a hosting network
   *  rather than a consumer ISP. Alerts, never auto-pauses. */
  exitLooksHosted: integer("exit_looks_hosted", { mode: "boolean" })
    .notNull()
    .default(false),
  /**
   * The country this address is REGISTERED to, which is a different question
   * from where a geolocation database places it today.
   *
   * On 2026-07-31 LinkedIn emailed three times about one address: Paris once,
   * Vilnius twice, same night, same session. ipinfo, ip-api and iplocation all
   * said Paris; the RIPE record for the block says netname BITE-HRS, country
   * LT. The reseller had published a geofeed claiming Paris and LinkedIn did
   * not believe it, or did not always. An account that appears to move between
   * countries while its browser insists on Europe/Paris is an account that
   * keeps being asked to prove itself.
   *
   * Recorded rather than enforced: the address is only knowable after it is
   * paid for, so refusing would strand the money and could stop every signup
   * in a country whose whole range is registered elsewhere. Whether a supplier
   * is acceptable is a decision for a person who can call one.
   */
  registryCountry: text("registry_country"),
  burnedAt: integer("burned_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  index("idx_proxy_alloc_account").on(table.linkedinAccountId),
  index("idx_proxy_alloc_free").on(table.status, table.country),
  // One live address per LinkedIn account. It replaced a unique index on
  // (workspace, country) on 2026-07-31, which was the earlier model where up to
  // three accounts shared an address. That index outlived the decision and
  // blocked both a second French account in one workspace and any spare sitting
  // in the buffer, since a buffer row has no account and the pair collided.
  // Applied as a partial index in SQL: Drizzle cannot express the WHERE.
  uniqueIndex("uq_proxy_account_active").on(table.linkedinAccountId),
]);

// An agent is one ICP: its own sources, scoring, tone and sequence. Several
// agents can send from one LinkedIn account and they divide that account's
// daily budget, because the limit is LinkedIn's and it watches the profile.
// The sender cannot change after creation (section 7b).
export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  linkedinAccountId: text("linkedin_account_id")
    .notNull()
    .references(() => linkedinAccounts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  status: text("status", {
    enum: ["paused", "warming", "active", "stopped", "blocked"],
  })
    .notNull()
    .default("paused"),
  pausedReason: text("paused_reason"),
  /**
   * What this agent has learned about who actually converts, in a few hundred
   * bytes. Rewritten on every revision rather than appended to, so it never
   * grows, and never shared: two agents on one account may sell different
   * things to different people.
   */
  memory: text("memory"),
  memoryRev: integer("memory_rev").notNull().default(0),
  memoryAt: integer("memory_at", { mode: "timestamp" }),
  // The client's site, read once to pre-fill the ICP so the agent knows the business.
  website: text("website"),
  icpSummary: text("icp_summary"),
  jobRoles: text("job_roles"),
  industries: text("industries"),
  /**
   * The countries this agent may look in, as a JSON array of ISO 3166-1 alpha-2
   * codes. Empty or null is worldwide, which is the default.
   *
   * Free text until 2026-09-04, and free text is why the setting did nothing:
   * "Americas" matches no place LinkedIn prints and "Allemagne" never equals
   * "Germany", so an agent aimed at one continent worked the whole world. Only
   * normaliseCountries from shared/countries.ts writes here now.
   */
  locations: text("locations"),
  companySizes: text("company_sizes"),
  matchLevel: text("match_level", {
    enum: ["precision", "balanced", "volume"],
  })
    .notNull()
    .default("balanced"),
  goal: text("goal", { enum: ["conversations", "meetings"] })
    .notNull()
    .default("conversations"),
  tone: text("tone", {
    enum: ["professional", "conversational", "direct"],
  })
    .notNull()
    .default("conversational"),
  companyInfo: text("company_info"),
  sequence: text("sequence"),
  skipConnected: integer("skip_connected", { mode: "boolean" })
    .notNull()
    .default(true),
  reviewMode: integer("review_mode", { mode: "boolean" })
    .notNull()
    .default(false),
  /**
   * Read LinkedIn, write nothing to it.
   *
   * The agent signs in, mines, scores and queues leads, and fills the activity feed. It never
   * likes, never invites, never messages. It is how somebody finds out whether the automation
   * works on their account before letting it act on their behalf, and reviewMode does not cover
   * that: reviewMode queues messages for approval and still sends the invitations.
   */
  observeOnly: integer("observe_only", { mode: "boolean" }).notNull().default(false),
  /**
   * JSON array of profiles this agent may contact, when it should only contact a few.
   *
   * Everything else runs normally and every other lead is queued and visible, simply never written
   * to. It is how the messages get proven on a real account without a stranger receiving one.
   * Null or empty means no restriction, which is the normal state.
   */
  testRecipients: text("test_recipients"),
  /**
   * Whether this agent may comment on other people's posts.
   *
   * Off for every agent, and turned on one at a time. The pass that comments loads only agents
   * carrying a 1, so an agent without it never enters that code at all rather than entering it and
   * being turned away.
   */
  commentEnabled: integer("comment_enabled", { mode: "boolean" }).notNull().default(false),
  /**
   * The closed list of true things this agent's owner may say about themselves.
   *
   * Data rather than code, deliberately. It is somebody's biography, so compiling it in would put a
   * private history into a public repository, and every self hosted instance would run an agent
   * claiming to have lived the same life. An agent with nothing here makes no personal claim and
   * still holds opinions.
   */
  commentFacts: text("comment_facts"),
  /**
   * The tools this agent's product can stand in for, as a JSON array of
   * { names, product, facts, price }.
   *
   * When a prospect names one, the agent names the matching product and offers it, using those facts
   * and nothing else. Empty keeps the agent on its usual sequence.
   */
  replacedTools: text("replaced_tools"),
  smartLeadFinder: integer("smart_lead_finder", { mode: "boolean" })
    .notNull()
    .default(true),
  /**
   * What the agent worked out to search for on its own, cached as JSON.
   *
   * Filled by the worker the first time smartLeadFinder has to fill a gap, and reused after, so
   * deriving it costs one model call per agent rather than one per run. Clearing this column is
   * how you make an agent re-read the business after the website changes.
   */
  derivedTargeting: text("derived_targeting"),
  timezone: text("timezone").notNull().default("Europe/Zurich"),
  // Minutes from midnight, so the envelope survives a timezone change.
  workdayStart: integer("workday_start").notNull().default(540),
  workdayEnd: integer("workday_end").notNull().default(1080),
  /**
   * Which days the agent works, as JSON day numbers where Sunday is 0.
   *
   * The worker applied Monday to Friday in code and there was nowhere to say otherwise. Saturday is
   * in the default because plenty of the people this sells to work then, and an agent that sits
   * idle two days out of seven looks broken to somebody paying by the month.
   */
  workdayDays: text("workday_days").notNull().default("[1,2,3,4,5,6]"),
  /**
   * Warm-up overrides. Null means the safe ramp, which is what almost everyone should keep.
   *
   * They exist because customers with an established account genuinely do not need four weeks of
   * training wheels, and because a limit somebody cannot change is a limit they work around by
   * running a second tool beside this one. Raising them is their decision and the screen says so.
   */
  warmupStartPerDay: integer("warmup_start_per_day"),
  warmupIncrementPerWeek: integer("warmup_increment_per_week"),
  warmupWeeks: integer("warmup_weeks"),
  lastRunAt: integer("last_run_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});
// No unique index on linkedin_account_id: one account can drive several agents,
// one per ICP. They divide that account's daily budget rather than each taking
// a full one. Section 5c.

// Wizard step 2 signals. The counters are denormalised so the Sources tab can
// show which source actually earns replies without aggregating on every render.
export const agentSources = sqliteTable("agent_sources", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  type: text("type", {
    enum: [
      "keyword",
      "market",
      "competitor",
      "brand",
      // The people who engage with the customer's own posts. The warmest room
      // they have, free to read, and created for every agent automatically by
      // the worker rather than left to the wizard.
      "own_posts",
      // One person's audience: the worker mines who engages under a named
      // creator's posts. The learner prefers these over company pages because
      // the people under a niche founder's post are pre-sorted by the subject.
      "creator",
      // A LinkedIn group the account has joined, read as a feed.
      "group",
      "buying_event",
      "linkedin_search",
      "csv",
    ],
  }).notNull(),
  label: text("label").notNull(),
  config: text("config"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  leadsFound: integer("leads_found").notNull().default(0),
  contacted: integer("contacted").notNull().default(0),
  accepted: integer("accepted").notNull().default(0),
  replied: integer("replied").notNull().default(0),
  /** Of leadsFound, how many scored well enough to be worth writing to. */
  goodLeads: integer("good_leads").notNull().default(0),
  /** How many times this source has been mined, so yield is per pass. */
  passes: integer("passes").notNull().default(0),
  /** Typed by the customer, written by the agent from what worked, or always there. */
  origin: text("origin", { enum: ["customer", "learned", "built-in"] })
    .notNull()
    .default("customer"),
  /** The source this one was learned from, when it was learned. */
  parentId: text("parent_id"),
  /** Set when the agent stopped mining it, with the reason on the next line. */
  retiredAt: integer("retired_at", { mode: "timestamp" }),
  retiredReason: text("retired_reason"),
  lastMinedAt: integer("last_mined_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// Section 9c: the lead pool is scoped to the workspace, not the agent, and the
// unique index on (workspace_id, profile_id) IS the atomic claim. Two agents
// racing for the same person resolve in the database, never in a read-then-write.
export const agentLeads = sqliteTable("agent_leads", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id").references(() => agents.id, {
    onDelete: "set null",
  }),
  sourceId: text("source_id").references(() => agentSources.id, {
    onDelete: "set null",
  }),
  profileId: text("profile_id").notNull(),
  profileUrl: text("profile_url").notNull(),
  fullName: text("full_name").notNull(),
  headline: text("headline"),
  jobTitle: text("job_title"),
  company: text("company"),
  location: text("location"),
  avatarUrl: text("avatar_url"),
  matchScore: integer("match_score"),
  // The one-line reason shown beside the score. A score with no reason is not
  // credible, so the two are stored together.
  matchReason: text("match_reason"),
  signalType: text("signal_type"),
  // Plain English, already assembled: "Commented on a post about hiring".
  signalText: text("signal_text"),
  // The proof. A signal with no link is a claim, so this is never optional in
  // practice even though the column allows it for imported leads.
  signalUrl: text("signal_url"),
  signalAuthor: text("signal_author"),
  step: text("step", {
    enum: [
      "found",
      "queued",
      "invited",
      "accepted",
      "messaged",
      "replied",
      "finished",
      "skipped",
      "excluded",
    ],
  })
    .notNull()
    .default("found"),
  /**
   * Where the relationship engine has this person, in its own vocabulary.
   *
   * `step` is the coarse funnel the dashboard draws. This is the fine state the
   * worker's sequence reads and writes (queued, connect_sent, connected,
   * hello_sent, hello_answered, conversing, intro_sent, ask_sent, handed_over),
   * and it is what says who is next in line for an invitation.
   */
  sequenceStatus: text("sequence_status"),
  /** The angle the last message took, so the next one does not repeat it. */
  angle: text("angle"),
  /**
   * Who on the team owns this conversation.
   *
   * Null until somebody takes it, which is the normal state on a one-person
   * workspace and the reason nothing about assignment shows there. On a team it
   * is what stops two people answering the same person an hour apart, each
   * assuming the other had not seen it.
   */
  assignedTo: text("assigned_to").references(() => users.id, {
    onDelete: "set null",
  }),
  assignedAt: integer("assigned_at", { mode: "timestamp" }),
  /**
   * What the last reply from this person actually meant.
   *
   * Separate from the funnel, because the funnel answers "how far along are
   * they" and this answers "was that worth anything". They disagree constantly:
   * "not interested" and "what does it cost" both end the sequence, and only
   * one of them is a lead. Every reply used to count the same in the worker's
   * source ranking, which taught one live agent to hunt its customer's rival.
   */
  replyIntent: text("reply_intent", {
    enum: ["interested", "neutral", "refused"],
  }),
  /**
   * How many DIFFERENT kinds of signal this person has produced, and which.
   *
   * Somebody who commented under a rival, came up in a search for the role, and
   * then reacted to another rival is visibly in the market. The claim used to
   * drop the second and third sightings entirely.
   */
  signalHits: integer("signal_hits").notNull().default(1),
  signalKinds: text("signal_kinds"),
  /**
   * The verdict of the only judge that counts, set by the customer.
   *
   * A reply is not a purchase and a score is not a customer, so without this
   * column the agent can only ever learn from proxies. It is the single input
   * that makes "after two months the leads look like the ones who buy" a
   * promise rather than a hope.
   */
  outcome: text("outcome", { enum: ["meeting", "customer", "not_a_fit"] }),
  outcomeAt: integer("outcome_at", { mode: "timestamp" }),
  stepAt: integer("step_at", { mode: "timestamp" }),
  foundAt: integer("found_at", { mode: "timestamp" }).notNull(),
  rejectedAt: integer("rejected_at", { mode: "timestamp" }),
  excludedReason: text("excluded_reason"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  // Section 9c: a prospect is never contacted twice by the same customer,
  // however many agents they run. The database enforces the claim, because a
  // read-then-write check races and two agents mining the same overlapping ICP
  // would both win it. Already applied to the live databases; declared here so
  // a fresh one gets it too.
  uniqueIndex("uq_agent_leads_workspace_profile").on(
    table.workspaceId,
    table.profileId
  ),
]);

// Written by a trigger on agent_leads, never by the app. Read the profile and
// signal links from the lead.
export const agentLeadOutcomes = sqliteTable("agent_lead_outcomes", {
  id: integer("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  leadId: text("lead_id")
    .notNull()
    .references(() => agentLeads.id, { onDelete: "cascade" }),
  outcome: text("outcome", { enum: ["meeting", "customer", "not_a_fit"] }).notNull(),
  recordedAt: integer("recorded_at", { mode: "timestamp" }),
}, (table) => [
  index("idx_lead_outcomes_agent").on(table.workspaceId, table.agentId, table.id),
  index("idx_lead_outcomes_lead").on(table.leadId),
]);

// Today's queue. The message body is stored rather than generated at send time,
// because section 7b requires the user to read and edit it beforehand.
export const agentQueue = sqliteTable("agent_queue", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  leadId: text("lead_id")
    .notNull()
    .references(() => agentLeads.id, { onDelete: "cascade" }),
  // The relationship sequence, in the worker's own vocabulary. dm1/dm2 were the
  // old two-message flow and are gone rather than mapped.
  action: text("action", {
    enum: [
      "visit",
      "like",
      "invite",
      "hello",
      "intro",
      "converse",
      "ask",
      "withdraw",
    ],
  }).notNull(),
  scheduledAt: integer("scheduled_at", { mode: "timestamp" }).notNull(),
  messageBody: text("message_body"),
  state: text("state", {
    enum: ["pending", "approved", "skipped", "sent", "failed"],
  })
    .notNull()
    .default("pending"),
  approvedAt: integer("approved_at", { mode: "timestamp" }),
  sentAt: integer("sent_at", { mode: "timestamp" }),
  failureReason: text("failure_reason"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * Every action the worker takes on LinkedIn, and the meter its caps read.
 *
 * Separate from agent_events, which is prose for the customer. This one is the
 * count: an invitation is one row of type "connect", a message one of type
 * "dm". Written by the worker; the dashboard only reads it, to draw the week.
 * The account id is on the row because LinkedIn's limits belong to the profile,
 * not to whatever we happen to call an agent.
 */
export const agentActions = sqliteTable("agent_actions", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  linkedinAccountId: text("linkedin_account_id")
    .notNull()
    .references(() => linkedinAccounts.id, { onDelete: "cascade" }),
  leadId: text("lead_id").references(() => agentLeads.id, {
    onDelete: "set null",
  }),
  /** connect, dm, reply, like. */
  type: text("type").notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// Every message either way. readAt drives the unread state that both the
// Replies view and the activity feed need.
export const agentMessages = sqliteTable("agent_messages", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  leadId: text("lead_id")
    .notNull()
    .references(() => agentLeads.id, { onDelete: "cascade" }),
  direction: text("direction", { enum: ["out", "in"] }).notNull(),
  step: text("step"),
  body: text("body").notNull(),
  sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
  readAt: integer("read_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * What each agent is doing at this exact moment. One row per agent, overwritten.
 *
 * Everything else here is written after the fact, which is why the dashboard
 * could only ever narrate the past: "Invitation sent to Lea Perrin" reads like
 * a log. The worker writes this one BEFORE it acts, so the ticker can say "the
 * agent is liking a post by Thomas Blanc" while it is happening, with his face
 * beside it.
 *
 * One row per agent rather than a history, so it cannot grow. Nothing deletes
 * stale rows either: a reader ignores anything older than a few minutes, which
 * is what keeps a session the watchdog killed from claiming forever that the
 * agent is still liking a post it gave up on.
 */
export const agentActivity = sqliteTable("agent_activity", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Present tense, and it reads on from the agent: "liking a post by". */
  verb: text("verb").notNull(),
  subjectName: text("subject_name"),
  subjectAvatar: text("subject_avatar"),
  subjectUrl: text("subject_url"),
  /** What it is working on when there is no person: a search term, a source. */
  detail: text("detail"),
  /** When this action began. The clock on screen counts from here. */
  startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  /**
   * The last sign of life, which is what decides whether to believe the row.
   *
   * Mining one competitor runs for minutes at a human pace, so a single
   * freshness window measured from the start would go dark while the agent was
   * still working. The worker pulses this every half minute instead.
   */
  beatAt: integer("beat_at", { mode: "timestamp" }),
});

// The activity log. message is a finished plain-English phrase, per section 2c,
// so the feed never assembles copy from a type code at render time.
export const agentEvents = sqliteTable("agent_events", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  leadId: text("lead_id").references(() => agentLeads.id, {
    onDelete: "set null",
  }),
  type: text("type").notNull(),
  message: text("message").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  // Set once the alert cron has emailed about this event. Null on every event
  // it does not email about, which is most of them.
  notifiedAt: integer("notified_at", { mode: "timestamp" }),
});

// Every model call the worker makes, written before the response is used.
// This log IS the meter the per-agent spend ceilings read (plan section 8g),
// so a call whose cost cannot be recorded is a call that does not happen.
// Scoring is the one cost line LinkedIn's own limits do not bound.
export const agentAiUsage = sqliteTable("agent_ai_usage", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  /** The monthly ceiling is a pool shared by every agent driving one LinkedIn
   *  account, so the spend has to be readable at that scope and not only per
   *  agent or per workspace. */
  linkedinAccountId: text("linkedin_account_id")
    .notNull()
    .references(() => linkedinAccounts.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  /** Which line of the bill this was: prefilter, score, note, dm1, dm2. */
  purpose: text("purpose").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  costUsd: real("cost_usd").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  index("idx_agent_ai_usage_agent_time").on(table.agentId, table.createdAt),
  index("idx_agent_ai_usage_account_time").on(table.linkedinAccountId, table.createdAt),
]);

// The switches the worker plane reads before every send.
//
// A row rather than an environment variable, deliberately: the fleet-wide halt
// is the one you reach for at 2am and it has to take effect within seconds,
// without a deploy and without restarting anything. A non-empty value is the
// reason, shown to the customer and written to the activity log.
export const workerFlags = sqliteTable("worker_flags", {
  key: text("key").primaryKey(),
  value: text("value"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export type LinkedinAccount = typeof linkedinAccounts.$inferSelect;
export type NewLinkedinAccount = typeof linkedinAccounts.$inferInsert;
export type ProxyAllocation = typeof proxyAllocations.$inferSelect;
export type NewProxyAllocation = typeof proxyAllocations.$inferInsert;
export type Agent = typeof agents.$inferSelect;
export type NewAgent = typeof agents.$inferInsert;
export type AgentSource = typeof agentSources.$inferSelect;
export type NewAgentSource = typeof agentSources.$inferInsert;
export type AgentLead = typeof agentLeads.$inferSelect;
export type NewAgentLead = typeof agentLeads.$inferInsert;
export type AgentQueueItem = typeof agentQueue.$inferSelect;
export type NewAgentQueueItem = typeof agentQueue.$inferInsert;
export type AgentMessage = typeof agentMessages.$inferSelect;
export type NewAgentMessage = typeof agentMessages.$inferInsert;
export type AgentEvent = typeof agentEvents.$inferSelect;
export type AgentAiUsage = typeof agentAiUsage.$inferSelect;
export type NewAgentEvent = typeof agentEvents.$inferInsert;

/**
 * Demo calls booked from the public /ai-sdr-software page.
 *
 * The unique index on (slot_start) where status = 'booked' lives in the
 * database and is the only real defence against two people taking the same
 * minute; the availability list is just a hint that can be seconds stale.
 */
export const demoBookings = sqliteTable("demo_bookings", {
  id: text("id").primaryKey(),
  slotStart: integer("slot_start").notNull(),
  durationMinutes: integer("duration_minutes").notNull().default(15),
  name: text("name").notNull(),
  email: text("email").notNull(),
  website: text("website"),
  note: text("note"),
  visitorTimezone: text("visitor_timezone"),
  status: text("status").notNull().default("booked"),
  googleEventId: text("google_event_id"),
  meetUrl: text("meet_url"),
  cancelToken: text("cancel_token").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export type DemoBooking = typeof demoBookings.$inferSelect;
export type NewDemoBooking = typeof demoBookings.$inferInsert;

/**
 * Daily Google Ads stats, pushed by the Ads Script running inside the Google
 * Ads account (Tools -> Scripts). The local ads agent reads the latest row,
 * applies the rules in GOOGLE-ADS.md, and messages Nicolas only when there is
 * something actionable. One row per push, payload is the raw JSON snapshot.
 */
export const googleAdsSnapshots = sqliteTable("google_ads_snapshots", {
  id: text("id").primaryKey(),
  day: text("day").notNull(),
  payload: text("payload").notNull(),
  createdAt: integer("created_at").notNull(),
});

/**
 * A configured agent waiting for its trial to start.
 *
 * The wizard lets a workspace without a subscription build the whole agent
 * (site read, targeting, schedule) so the value is on screen before the card
 * is asked for. The draft holds that work while the checkout happens; the
 * real agents row is only created once a LinkedIn account can be attached,
 * which is behind the subscription because connecting buys a dedicated IP.
 * One draft per workspace: the wizard overwrites it on every save.
 */
export const agentDrafts = sqliteTable("agent_drafts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  createdBy: text("created_by").notNull(),
  name: text("name"),
  config: text("config").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// The single settings row of a self hosted instance. See docker/migrations/002_instance_settings.sql.
export const instanceSettings = sqliteTable("instance_settings", {
  id: integer("id").primaryKey(),
  setupCompleted: integer("setup_completed", { mode: "boolean" }).notNull().default(false),
  instanceName: text("instance_name"),
  appUrl: text("app_url"),
  timezone: text("timezone"),
  adminEmail: text("admin_email"),
  allowSignups: integer("allow_signups", { mode: "boolean" }).notNull().default(false),
  agentAiProvider: text("agent_ai_provider"),
  agentAiKeyEncrypted: text("agent_ai_key_encrypted"),
  agentAiModelFast: text("agent_ai_model_fast"),
  agentAiModelWriter: text("agent_ai_model_writer"),
  agentDailyCapUsd: real("agent_daily_cap_usd").notNull().default(1.0),
  accountMonthlyCapUsd: real("account_monthly_cap_usd").notNull().default(12.0),
  proxyProvider: text("proxy_provider", { enum: ["none", "proxy-seller"] }).notNull().default("none"),
  proxySellerKeyEncrypted: text("proxy_seller_key_encrypted"),
  emailProvider: text("email_provider", { enum: ["none", "resend", "smtp", "brevo"] }).notNull().default("none"),
  emailKeyEncrypted: text("email_key_encrypted"),
  smtpHost: text("smtp_host"),
  smtpPort: integer("smtp_port"),
  smtpUser: text("smtp_user"),
  smtpPasswordEncrypted: text("smtp_password_encrypted"),
  smtpTls: integer("smtp_tls", { mode: "boolean" }).notNull().default(true),
  emailFromName: text("email_from_name"),
  emailFromAddress: text("email_from_address"),
  storageProvider: text("storage_provider", { enum: ["local", "s3"] }).notNull().default("local"),
  s3Endpoint: text("s3_endpoint"),
  s3Region: text("s3_region"),
  s3Bucket: text("s3_bucket"),
  s3AccessKeyEncrypted: text("s3_access_key_encrypted"),
  s3SecretEncrypted: text("s3_secret_encrypted"),
  s3PublicUrl: text("s3_public_url"),
  cronSecretEncrypted: text("cron_secret_encrypted"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * Comments the agent wrote and a person has not answered yet.
 *
 * The feature is approval first while it is new: the worker drafts, the owner approves, rewrites or
 * refuses, and only then does anything reach LinkedIn. One row per post per account, enforced by a
 * unique index in the database, because commenting twice under one post is the most recognisable
 * thing an automated account does.
 */
export const commentDrafts = sqliteTable("comment_drafts", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  linkedinAccountId: text("linkedin_account_id").notNull(),
  /** The post's own identifier, which also carries the time it was published. */
  activityId: text("activity_id").notNull(),
  postUrl: text("post_url").notNull(),
  postAuthor: text("post_author"),
  /** The author's profile address. Analytics group by this, never by the display name. */
  postAuthorUrl: text("post_author_url"),
  /** Nulled 7 days after a decision: half a row's weight, and nobody reads it twice. */
  postExcerpt: text("post_excerpt"),
  comment: text("comment").notNull(),
  /** What the model wrote, kept after a person rewrites it. The pair is what the agent learns from. */
  originalComment: text("original_comment"),
  /** The fact check advises rather than blocks, so its verdict travels with the draft. */
  verifyOk: integer("verify_ok"),
  verifyNote: text("verify_note"),
  status: text("status", {
    enum: ["pending", "approved", "rejected", "posted", "expired", "failed"],
  })
    .notNull()
    .default("pending"),
  /** How old the post was when the comment was written, which is what makes it worth posting. */
  minutesOldAtDraft: integer("minutes_old_at_draft"),
  createdAt: integer("created_at").notNull(),
  decidedAt: integer("decided_at"),
  postedAt: integer("posted_at"),
  /** Whether the agent also liked the post on its way out. */
  weLiked: integer("we_liked"),
  /**
   * What the comment earned, re-read hours later.
   *
   * The point of the feature is not how many comments went up, it is which creators put the account
   * in front of people who react. Without these two numbers there is no way to tell a creator worth
   * ten minutes a week from one worth none, and follower counts do not answer it.
   */
  commentLikes: integer("comment_likes"),
  commentReplies: integer("comment_replies"),
  insightsReadAt: integer("insights_read_at"),
  error: text("error"),
});

/**
 * An account's own numbers, read once a day off the three analytics pages LinkedIn gives an author.
 *
 * Two of these exist nowhere else: profile viewers and search appearances appear on no post page
 * and in no API, and they are the two an author actually watches, because they say whether the
 * writing is making anybody look. The demographics are who the followers are, which the code used
 * to declare unreadable for a personal profile and is not.
 *
 * One row per account per day, so a year is 365 small rows and the page can draw a trend.
 */
export const accountInsights = sqliteTable(
  "account_insights",
  {
    linkedinAccountId: text("linkedin_account_id").notNull(),
    /** Days since the epoch, so one row per account per day. */
    day: integer("day").notNull(),
    impressions7d: integer("impressions_7d"),
    membersReached: integer("members_reached"),
    /** Share of impressions coming from followers and connections. */
    inNetworkPercent: integer("in_network_percent"),
    reactions: integer("reactions"),
    comments: integer("comments"),
    reposts: integer("reposts"),
    saves: integer("saves"),
    followers: integer("followers"),
    profileViewers: integer("profile_viewers"),
    searchAppearances: integer("search_appearances"),
    /** JSON: the top slice per category, as LinkedIn ranks them. */
    demographics: text("demographics"),
    /**
     * JSON: whatever tiles the account overview showed, label included.
     *
     * That page carries one component key around the whole module and names no tile inside it, so
     * there is nothing to anchor per figure. The shape is read instead and the label travels with
     * the value as data, which is why a Spanish account shows Spanish tiles rather than nothing.
     */
    overviewTiles: text("overview_tiles"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.linkedinAccountId, t.day] })]
);
