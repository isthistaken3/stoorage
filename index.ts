/** Kivero Storage Cloudflare Worker: clean URL routing, matching server.py, sign-in, files and subscriptions. */
import { authMethods, isLocal, type AuthEnv } from "./auth-server";
import { handleBilling, isBillingRoute } from "./billing";
import { showHome } from "./home";
import { squareEnvironment } from "./square";
import { handleStorage, isStorageRoute, jobs, readBody, type StorageEnv } from "./storage";

export { AuthServer } from "./auth-server";
export { StorageJobs } from "./storage-jobs";

interface Env extends AuthEnv, Omit<StorageEnv, "AUTH"> {
  ASSETS: { fetch(request: Request): Promise<Response> };
  AUTH: {
    idFromName(name: string): object;
    get(id: object, options?: { locationHint?: string }): { fetch(request: Request): Promise<Response> } & ReturnType<StorageEnv["AUTH"]["get"]>;
  };
  INTEREST_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

/** Clean URL -> HTML file. "/" is handled by handleHome. */
const PAGES = new Map([
  ["/support", "/support.html"],
  ["/donate", "/donate.html"],
  ["/privacy", "/privacy.html"],
  ["/account", "/account.html"],
  ["/billing", "/billing.html"],
  ["/contact", "/contact.html"],
  ["/files", "/files.html"],
]);

// Each view of the file browser has its own address (see public/app/main.js, and server.py).
for (const view of ["home", "recent", "starred", "shared", "trash", "search", "settings", "feedback"]) {
  PAGES.set(`/files/${view}`, "/files.html");
}

/** Old URL -> its new address. */
const REDIRECTS = new Map([
  ["/home", "/"],
  ["/index.html", "/"],
  ["/support.html", "/support"],
  ["/donate.html", "/donate"],
  ["/privacy.html", "/privacy"],
  // The early-access list has closed, because anyone can create an account.
  ["/interest", "/account"],
  ["/interest.html", "/account"],
  ["/account.html", "/account"],
  ["/billing.html", "/billing"],
  ["/contact.html", "/contact"],
  ["/files.html", "/files"],
  ["/error.html", "/"],
]);

// These pages are now sections of the home page.
for (const section of ["features", "security", "pricing", "about"]) {
  REDIRECTS.set(`/${section}`, `/#${section}`);
  REDIRECTS.set(`/${section}.html`, `/#${section}`);
}

/** Accepted answers for each multiple-choice question. Keep in sync with interest.html. */
const CHOICES = {
  intended_use: ["personal_files", "photos_videos", "computer_backups", "work_projects", "something_else"],
  storage_needed: ["under_1_gb", "1_to_5_gb", "5_to_20_gb", "20_to_100_gb", "over_100_gb", "not_sure"],
  current_provider: ["google_drive", "onedrive", "dropbox", "icloud", "backblaze", "another_service", "none"],
  wants_to_test: ["yes", "maybe", "no"],
};

const MAX_BODY_LENGTH = 8_000;
const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

// No CORS headers on purpose: only pages on this site can use the endpoint from a browser.
const reply = (status: number, body: object, headers: Record<string, string> = {}): Response =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });

const fail = (status: number, message: string, extra: object = {}, headers?: Record<string, string>): Response =>
  reply(status, { ok: false, message, ...extra }, headers);

/** Checks and cleans a submission. `errors` maps each bad field to a message for the visitor. */
function validateInterest(input: Record<string, unknown>) {
  const errors: Record<string, string> = {};
  const text = (field: string): string => {
    const value = input[field];
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value.trim();
    errors[field] = "Please check this answer.";
    return "";
  };
  const choice = (field: keyof typeof CHOICES, required?: string): string | null => {
    const value = text(field);
    if (CHOICES[field].includes(value)) return value;
    if (value) errors[field] = "Please choose one of the listed options.";
    else if (required) errors[field] ??= required;
    return null;
  };

  const name = text("name").replace(/[\u0000-\u001f\u007f]+/g, " ");
  if (!name) errors.name ??= "Please enter your name.";
  else if (name.length > 100) errors.name = "Please keep your name under 100 characters.";

  const email = text("email").toLowerCase();
  if (!email) errors.email ??= "Please enter your email address.";
  else if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    errors.email = "Please enter a valid email address, like name@example.com.";
  }

  const motivation = text("motivation").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (motivation.length > 500) errors.motivation = "Please keep this under 500 characters.";

  const values = [
    name,
    email,
    choice("intended_use", "Please choose what you'd mainly use Kivero Storage for."),
    choice("storage_needed", "Please choose roughly how much storage you'd need."),
    choice("current_provider"),
    motivation || null,
    choice("wants_to_test") ?? "not_answered",
  ];
  return { errors, values };
}

