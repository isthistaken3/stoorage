/** Better Auth settings. Only loaded inside AuthServer (auth-server.ts), never for ordinary pages. */
import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { verifyProviderIdToken } from "better-auth/oauth2";
import { emailOTP } from "better-auth/plugins";
import type { AuthEnv } from "./auth-server";

export type EmailType = "email-verification" | "forget-password" | "existing-account";

/** Limits that hold no matter how many IP addresses an attacker uses. Kept by AuthServer. */
export interface Guard {
  /** Counts a request that may send an email. Returns why it's refused, or null if it's fine. */
  refuseEmail(email: string): { status: "TOO_MANY_REQUESTS" | "SERVICE_UNAVAILABLE"; message: string } | null;
  /** Counts a password attempt. False means there have been too many. */
  allowPassword(key: string): boolean;
  passwordWorked(key: string): void;
}

/** Requests that may send an email. Their replies must not reveal whether an account exists. */
export const EMAIL_PATHS = ["/sign-up/email", "/email-otp/send-verification-otp", "/email-otp/request-password-reset"];

interface AuthOptions {
  env: AuthEnv;
  /** Address of the site being used, such as https://example.com. Cookies and passkeys belong to it. */
  origin: string;
  secret: string;
  emailEnabled: boolean;
  sendEmail(email: string, type: EmailType, code?: string): Promise<void>;
  guard: Guard;
}

// Better Auth's names -> the column names in migrations/0002_create_accounts_and_storage.sql.
const DAY = 86_400_000;
const TIMES = { createdAt: "created_at", updatedAt: "updated_at" };

const NO_TOKENS = {
  accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null,
};

/**
 * Deletes a sign-up that was never confirmed, so that it can't block the email's real owner.
 * Accounts that are confirmed, that use Google or Microsoft, or that anyone has ever signed in to are never touched.
 */
const discardUnconfirmedSignUp = (DB: AuthEnv["DB"], email: string) =>
  DB.prepare(
    `DELETE FROM users WHERE email = ? AND email_verified = 0 AND last_login_at IS NULL AND NOT EXISTS
       (SELECT 1 FROM auth_identities WHERE user_id = users.id AND provider_id <> 'credential')`,
  ).bind(email).run();

/**
 * Makes Google and Microsoft sign-in check everything OpenID Connect allows for. Better Auth already
 * checks the state and PKCE; this adds a one-time nonce, and verifies the signature, issuer, audience
 * and expiry of the identity token that comes back.
 */
const strictProviders = (DB: AuthEnv["DB"]): BetterAuthPlugin => ({
  id: "strict-providers",
  init: (ctx) => ({
    context: {
      socialProviders: ctx.socialProviders.map((provider) => ({
        ...provider,
        requiresIdTokenNonce: true,
        async createAuthorizationURL(data: Parameters<typeof provider.createAuthorizationURL>[0]) {
          const url = new URL(await provider.createAuthorizationURL(data));
          url.searchParams.set("nonce", data.idTokenNonce!);
          return url;
        },
        async getUserInfo(token: Parameters<typeof provider.getUserInfo>[0]) {
          const { idToken, expectedIdTokenNonce } = token;
          if (!idToken || !expectedIdTokenNonce) return null;
          if (!(await verifyProviderIdToken(provider, idToken, expectedIdTokenNonce))) return null;

          const info = await provider.getUserInfo(token);
          if (!info?.user.email) return info;
          const email = info.user.email.toLowerCase();
          if (info.user.emailVerified === true || provider.id === "microsoft") await discardUnconfirmedSignUp(DB, email);
          return { ...info, user: { ...info.user, name: info.user.name || email.split("@")[0] } };
        },
      })),
    },
  }),
});

