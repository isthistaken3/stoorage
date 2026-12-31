/** Stoorage Cloudflare Worker: clean URL routing, matching server.py. */
interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** Clean URL -> HTML file. */
const PAGES = new Map([
  ["/", "/index.html"],
  ["/home", "/index.html"],
  ["/support", "/support.html"],
  ["/donate", "/donate.html"],
]);

/** Old URL -> its new address. */
const REDIRECTS = new Map([
  ["/index.html", "/"],
  ["/support.html", "/support"],
  ["/donate.html", "/donate"],
]);

// These pages are now sections of the home page.
for (const section of ["features", "security", "pricing", "about"]) {
  REDIRECTS.set(`/${section}`, `/#${section}`);
  REDIRECTS.set(`/${section}.html`, `/#${section}`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.replace(/\/+$/, "") || "/";

    const redirect = REDIRECTS.get(route);
    if (redirect) {
      const target = new URL(redirect, url);
      target.search = url.search;
      return Response.redirect(target.href, 301);
    }

    const page = PAGES.get(route);
    if (page) {
      return env.ASSETS.fetch(new Request(new URL(page, url), request));
    }

    // Styles, scripts and fonts; anything unknown is a 404.
    return env.ASSETS.fetch(request);
  },
};