/** POST /api/interest: saves one early-access sign-up. There is deliberately no way to read them back. */
async function submitInterest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return fail(405, "This address only accepts early-access form submissions.", {}, { Allow: "POST" });
  }
  // Browsers won't send JSON from another site without CORS permission, which is never given.
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(415, "Please use the form on the early access page.");
  }

  const tooLarge = () => fail(413, "That submission is too long. Please shorten your answers.");
  let input: unknown;
  try {
    const body = await readBody(request, MAX_BODY_LENGTH);
    if (!body) return tooLarge();
    input = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // Handled below, along with JSON that isn't an object.
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail(400, "That submission couldn't be read. Please reload the page and try again.");
  }

  const submission = input as Record<string, unknown>;
  // Hidden field that people never see. This says so rather than faking a success, in case
  // a browser extension filled it in for a real person.
  if (submission.website) {
    return fail(400, "That submission looked automated, so it wasn't saved. Please reload the page and try again.");
  }

  const { errors, values } = validateInterest(submission);
  if (Object.keys(errors).length) {
    return fail(422, "Please check the highlighted answers.", { errors });
  }

  try {
    // The IP address is only a short-lived counter key; it is never saved.
    const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await env.INTEREST_LIMITER.limit({ key })).success) {
      return fail(429, "Too many attempts. Please wait a minute and try again.", {}, { "Retry-After": "60" });
    }

    const result = await env.DB.prepare(
      `INSERT INTO interest
         (name, email, intended_use, storage_needed, current_provider, motivation, wants_to_test)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (email) DO NOTHING`,
    ).bind(...values).run();

    if (!result.success) throw new Error("D1 did not confirm the insert");
    if (result.meta.changes === 0) {
      return fail(409, "That email address is already on the list, so there's no need to sign up again. Your earlier answers haven't changed.", { code: "already_registered" });
    }
    return reply(201, { ok: true });
  } catch (error) {
    console.error("Saving an early-access sign-up failed:", error);
    return fail(500, "Something went wrong and your answers weren't saved. Please try again in a few minutes.");
  }
}

const hasSessionCookie = (request: Request): boolean => Boolean(request.headers.get("Cookie")?.includes("better-auth.session_token="));

/**
 * "/": the page in index.html for visitors, and their own page for people who are logged in (home.ts), always at the
 * same address. Neither is kept by the browser, or the Back button could show the wrong one after logging in or out.
 */
