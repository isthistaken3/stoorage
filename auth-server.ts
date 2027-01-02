/**
 * Runs all sign-in work (/api/auth/*) in a Durable Object.
 *
 * Checking a password safely takes far more than the 10 ms of processing a free Worker gets
 * per request. Durable Objects are also free, and get 30 seconds. A single one handles
 * everything, which stays inside the free daily allowance even if it runs all day.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import type { createAuth, EmailType, Guard } from "./auth";

/** The parts of Cloudflare's D1 database interface that this project uses. */
export interface Database {
  prepare(query: string): Statement;
  batch<T = Record<string, unknown>>(statements: Statement[]): Promise<Result<T>[]>;
}
interface Statement {
  bind(...values: (string | number | null)[]): Statement;
  run(): Promise<Result<unknown>>;
  all<T>(): Promise<Result<T>>;
  first<T>(): Promise<T | null>;
}
interface Result<T> {
  success: boolean;
  results: T[];
  meta: { changes: number };
}

/** The part of Cloudflare's Email Sending that this project uses. It throws if the email isn't accepted. */
interface EmailSender {
  send(email: { to: string; from: { email: string; name: string }; subject: string; text: string }): Promise<{ messageId: string }>;
}

/** Everything except DB is optional. All but EMAIL are added as Secrets in the Cloudflare dashboard. */
export interface AuthEnv {
  DB: Database;
  /** Cloudflare Email Sending. It needs the Workers Paid plan and a domain, so it isn't connected yet. See email-setup.md. */
  EMAIL?: EmailSender;
  /** The sender address. Its domain must be set up in Cloudflare Email Sending. */
  EMAIL_FROM?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
}

export const isLocal = (url: URL): boolean => url.hostname === "localhost" || url.hostname === "127.0.0.1";

const isEmailReady = (env: AuthEnv): boolean => Boolean(env.EMAIL && env.EMAIL_FROM);

