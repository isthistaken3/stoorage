/**
 * Runs all sign-in work (/api/auth/*) in a Durable Object.
 *
 * Checking a password safely takes far more than the 10 ms of processing a free Worker gets
 * per request. Durable Objects are also free, and get 30 seconds. A single one handles
 * everything, which stays inside the free daily allowance even if it runs all day.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import type { CodeType, createAuth } from "./auth";

/** Everything except DB is optional, and is added as a Secret in the Cloudflare dashboard. */
export interface AuthEnv {
  DB: {
    prepare(query: string): {
      bind(...values: (string | null)[]): {
        run(): Promise<{ success: boolean; meta: { changes: number } }>;
        first<T>(): Promise<T | null>;
      };
    };
  };
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
}

export const isLocal = (url: URL): boolean => url.hostname === "localhost" || url.hostname === "127.0.0.1";

/** Which ways of signing in are set up. Passkeys always work, for accounts that have one. */
export const authMethods = (env: AuthEnv, url: URL) => ({
  email: isLocal(url) || Boolean(env.BREVO_API_KEY && env.EMAIL_FROM),
  google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  microsoft: Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
});

const HOUR = 3_600_000;
const MAX_CODES_PER_HOUR = 5; // For each email address, so nobody's inbox can be flooded.
const MAX_CODES_PER_DAY = 280; // Brevo's free plan stops at 300.

const EMAILS: Record<CodeType, { subject: string; intro: string }> = {
  "email-verification": { subject: "Your Stoorage code", intro: "Enter this code to confirm your email address:" },
  "forget-password": { subject: "Reset your Stoorage password", intro: "Enter this code to choose a new password:" },
};

type EmailProblem = { status: number; message: string };

export class AuthServer extends DurableObject<AuthEnv> {
  private instances = new Map<string, ReturnType<typeof createAuth>>();
  /** Better Auth hides email failures, so each request keeps its own note of them. */
  private request = new AsyncLocalStorage<{ problem?: EmailProblem }>();

  constructor(ctx: any, env: AuthEnv) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS codes_sent (email TEXT NOT NULL, sent_at INTEGER NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    const auth = await this.authFor(new URL(request.url));
    const note: { problem?: EmailProblem } = {};
    const response = await this.request.run(note, () => auth.handler(request));
    if (!note.problem) return response;
    const { status, message } = note.problem;
    return Response.json({ code: "EMAIL_NOT_SENT", message }, { status });
  }

  private async authFor(url: URL) {
    let auth = this.instances.get(url.origin);
    if (!auth) {
      // Loaded here so that ordinary pages never wait for the sign-in code to start.
      const { createAuth } = await import("./auth");
      auth = createAuth({
        env: this.env,
        origin: url.origin,
        secret: this.secret(),
        emailEnabled: authMethods(this.env, url).email,
        sendCode: (email, code, type) => this.sendCode(email, code, type, isLocal(url)),
      });
      this.instances.set(url.origin, auth);
    }
    return auth;
  }

  /** Signs cookies. Made once and kept in this object's private storage, apart from the user database. */
  private secret(): string {
    const { kv } = (this.ctx as any).storage;
    let secret = kv.get("auth-secret") as string | undefined;
    if (!secret) {
      secret = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      kv.put("auth-secret", secret);
    }
    return secret;
  }

  private async sendCode(email: string, code: string, type: CodeType, local: boolean): Promise<void> {
    const fail = (status: number, message: string) => {
      const note = this.request.getStore();
      if (note) note.problem = { status, message };
    };

    const { sql } = (this.ctx as any).storage;
    const now = Date.now();
    sql.exec("DELETE FROM codes_sent WHERE sent_at < ?", now - 24 * HOUR);
    const sent = sql.exec(
      "SELECT count(*) AS today, count(CASE WHEN email = ? AND sent_at > ? THEN 1 END) AS recent FROM codes_sent",
      email, now - HOUR,
    ).one();
    if (sent.recent >= MAX_CODES_PER_HOUR) return fail(429, "Too many codes were sent to that address. Please try again in an hour.");
    if (sent.today >= MAX_CODES_PER_DAY) return fail(503, "We've sent all the emails we can today. Please try again tomorrow.");
    sql.exec("INSERT INTO codes_sent (email, sent_at) VALUES (?, ?)", email, now);

    if (!this.env.BREVO_API_KEY || !this.env.EMAIL_FROM) {
      // Only on your own computer, with "npx wrangler dev": show the code instead of emailing it.
      if (local) console.log(`[local] ${type} code for ${email}: ${code}`);
      else fail(503, "Email isn't set up yet.");
      return;
    }

    const { subject, intro } = EMAILS[type];
    try {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": this.env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { name: "Stoorage", email: this.env.EMAIL_FROM },
          to: [{ email }],
          subject,
          textContent: `${intro}\n\n${code}\n\nIt works for 10 minutes. If you didn't ask for it, ignore this email and don't share the code.\n`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Brevo replied ${response.status}: ${(await response.text()).slice(0, 300)}`);
    } catch (error) {
      console.error("Sending a code failed:", error);
      fail(503, "We couldn't send the email. Please try again in a few minutes.");
    }
  }
}