async function handleHome(request: Request, env: Env, url: URL): Promise<Response> {
  if (hasSessionCookie(request) && (request.method === "GET" || request.method === "HEAD")) {
    // Asked for without the browser's own headers, which could make the answer an empty "not modified".
    const readPage = async () => (await env.ASSETS.fetch(new Request(new URL("/index.html", url)))).text();
    const home = await showHome(request, env, url, readPage).catch((error) => {
      console.error("Showing someone's home page failed:", error);
      return null;
    });
    if (home) return home;
  }
  const page = await env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
  const response = new Response(page.body, page);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** /api/auth/*: sign-in requests, all handled by AuthServer. */
async function handleAuth(request: Request, env: Env): Promise<Response> {
  // Every page asks who is logged in. Without a session cookie the answer is nobody, so AuthServer isn't woken up.
  const asksWho = request.method === "GET" && new URL(request.url).pathname === "/api/auth/get-session";
  if (asksWho && !hasSessionCookie(request)) {
    return Response.json(null, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    if (request.body) {
      const body = await readBody(request, 64_000);
      if (!body) return fail(413, "That request is too long.");
      request = new Request(request, { body });
    }
    // "enam" (eastern North America) is where the D1 database is.
    const server = env.AUTH.get(env.AUTH.idFromName("auth"), { locationHint: "enam" });
    const result = await server.fetch(request);
    const response = new Response(result.body, result);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  } catch (error) {
    console.error("Sign-in request failed:", error);
    return fail(503, "Logging in isn't available right now. Please try again in a few minutes.");
  }
}

/**
 * Rules for browsers. Even if someone found a way to put a script on a page, it couldn't load code
 * from elsewhere, run inline code, or send anything to other servers.
 */
const PAGE_POLICY = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: https://*.googleusercontent.com",
  "connect-src 'self' https://*.backblazeb2.com", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

/**
 * The page with the card form also needs Square, whose code adds its own styles and sends the card number
 * straight to Square. No other page allows it. The list is from Square's Web Payments SDK documentation.
 */
function billingPolicy(env: Env): string {
  const sandbox = squareEnvironment(env) === "sandbox";
  const sdk = `https://${sandbox ? "sandbox." : ""}web.squarecdn.com`;
  const pay = `https://pci-connect.${sandbox ? "squareupsandbox" : "squareup"}.com`;
  return [
    "default-src 'self'", `script-src 'self' ${sdk}`, `style-src 'self' 'unsafe-inline' ${sdk}`, `img-src 'self' data: ${sdk}`,
    `connect-src 'self' ${sdk} ${pay} https://o160250.ingest.sentry.io`, `frame-src ${sdk}`,
    "font-src 'self' https://square-fonts-production-f.squarecdn.com https://cash-f.squarecdn.com https://d1g145x70srn7h.cloudfront.net",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join("; ");
}

/** Adds the headers that every reply should have. Ones that are already set stay as they are. */
function protect(response: Response, url: URL, env: Env): Response {
  const copy = new Response(response.body, response);
  const set = (name: string, value: string) => { if (!copy.headers.has(name)) copy.headers.set(name, value); };
  set("X-Content-Type-Options", "nosniff");
  set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (url.protocol === "https:") set("Strict-Transport-Security", "max-age=31536000");
  if (copy.headers.get("Content-Type")?.startsWith("text/html")) {
    set("Content-Security-Policy", url.pathname.replace(/\/+$/, "") === "/billing" ? billingPolicy(env) : PAGE_POLICY);
    set("X-Frame-Options", "DENY");
  }
  return copy;
}

/** Turns an error into a page with a way to get in touch, when it would otherwise fill someone's whole tab. */
async function withErrorPage(response: Response, request: Request, env: Env): Promise<Response> {
  const forPerson = request.method === "GET" && request.headers.get("Sec-Fetch-Dest") !== "iframe" && request.headers.get("Accept")?.includes("text/html");
  const { status } = response;
  if (status < 400 || !forPerson) return response;
  const page = await env.ASSETS.fetch(new Request(new URL("/error.html", request.url)));
  if (!page.ok) return response;
  const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
  const isApi = new URL(request.url).pathname.startsWith("/api/");
  if (status === 404 && !isApi) return new Response(page.body, { status, headers }); // What error.html says already.

  const problem: { message?: string; code?: string } = await (response.json() as Promise<any>).catch(() => ({})) ?? {};
  const title = status === 401 ? "Log in to continue" : status === 404 ? "Not found" : "Something went wrong";
  const text = problem.message || "This page couldn't be shown. Please try again in a few minutes.";
  const set = (content: string) => ({ element: (element: any) => { element.setInnerContent(content); } }); // Escapes it.
  return new (globalThis as any).HTMLRewriter()
    .on("title", set(`${title} | Kivero Storage`)).on("#error-status", set(String(status)))
    .on("#error-title", set(title)).on("#error-text", set(text))
    .on("#error-contact", { element(link: any) {
      link.setAttribute("data-message", text);
      link.setAttribute("data-status", String(status));
      if (problem.code) link.setAttribute("data-code", problem.code);
      // Finds this request in Cloudflare's logs.
      const ray = request.headers.get("CF-Ray");
      if (ray) link.setAttribute("data-reference", ray);
    } })
    .transform(new Response(page.body, { status, headers }));
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const url = new URL(request.url);
    const response = await respond(request, env, ctx).catch((error) => {
      console.error(`${request.method} ${url.pathname} failed:`, error);
      return fail(500, "Something went wrong. Please try again in a few minutes.", { code: "failed" });
    });
    return protect(await withErrorPage(response, request, env).catch(() => new Response(
      "Something went wrong. Please try again in a few minutes, or write to director.camera.d@gmail.com.", { status: 500 })), url, env);
  },

  /** The background work normally wakes itself. This makes sure it does, so checks with Square can't silently stop. */
  async scheduled(_event: unknown, env: Env, ctx: Context): Promise<void> {
    ctx.waitUntil(jobs(env as unknown as StorageEnv).wake());
  },
};

type Context = { waitUntil(promise: Promise<unknown>): void };

async function respond(request: Request, env: Env, ctx: Context): Promise<Response> {
  const url = new URL(request.url);
  const route = url.pathname.replace(/\/+$/, "") || "/";

  // Nothing travels unencrypted. Every page shows who is logged in, so this isn't only for private ones.
  if (url.protocol === "http:" && !isLocal(url)) {
    url.protocol = "https:";
    return Response.redirect(url.href, 308);
  }
  if (route === "/api/interest") return submitInterest(request, env);
  if (url.pathname.startsWith("/api/auth/")) return handleAuth(request, env);
  if (isBillingRoute(url.pathname)) return handleBilling(request, env, ctx, url);
  if (isStorageRoute(url.pathname)) return handleStorage(request, env, ctx, url);
  if (route === "/api/auth-methods") return reply(200, authMethods(env, url));

  const redirect = REDIRECTS.get(route);
  if (redirect) {
    const target = new URL(redirect, url);
    target.search = url.search;
    return Response.redirect(target.href, 301);
  }

  if (route === "/") return handleHome(request, env, url);
  const page = PAGES.get(route);
  if (page) return env.ASSETS.fetch(new Request(new URL(page, url), request));

  // Styles, scripts and fonts; anything unknown is a 404.
  return env.ASSETS.fetch(request);
}