/** Which ways of signing in are set up. Passkeys always work, for accounts that have one. */
export const authMethods = (env: AuthEnv, url: URL) => ({
  email: isLocal(url) || isEmailReady(env),
  google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  microsoft: Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_EMAILS_PER_HOUR = 5; // For each email address, so nobody's inbox can be flooded.
const MAX_EMAILS_PER_DAY = 95; // Stays within the 3,000 a month that the Workers Paid plan includes.
const MAX_PASSWORDS = 10; // Wrong passwords for one account in 15 minutes, from any number of places.
/** Email requests all take at least this long, so their speed doesn't reveal who has an account. */
const EMAIL_REPLY_TIME = 1_200;

const codeEmail = (intro: string) => (code?: string) =>
  `${intro}\n\n${code}\n\nIt works once, for 10 minutes. If you didn't ask for it, ignore this email and don't share the code.\n`;

const EMAILS: Record<EmailType, { subject: string; text(code?: string): string }> = {
  "email-verification": { subject: "Your Kivero Storage code", text: codeEmail("Enter this code to confirm your email address:") },
  "forget-password": { subject: "Reset your Kivero Storage password", text: codeEmail("Enter this code to choose a new password:") },
  "existing-account": {
    subject: "You already have a Kivero Storage account",
    text: () => "Someone tried to create a Kivero Storage account with this email address, but it already has one.\n\n" +
      "If it was you, log in the way you did before, or choose \"Forgot your password?\". If it wasn't, you can ignore this email.\n",
  },
};

type EmailProblem = { status: number; message: string };

export class AuthServer extends DurableObject<AuthEnv> {
  private instances = new Map<string, ReturnType<typeof createAuth>>();
  /** Better Auth hides email failures, so each request keeps its own note of them. */
  private request = new AsyncLocalStorage<{ problem?: EmailProblem }>();

  constructor(ctx: any, env: AuthEnv) {
    super(ctx, env);
    // Every email sent in the last day, and recent requests and password attempts being counted.
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS codes_sent (email TEXT NOT NULL, sent_at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS attempts (key TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_attempts ON attempts (key, at)");
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const auth = await this.authFor(url);
    const { EMAIL_PATHS } = await import("./auth");
    const note: { problem?: EmailProblem } = {};
    const [response] = await Promise.all([
      this.request.run(note, () => auth.handler(request)),
      EMAIL_PATHS.some((path) => url.pathname === `/api/auth${path}`) &&
        new Promise((resolve) => setTimeout(resolve, EMAIL_REPLY_TIME)),
    ]);
    if (!note.problem) return response;
    const { status, message } = note.problem;
    return Response.json({ code: "EMAIL_NOT_SENT", message }, { status });
  }

  /** Who a session cookie belongs to. Called by the file API, for people whose account is active. */
  async whoIs(cookie: string, address: string): Promise<{ id: string; role: string } | null> {
    const auth = await this.authFor(new URL(address));
    const session = await auth.api.getSession({ headers: new Headers({ cookie }), query: { disableRefresh: true } });
    const user = session?.user as { id: string; role?: string; accountStatus?: string } | undefined;
    return user?.accountStatus === "active" ? { id: user.id, role: user.role ?? "user" } : null;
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
        sendEmail: (email, type, code) => this.sendEmail(email, type, code, isLocal(url)),
        guard: this.guard,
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

  /** Counts one attempt, and says whether it's within the limit. */
  private count(key: string, limit: number, period: number): boolean {
    const { sql } = (this.ctx as any).storage;
    const now = Date.now();
    sql.exec("DELETE FROM attempts WHERE at < ?", now - HOUR);
    const { n } = sql.exec("SELECT count(*) AS n FROM attempts WHERE key = ? AND at > ?", key, now - period).one();
    if (n >= limit) return false;
    sql.exec("INSERT INTO attempts (key, at) VALUES (?, ?)", key, now);
    return true;
  }

  private guard: Guard = {
    refuseEmail: (email) => {
      const { sql } = (this.ctx as any).storage;
      sql.exec("DELETE FROM codes_sent WHERE sent_at < ?", Date.now() - 24 * HOUR);
      if (sql.exec("SELECT count(*) AS n FROM codes_sent").one().n >= MAX_EMAILS_PER_DAY) {
        return { status: "SERVICE_UNAVAILABLE", message: "No more emails can be sent today. Please try again tomorrow." };
      }
      return this.count(`email:${email}`, MAX_EMAILS_PER_HOUR, HOUR) ? null
        : { status: "TOO_MANY_REQUESTS", message: "Too many requests for that email address. Please try again in an hour." };
    },
    allowPassword: (key) => this.count(`password:${key}`, MAX_PASSWORDS, 15 * MINUTE),
    passwordWorked: (key) => {
      (this.ctx as any).storage.sql.exec("DELETE FROM attempts WHERE key = ?", `password:${key}`);
    },
  };

  private async sendEmail(email: string, type: EmailType, code: string | undefined, local: boolean): Promise<void> {
    const fail = (status: number, message: string) => {
      const note = this.request.getStore();
      if (note) note.problem = { status, message };
    };

    (this.ctx as any).storage.sql.exec("INSERT INTO codes_sent (email, sent_at) VALUES (?, ?)", email, Date.now());

    if (!isEmailReady(this.env)) {
      // Only on your own computer, with "npx wrangler dev": show the code instead of emailing it.
      if (local) console.log(`[local] ${type} code for ${email}: ${code ?? "(no code)"}`);
      else fail(503, "Email isn't available right now.");
      return;
    }

    const { subject, text } = EMAILS[type];
    try {
      await this.env.EMAIL!.send({
        to: email,
        from: { email: this.env.EMAIL_FROM!, name: "Kivero Storage" },
        subject,
        text: text(code),
      });
    } catch (error) {
      console.error("Sending an email failed:", error);
      fail(503, "The email couldn't be sent. Please try again in a few minutes.");
    }
  }
}
