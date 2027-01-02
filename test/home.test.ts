/** "/" for visitors, free accounts and subscribers: one address, and the server decides what it shows. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GB, setTime, start } from "./harness";

const PUBLIC = join(process.env.PROJECT!, "public");
const LANDING = readFileSync(join(PUBLIC, "index.html"), "utf8");
const IN_DASHBOARD = /class="container home"|nav-files|home\.css|Welcome back/;

function open(options: Parameters<typeof start>[0] = { roomy: true }) {
  const site = start(options);
  site.env.ASSETS.fetch = async (request: Request) => {
    const file = join(PUBLIC, new URL(request.url).pathname);
    if (!existsSync(file)) return new Response("", { status: 404 });
    if (request.headers.has("If-None-Match")) return new Response(null, { status: 304 });
    return new Response(readFileSync(file), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=0, must-revalidate", ETag: '"x"' } });
  };
  const whoIs = async (cookie: string) => site.one("SELECT id, role FROM users WHERE id = ?", cookie.split("=").at(-1)!) ?? null;
  site.env.AUTH.get = () => ({ whoIs });
  const visit = async (user: string | null, { path = "/", host = "http://localhost", headers = {} as Record<string, string> } = {}) => {
    const response: Response = await site.worker.fetch(new Request(host + path, {
      redirect: "manual", headers: { Accept: "text/html", ...(user && { Cookie: `better-auth.session_token=${user}` }), ...headers },
    }), site.env, site.ctx);
    return { status: response.status, headers: response.headers, html: await response.text() };
  };
  const use = (user: string, bytes: number) => site.sql.prepare("UPDATE storage_usage SET used_bytes = ? WHERE user_id = ?").run(bytes, user);
  return { ...site, visit, use };
}
const mainOf = (html: string) => html.match(/<main>[\s\S]*<\/main>/)![0];

test("visitors get index.html, byte for byte, and no browser keeps it", async () => {
  const { visit } = open();
  for (const user of [null, "nobody-with-this-session"]) {
    const { status, headers, html } = await visit(user);
    assert.equal(status, 200);
    assert.equal(html, LANDING);
    assert.equal(headers.get("Cache-Control"), "no-store");
    assert.doesNotMatch(html, IN_DASHBOARD);
  }
});

test("a free account sees its own plan and storage, and both My Files buttons", async () => {
  const { visit, addUser, use } = open();
  addUser("Sam");
  use("Sam", 500_000_000);
  const { status, headers, html } = await visit("Sam");
  assert.equal(status, 200);
  assert.equal(headers.get("Cache-Control"), "private, no-store");
  assert.equal(headers.get("ETag"), null);
  const main = mainOf(html);
  assert.match(main, /Welcome back, Sam!/);
  assert.match(main, /Free plan/);
  assert.match(main, /<strong>500 MB<\/strong> of 2 GB used/);
  assert.match(main, /value="25" data-level="low"/);
  assert.match(main, /1\.5 GB available/);
  assert.match(main, /from \$1\.00 a month for 50 GB, up to 1\.5 TB/);
  assert.match(main, /href="\/billing">Explore Plans/);
  assert.equal(html.match(/class="button button-primary[^"]*" href="\/files">My Files/g)?.length, 2);
  assert.equal(html.match(/button-primary/g)?.length, 2, "no other main buttons");
  // None of the public page is left, and donating is only in the footer.
  assert.doesNotMatch(html, /class="hero|class="jump"|donate-link|href="#/);
  assert.equal(html.match(/href="\/donate"/g)?.length, 1);
  assert.match(html, /<a href="\/donate">Support Kivero<\/a>/);
});

test("every page has the donate button, and so does everyone's home page", async () => {
  const button = /<a class="donate[^"]*" href="https:\/\/square\.link\/u\/zPZUVys8"/g;
  for (const name of readdirSync(PUBLIC).filter((name) => name.endsWith(".html"))) {
    assert.equal(readFileSync(join(PUBLIC, name), "utf8").match(button)?.length, 1, name);
  }
  const { visit, addUser, buy } = open();
  addUser("Sam"); addUser("Kim");
  await buy("Kim", 100);
  for (const user of [null, "Sam", "Kim"]) assert.equal((await visit(user)).html.match(button)?.length, 1, String(user));
});

test("a subscriber sees the subscription, and isn't sold one", async () => {
  const { visit, addUser, use, buy } = open();
  addUser("Kim");
  assert.equal((await buy("Kim", 100)).status, 200);
  use("Kim", 30 * GB);
  const main = mainOf((await visit("Kim")).html);
  assert.match(main, /100 GB plan/);
  assert.match(main, /<strong>30 GB<\/strong> of 100 GB used/);
  assert.match(main, /\$1\.57 a month/);
  assert.match(main, /<dd>Active<\/dd>/);
  assert.match(main, /href="\/billing">Manage subscription/);
  assert.match(main, /See larger sizes/);
  assert.doesNotMatch(main, /Explore Plans|Free plan|Need more room/);
});

test("the biggest size isn't offered anything bigger", async () => {
  const { visit, addUser, buy } = open();
  addUser("Max");
  await buy("Max", 1500);
  const main = mainOf((await visit("Max")).html);
  assert.match(main, /1\.5 TB plan/);
  assert.doesNotMatch(main, /larger|Explore/);
});

test("upgrading, canceling and running out each show at once", async () => {
  const { visit, addUser, buy, request, travel, check } = open();
  addUser("Ana");
  const see = async () => mainOf((await visit("Ana")).html);
  assert.match(await see(), /Free plan/);
  await buy("Ana", 50);
  assert.match(await see(), /50 GB plan/);
  setTime("2027-01-02T12:00:00Z");
  await buy("Ana", 200, { upgrade: true });
  assert.match(await see(), /200 GB plan/);
  await request("POST", "/api/billing/cancel", "Ana", {});
  let main = await see();
  assert.match(main, /200 GB plan[\s\S]*Canceled[\s\S]*You keep your paid storage through /);
  assert.doesNotMatch(main, /larger|Explore/);
  travel("2027-02-10T12:00:00Z");
  await check();
  main = await see();
  assert.match(main, /Free plan[\s\S]*Explore Plans/);
  setTime("2027-01-01T12:00:00Z");
});

test("a declined renewal, and a subscription that can't be verified, are still a subscriber's page", async () => {
  const { visit, addUser, buy, square, travel, check, limit } = open();
  addUser("Lee");
  await buy("Lee", 50);
  square.declines = true;
  travel("2027-02-01T12:00:00Z");
  await check();
  let main = mainOf((await visit("Lee")).html);
  assert.match(main, /Payment failed[\s\S]*You keep your paid storage through/);
  assert.doesNotMatch(main, /Explore Plans|larger/);

  const other = open();
  other.addUser("Joe");
  await other.buy("Joe", 50);
  other.square.mode = "down";
  setTime("2027-01-06T12:00:00Z"); // Square's answer is trusted for three days.
  const calls = other.square.calls.length;
  main = mainOf((await other.visit("Joe")).html);
  assert.equal(other.limit("Joe"), 2 * GB);
  assert.match(main, /50 GB plan[\s\S]*Waiting to check/);
  assert.match(main, /of 2 GB used/); // What uploads are really held to.
  assert.doesNotMatch(main, /Explore Plans/);
  assert.equal(other.square.calls.length, calls, "the home page never waits for Square");
  setTime("2027-01-01T12:00:00Z");
});

test("more is said as storage fills up, and it's never rounded into something untrue", async () => {
  const { visit, addUser, use } = open();
  addUser("Pat");
  for (const [bytes, level, text] of [[0, "low", "0 bytes"], [1_300_000_000, "moderate", "Need more room"], [1_800_000_000, "near", "getting close to your limit"], [2 * GB, "full", "Your storage is full"]] as const) {
    use("Pat", bytes);
    const main = mainOf((await visit("Pat")).html);
    assert.match(main, new RegExp(`data-level="${level}"`));
    assert.match(main, new RegExp(text));
    assert.match(main, /href="\/files">My Files/);
  }
});

test("it doesn't claim storage can be bought when it can't", async () => {
  const { visit, addUser } = open();
  addUser("Uma");
  const { html } = await visit("Uma", { host: "https://storage.kivero.workers.dev" }); // The public site, in test mode.
  assert.match(html, /Paid storage isn't open yet/);
  assert.doesNotMatch(html, /Get additional storage whenever/);
});

test("when storage can't be read, it says so and guesses nothing", async () => {
  const { visit, addUser, env } = open();
  addUser("Ida");
  env.DB = { prepare: () => { throw new Error("D1 is down"); }, batch: async () => { throw new Error("D1 is down"); } };
  const { status, html } = await visit("Ida");
  assert.equal(status, 200);
  const main = mainOf(html);
  assert.match(main, /couldn't be loaded/);
  assert.match(main, /href="\/files">My Files/);
  assert.doesNotMatch(main, /Free plan|Explore Plans|GB/);
});

test("when nobody can say who it is, it's the public page", async () => {
  const { visit, addUser, env } = open();
  addUser("Ida");
  env.AUTH.get = () => ({ whoIs: async () => { throw new Error("down"); } });
  assert.equal((await visit("Ida")).html, LANDING);
});

test("one person never gets another's page, and a cached public page isn't confirmed for someone logged in", async () => {
  const { visit, addUser, use } = open();
  addUser("Ana"); addUser("Bob");
  use("Ana", 111_000_000); use("Bob", 222_000_000);
  const [ana, bob] = await Promise.all([visit("Ana", { headers: { "If-None-Match": '"x"' } }), visit("Bob")]);
  assert.equal(ana.status, 200);
  assert.match(ana.html, /Ana[\s\S]*111 MB/);
  assert.doesNotMatch(ana.html, /Bob|222 MB/);
  assert.match(bob.html, /Bob[\s\S]*222 MB/);
  assert.equal((await visit(null)).html, LANDING);
});

test("names can't add anything to the page", async () => {
  const { visit, addUser, sql } = open();
  addUser("eve");
  sql.prepare("UPDATE users SET display_name = ? WHERE id = 'eve'").run("<img/src=x>$& Smith");
  const { html } = await visit("eve");
  assert.match(html, /Welcome back, &#60;img\/src=x&#62;\$&#38;!/);
  assert.doesNotMatch(html, /<img\/src=x>/);
});

test("there's one address and one file: no redirects from /, and no pages for each kind of visitor", async () => {
  const { visit, addUser } = open();
  addUser("Sam");
  for (const user of [null, "Sam"]) {
    assert.equal((await visit(user)).headers.get("Location"), null);
    for (const path of ["/home", "/index.html"]) {
      const { status, headers } = await visit(user, { path });
      assert.deepEqual([status, headers.get("Location")], [301, "http://localhost/"]);
    }
    for (const path of ["/free-user", "/paid-user", "/logged-out", "/dashboard"]) assert.equal((await visit(user, { path })).status, 404);
  }
  assert.deepEqual(readdirSync(PUBLIC).filter((name) => name.endsWith(".html")),
    ["account", "billing", "contact", "donate", "error", "files", "index", "interest", "privacy", "support"].map((name) => `${name}.html`));
});
