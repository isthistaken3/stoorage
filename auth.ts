/** Better Auth settings. Only loaded inside AuthServer (auth-server.ts), never for ordinary pages. */
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import type { AuthEnv } from "./auth-server";

export type CodeType = "email-verification" | "forget-password";

interface AuthOptions {
  env: AuthEnv;
  /** Address of the site being used, such as https://example.com. Cookies and passkeys belong to it. */
  origin: string;
  secret: string;
  emailEnabled: boolean;
  sendCode(email: string, code: string, type: CodeType): Promise<void>;
}

// Better Auth's names -> the column names in migrations/0002_create_accounts_and_storage.sql.
const TIMES = { createdAt: "created_at", updatedAt: "updated_at" };

export function createAuth({ env, origin, secret, emailEnabled, sendCode }: AuthOptions) {
  const { DB } = env;
  const provider = (clientId?: string, clientSecret?: string) =>
    clientId && clientSecret ? { clientId, clientSecret, prompt: "select_account" as const } : undefined;
  const google = provider(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  const microsoft = provider(env.MICROSOFT_CLIENT_ID, env.MICROSOFT_CLIENT_SECRET);

  return betterAuth({
    appName: "Stoorage",
    baseURL: origin,
    secret,
    database: DB as never,
    telemetry: { enabled: false },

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
      encryptOAuthTokens: true,
      // Never join accounts just because the email matches: people connect Google or Microsoft while signed in.
      accountLinking: { disableImplicitLinking: true },
    },
    verification: { modelName: "auth_verifications", fields: { expiresAt: "expires_at", ...TIMES } },

    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_rate_limits",
      fields: { lastRequest: "last_request" },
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
    },
    emailVerification: { sendOnSignUp: true, autoSignInAfterVerification: true },
    socialProviders: {
      ...(google && { google }),
      // "consumers" is personal Microsoft accounts only: a work account's email can be set to
      // anything by whoever runs that organization.
      ...(microsoft && { microsoft: { ...microsoft, tenantId: "consumers" } }),
    },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const email = typeof ctx.body?.email === "string" ? ctx.body.email.trim().toLowerCase() : "";

        if (ctx.path === "/sign-up/email") {
          if (typeof ctx.body?.name !== "string" || !ctx.body.name.trim() || ctx.body.name.length > 100) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_NAME", message: "Please enter a name under 100 characters." });
          }
          // Start over if an earlier sign-up with this email was never confirmed.
          await DB.prepare(
            `DELETE FROM users WHERE email = ? AND email_verified = 0 AND NOT EXISTS
               (SELECT 1 FROM auth_identities WHERE user_id = users.id AND provider_id <> 'credential')`,
          ).bind(email).run();
        }

        if (ctx.path === "/email-otp/send-verification-otp" && ctx.body?.type !== "email-verification") {
          throw new APIError("BAD_REQUEST", { message: "That kind of code isn't available." });
        }

        // A code proves who owns the inbox, not who chose the password. Without this check,
        // someone could sign up with another person's email and wait for them to confirm it.
        if (ctx.path === "/email-otp/verify-email") {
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
    },
    databaseHooks: {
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
      emailOTP({
        otpLength: 6,
        expiresIn: 600,
        allowedAttempts: 3,
        storeOTP: "hashed",
        disableSignUp: true,
        overrideDefaultEmailVerification: true,
        sendVerificationOTP: ({ email, otp, type }) => sendCode(email, otp, type as CodeType),
      }),
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Stoorage",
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