export function createAuth({ env, origin, secret, emailEnabled, sendEmail, guard }: AuthOptions) {
  const { DB } = env;
  const provider = (clientId?: string, clientSecret?: string) =>
    clientId && clientSecret ? { clientId, clientSecret, prompt: "select_account" as const } : undefined;
  const google = provider(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  const microsoft = provider(env.MICROSOFT_CLIENT_ID, env.MICROSOFT_CLIENT_SECRET);

  return betterAuth({
    appName: "Kivero Storage",
    baseURL: origin,
    secret,
    database: DB as never,
    telemetry: { enabled: false },
    // Only names and messages. The details can include things people sent, which don't belong in logs.
    logger: {
      level: "warn",
      log: (level, message, ...details) => console[level === "error" ? "error" : "warn"](
        `Sign-in: ${message}`, ...details.filter((item) => item instanceof Error).map((item) => `${item.name}: ${item.message}`)),
    },

    user: {
      modelName: "users",
      fields: { name: "display_name", emailVerified: "email_verified", image: "profile_image_url", ...TIMES },
      // `input: false` means visitors can never set these themselves.
      additionalFields: {
        role: { type: "string", fieldName: "role", input: false, required: false },
        accountStatus: { type: "string", fieldName: "account_status", input: false, required: false },
        subscriptionStatus: { type: "string", fieldName: "subscription_status", input: false, required: false },
        storageLimitBytes: { type: "number", bigint: true, fieldName: "storage_limit_bytes", input: false, required: false },
        lastLoginAt: { type: "date", fieldName: "last_login_at", input: false, required: false },
      },
      // Google must have confirmed the email before it can start a new account. Microsoft never says
      // whether it has, so those accounts are saved with email_verified = 0 and rely on Microsoft's
      // permanent ID. Nothing may treat an unconfirmed email as proof of who someone is.
      validateUserInfo: ({ user, source }) =>
        source.action === "create-user" && source.oauth?.providerId === "google" && !user.emailVerified
          ? { error: "email_not_verified" }
          : undefined,
    },
    session: {
      modelName: "sessions",
      fields: { userId: "user_id", expiresAt: "expires_at", ipAddress: "ip_address", userAgent: "user_agent", ...TIMES },
    },
    account: {
      modelName: "auth_identities",
      fields: {
        userId: "user_id", providerId: "provider_id", accountId: "provider_account_id", password: "password_hash",
        accessToken: "access_token", refreshToken: "refresh_token", idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at", refreshTokenExpiresAt: "refresh_token_expires_at", ...TIMES,
      },
      // Never join accounts just because the email matches: people connect Google or Microsoft while
      // signed in. That proves they own both, so the two emails may differ or be unconfirmed.
      accountLinking: { disableImplicitLinking: true, allowDifferentEmails: true, trustedProviders: ["microsoft"] },
    },
    // Where a failed Google or Microsoft sign-in ends up; account.js explains the ?error= it adds.
    onAPIError: { errorURL: `${origin}/account` },
    verification: { modelName: "auth_verifications", fields: { expiresAt: "expires_at", ...TIMES } },

    rateLimit: {
      enabled: true,
      // One AuthServer handles everything, so its memory is enough. Keeping these in D1 would let
      // strangers use up its free daily writes, which would stop sign-in and uploads for everyone.
      storage: "memory",
    },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    // Not used by the site yet, so not offered.
    disabledPaths: ["/sign-in/email-otp", "/forget-password/email-otp", "/email-otp/check-verification-otp", "/update-user"],

    emailAndPassword: {
      enabled: emailEnabled,
      requireEmailVerification: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      // The page says the same thing either way; only the inbox's owner learns there's an account.
      onExistingUserSignUp: ({ user }) => sendEmail(user.email, "existing-account"),
    },
    // Email sign-ups always get a code. Setting sendOnSignUp would also email new Microsoft users.
    emailVerification: { autoSignInAfterVerification: true },
    socialProviders: {
      ...(google && { google }),
      // "consumers" is personal Microsoft accounts only: a work account's email can be set to
      // anything by whoever runs that organization. The scopes are the minimum for signing in.
      ...(microsoft && {
        microsoft: {
          ...microsoft,
          tenantId: "consumers",
          disableDefaultScope: true,
          scope: ["openid", "profile", "email"],
          disableProfilePhoto: true,
        },
      }),
    },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const email = typeof ctx.body?.email === "string" ? ctx.body.email.trim().toLowerCase() : "";

        if (ctx.path === "/sign-up/email") {
          if (typeof ctx.body?.name !== "string" || !ctx.body.name.trim() || ctx.body.name.length > 100) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_NAME", message: "Please enter a name under 100 characters." });
          }
        }

        // Checked before looking anyone up, so unknown and existing addresses get the same answer.
        if (EMAIL_PATHS.includes(ctx.path)) {
          const refusal = guard.refuseEmail(email);
          if (refusal) throw new APIError(refusal.status, { code: "EMAIL_NOT_SENT", message: refusal.message });
        }
        if (ctx.path === "/sign-up/email") await discardUnconfirmedSignUp(DB, email);

        const passwordKey = ctx.path === "/sign-in/email" ? email
          : ctx.path === "/change-password" ? (await getSessionFromCtx(ctx))?.user.id : undefined;
        if (passwordKey && !guard.allowPassword(passwordKey)) {
          throw new APIError("TOO_MANY_REQUESTS", {
            code: "TOO_MANY_PASSWORDS",
            message: "Too many wrong passwords. Please wait 15 minutes, or sign in another way.",
          });
        }

        // A stolen session mustn't be enough to add another way in, or remove one. Better Auth already
        // asks for a recent sign-in when adding a passkey or disconnecting an account.
        if (ctx.path === "/link-social" || ctx.path === "/passkey/delete-passkey") {
          const session = (await getSessionFromCtx(ctx))?.session;
          if (session && Date.now() - new Date(session.createdAt).getTime() > DAY) {
            throw new APIError("FORBIDDEN", { code: "SESSION_NOT_FRESH", message: "Please sign out and in again before doing that." });
          }
        }

        // The site always uses the redirect flow, which has the state and nonce checks.
        if ((ctx.path === "/sign-in/social" || ctx.path === "/link-social") && ctx.body?.idToken) {
          throw new APIError("BAD_REQUEST", { message: "That way of signing in isn't available." });
        }

        if (ctx.path === "/email-otp/send-verification-otp" && ctx.body?.type !== "email-verification") {
          throw new APIError("BAD_REQUEST", { message: "That kind of code isn't available." });
        }

        // An unconfirmed email might belong to someone else, so it can't be used to get into an
        // account. The reply is the same either way, so it doesn't reveal who has an account.
        if (ctx.path === "/email-otp/request-password-reset") {
          const user = await DB.prepare("SELECT email_verified AS verified FROM users WHERE email = ?")
            .bind(email).first<{ verified: number }>();
          if (user?.verified !== 1) return ctx.json({ success: true });
        }

        // A code proves who owns the inbox, not who chose the password. Without this check,
        // someone could sign up with another person's email and wait for them to confirm it.
        // Someone already signed in (with Microsoft) is only confirming their own email, so skips it.
        if (ctx.path === "/email-otp/verify-email" && (await getSessionFromCtx(ctx))?.user.email !== email) {
          const row = await DB.prepare(
            `SELECT i.password_hash AS hash FROM users u
               JOIN auth_identities i ON i.user_id = u.id AND i.provider_id = 'credential'
             WHERE u.email = ? AND u.email_verified = 0`,
          ).bind(email).first<{ hash: string }>();
          const password = ctx.body?.password;
          const matches = row && typeof password === "string" && password.length <= 128 &&
            (await ctx.context.password.verify({ hash: row.hash, password }));
          if (!matches) {
            throw new APIError("UNAUTHORIZED", { code: "SIGN_UP_MISMATCH", message: "Those details don't match a sign-up." });
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const { returned } = ctx.context;
        // Better Auth's own reply has different details when the account already exists.
        if (ctx.path === "/sign-up/email" && !isAPIError(returned)) return ctx.json({ success: true });

        if (ctx.path !== "/sign-in/email" && ctx.path !== "/change-password") return;
        // Only a right password clears the count. Other errors must not, or they could be used to reset it.
        if (isAPIError(returned) && returned.body?.code !== "EMAIL_NOT_VERIFIED") return;
        const key = ctx.path === "/sign-in/email" ? String(ctx.body?.email).trim().toLowerCase()
          : (ctx.context.newSession ?? ctx.context.session)?.user.id;
        if (key) guard.passwordWorked(key);
      }),
    },
    databaseHooks: {
      // Google and Microsoft are only used to sign in, so their access tokens are never kept.
      account: {
        create: { before: async (account) => ({ data: { ...account, ...NO_TOKENS } }) },
        update: { before: async (account) => ({ data: { ...account, ...NO_TOKENS } }) },
      },
      session: {
        create: {
          before: async (session) => {
            const user = await DB.prepare("SELECT account_status AS status FROM users WHERE id = ?")
              .bind(session.userId).first<{ status: string }>();
            if (user?.status !== "active") return false;
          },
          after: async (session) => {
            await DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?")
              .bind(new Date().toISOString(), session.userId).run();
          },
        },
      },
    },

    plugins: [
      strictProviders(DB),
      emailOTP({
        otpLength: 8,
        expiresIn: 600,
        allowedAttempts: 3,
        storeOTP: "hashed",
        disableSignUp: true,
        overrideDefaultEmailVerification: true,
        sendVerificationOTP: ({ email, otp, type }) => sendEmail(email, type as EmailType, otp),
      }),
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Kivero Storage",
        origin,
        schema: {
          passkey: {
            modelName: "passkeys",
            fields: {
              userId: "user_id", publicKey: "public_key", credentialID: "credential_id",
              deviceType: "device_type", backedUp: "backed_up", createdAt: "created_at",
            },
          },
        },
      }),
    ],
  });
}
