/* The pages of the file browser, and everything around the file lists. */
import { $, api, askName, attempt, button, el, formatBytes, formatDate, formatExact, icon, iconButton, openMenu, plural, toast, whenSignedOut } from "./core.js";
import { getLayout, leaveItems, openPlace, reloadItems, setLayout, setUpItems, shortList, showItems } from "./items.js";
import { listenForFiles, setUpUploads, showUnfinished } from "./uploads.js";

const box = $("view");
/** For contactLink, which is in contact.js. */
const problemOf = ({ message, code, status, detail }) => ({ message, code, status, detail });
let user = null;
let usage = null;
let page = ""; // The page on screen, such as "home".
let turn = 0; // Goes up with each page change, so that slow replies for an old page are dropped.

// ---------------------------------------------------------------- Storage

const remaining = () => Math.max(0, usage.limit - usage.used - usage.reserved);
// Never shows more room than there is.
const roundDown = (bytes) => (bytes >= 1e9 ? Math.floor(bytes / 1e7) * 1e7 : bytes);
const meter = (large) => {
  const share = usage.limit ? Math.min(100, (usage.used / usage.limit) * 100) : 100;
  const bar = el("span", { role: "img", ariaLabel: `${Math.round(share)}% of your storage used` });
  bar.style.width = `${usage.used ? Math.max(share, 1) : 0}%`;
  if (share >= 90) bar.dataset.tone = "warn";
  return el("span", { className: large ? "meter is-large" : "meter" }, bar);
};

const showUsage = () => {
  $("side-space").replaceChildren(meter(false), el("span", { textContent: `${formatBytes(usage.used)} of ${formatBytes(usage.limit)} used` }));
  $("side-space").hidden = false;
  $("service-full").hidden = !(usage.configured && usage.serviceFull);
  $("not-ready").hidden = usage.configured && !usage.checking;
  $("not-ready-text").textContent = usage.configured
    ? "Storage is checking how much space is left. Uploads will work in a minute."
    : "Uploads and downloads are temporarily unavailable. Everything else still works.";
  // The banner above already says when all of Storage is full.
  const notices = usage.notices.filter((notice) => notice.type !== "storage_full")
    .map((notice) => el("p", {}, el("strong", { textContent: notice.title }), notice.body ? ` ${notice.body}` : ""));
  const read = iconButton("Mark as read", "close");
  read.addEventListener("click", () => attempt(async () => { await api("POST", "notifications/read", {}); await refreshUsage(); }));
  $("notices").replaceChildren(...(notices.length ? [el("div", { className: "banner" }, icon("info"), el("div", {}, ...notices), read)] : []));
  for (const place of document.querySelectorAll("[data-storage]")) place.replaceChildren(...storageFacts());
};

const storageFacts = () => [
  el("div", { className: "storage-numbers" }, ...[["Used", usage.used], ["Available", remaining()], ["Total", usage.limit]].map(([label, bytes]) =>
    el("div", { title: plural(bytes, "byte") }, el("span", { textContent: label }), el("strong", { textContent: formatBytes(label === "Available" ? roundDown(bytes) : bytes) })))),
  meter(true),
  el("p", { className: "small", textContent: [usage.reserved ? `${formatBytes(usage.reserved)} is set aside for uploads in progress.` : "",
    remaining() === 0 && usage.limit ? "Your storage is full. Delete files forever from the recycle bin to make room." : "The recycle bin and older versions count too."].filter(Boolean).join(" ") }),
];

const refreshUsage = async () => { usage = await api("GET", "storage"); showUsage(); };

let usageTimer = 0;
/** Files are deleted in the background, so the numbers are read a few seconds later. */
const refreshUsageSoon = (seconds = 3) => { clearTimeout(usageTimer); usageTimer = setTimeout(() => refreshUsage().catch(() => {}), seconds * 1000); };

// ---------------------------------------------------------------- Uploading and adding

const choose = (input) => () => {
  if (!usage.configured) toast("Uploads are temporarily unavailable. Please try again later.", { tone: "info" });
  else if (usage.serviceFull) toast("New uploads are paused, because Storage as a whole has run out of room.", { tone: "error" });
  else $(input).click();
};
const newFolder = async () => {
  const place = openPlace();
  const name = await askName("New folder", "Create");
  if (name === null) return;
  await api("POST", "folders", { name, folderId: place.id });
  toast(`"${name.trim()}" was added to ${place.name}.`);
  if (page === "files") await reload();
};

let listTimer = 0;
/** Many files can finish together, so the list is read again every few seconds at most. */
const refreshListSoon = (folder) => {
  if (!(page === "home" || page === "recent" || (page === "files" && openPlace().id === (folder ?? null))) || listTimer) return;
  listTimer = setTimeout(() => { listTimer = 0; if (["home", "recent", "files"].includes(page)) reload().catch(() => {}); }, 2000);
};

// ---------------------------------------------------------------- Home

const drawHome = async () => {
  const mine = turn;
  const { opened, uploaded, frequent } = await api("GET", "home");
  if (mine !== turn) return;
  const shortcut = (label, name, run) => { const node = button(label, name, { className: "shortcut" }); node.addEventListener("click", run); return node; };
  const section = (title, list, href) => el("section", { className: "home-section" },
    el("div", { className: "section-head" }, el("h2", { textContent: title }), href && el("a", { className: "link-button", href, textContent: "See all" })), list);
  const storage = el("section", { className: "panel", ariaLabel: "Your storage", dataset: { storage: "" } }, ...storageFacts());
  const used = (file) => file.downloads + file.previews;
  box.replaceChildren(
    el("div", { className: "view-head" }, el("h1", { textContent: "Home" })),
    el("div", { className: "home-top" }, storage, el("section", { className: "shortcuts", ariaLabel: "Shortcuts" },
      shortcut("Upload files", "upload", choose("pick-files")), shortcut("Upload a folder", "folder-up", choose("pick-folder")),
      shortcut("New folder", "folder-plus", () => attempt(newFolder)), shortcut("Browse My Files", "folder", () => navigate("/files")))),
    ...(uploaded.length ? [
      opened.length > 0 && section("Recently opened", shortList(opened, { large: true, note: (file) => formatDate(file.lastAccessedAt) }), "/files/recent"),
      el("div", { className: "home-columns" },
        section("Recently uploaded", shortList(uploaded, { note: (file) => `${formatBytes(file.size)} · ${formatDate(file.uploadedAt)}` })),
        frequent.length > 0 && section("Frequently used", shortList(frequent, { note: (file) => `Used ${plural(used(file), "time")}` }))),
    ].filter(Boolean) : [el("div", { className: "empty" }, icon("upload"), el("h2", { textContent: "Your files will show up here" }),
      el("p", { textContent: "Once you've uploaded something, this page shows what you opened and added last." }))]),
  );
};

// ---------------------------------------------------------------- Shared

const drawShared = () => box.replaceChildren(el("div", { className: "view-head" }, el("h1", { textContent: "Shared" })),
  el("div", { className: "empty" }, icon("people"), el("h2", { textContent: "Sharing isn't available" }),
    el("p", { textContent: "Your files can only be opened from your own account." }),
    el("div", { className: "empty-actions" }, el("a", { className: "button button-plain", href: "/files/feedback", textContent: "Send a suggestion" }))));

// ---------------------------------------------------------------- Settings

const avatar = (node) => {
  const words = (user.name || user.email).trim().split(/\s+/);
  node.textContent = words.slice(0, 2).map((word) => [...word][0]).join("").toUpperCase();
  if (!user.image) return node;
  const image = el("img", { alt: "", referrerPolicy: "no-referrer" });
  image.addEventListener("load", () => node.replaceChildren(image), { once: true });
  image.src = user.image;
  return node;
};

const choices = (name, options, current, pick) => el("div", { className: "choices", role: "radiogroup", ariaLabel: name }, ...options.map(([value, label]) => {
  const input = el("input", { type: "radio", name, value, checked: value === current });
  input.addEventListener("change", () => pick(value));
  return el("label", { className: "choice" }, input, el("span", { textContent: label }));
}));
const setting = (title, text, ...children) => el("section", { className: "setting" }, el("div", {}, el("h2", { textContent: title }), text && el("p", { className: "small", textContent: text })), el("div", {}, ...children));

const drawSettings = () => {
  const signOut = button("Log out", null);
  signOut.addEventListener("click", () => attempt(async () => { await api("POST", "auth/sign-out", {}); location.assign("/account"); }));
  box.replaceChildren(el("div", { className: "view-head" }, el("h1", { textContent: "Settings" })), el("div", { className: "settings" },
    setting("Account", "", el("div", { className: "profile" }, avatar(el("span", { className: "avatar is-large" })), el("div", {}, el("strong", { textContent: user.name }), el("span", { textContent: user.email }))),
      el("div", { className: "setting-buttons" }, el("a", { className: "button button-plain", href: "/account", textContent: "Login and security" }), signOut)),
    setting("Storage", "", el("div", { dataset: { storage: "" } }, ...storageFacts())),
    setting("Theme", "Saved in this browser.", choices("Theme", [["dark", "Dark"], ["light", "Light"], ["system", "Same as my device"]], document.documentElement.dataset.themeChoice, saveTheme)),
    setting("Show files as", "Saved in this browser. The grid shows small versions of your pictures.", choices("Show files as", [["list", "List"], ["grid", "Grid"]], getLayout(), setLayout)),
    usage.admin && adminSetting()));
};

// ---------------------------------------------------------------- Administrators (the server checks this again)

const adminSetting = () => {
  const inside = el("div", { className: "admin" }, el("p", { className: "loading", textContent: "Loading…" }));
  const details = el("details", {}, el("summary", { textContent: "Show the administrator tools" }), inside);
  details.addEventListener("toggle", () => { if (details.open) attempt(() => drawAdmin(inside)); });
  return setting("Administrator", "Only administrators see this.", details);
};

const gigabytes = (input) => Math.round(Number(input.value) * 1e9);
/** Up to the most that the database accepts: 1,000 TB. */
const numberField = (name, label, bytes) => el("label", { className: "field" }, el("span", { className: "field-label", textContent: label }),
  el("input", { type: "number", name, min: 0, max: 1e6, step: "any", required: true, value: bytes / 1e9 }));

const drawAdmin = async (inside) => {
  const [{ totals, users }, { feedback }] = await Promise.all([api("GET", "admin/storage"), api("GET", "admin/feedback")]);
  const total = totals.used_bytes + totals.reserved_bytes + totals.unaccounted_bytes;
  const { check } = totals;
  const checkNow = button("Check storage now", null);
  checkNow.addEventListener("click", () => attempt(async () => {
    await api("POST", "admin/check", {});
    toast("Checking. This can take a minute.", { tone: "info" });
    setTimeout(() => { if (inside.isConnected) drawAdmin(inside).catch(() => {}); }, 5000);
  }));
  const save = (form, request) => { form.addEventListener("submit", (event) => { event.preventDefault(); attempt(async () => { await request(); toast("Saved."); await Promise.all([drawAdmin(inside), refreshUsage()]); }); }); return form; };
  const limits = el("form", { className: "admin-limits" }, numberField("warning", "Warning (GB)", totals.warning_bytes), numberField("urgent", "Urgent (GB)", totals.urgent_bytes),
    numberField("limit", "Stop uploads (GB)", totals.limit_bytes), el("button", { type: "submit", className: "button button-plain", textContent: "Save" }));
  inside.replaceChildren(
    el("h3", { textContent: "All of Storage" }),
    el("p", { textContent: `${formatBytes(total)} of ${formatBytes(totals.limit_bytes)} used: files ${formatBytes(totals.used_bytes)}, uploads in progress ${formatBytes(totals.reserved_bytes)}, backups and anything unexplained ${formatBytes(totals.unaccounted_bytes)}.` }),
    el("p", { className: "small", textContent: `Last check: ${totals.checked_at ? formatExact(totals.checked_at) : "not yet"}${check ? ` (${check.missingFiles} missing, ${check.unknownFiles} unexplained)` : ""}. Last backup: ${totals.backed_up_at ? formatExact(totals.backed_up_at) : "not yet"}.` }),
    el("div", { className: "setting-buttons" }, checkNow, totals.backed_up_at && el("a", { className: "button button-plain", href: "/api/admin/backup", download: "", textContent: "Download the latest backup" })),
    save(limits, () => api("PATCH", "admin/storage", { warningBytes: gigabytes(limits.elements.warning), urgentBytes: gigabytes(limits.elements.urgent), limitBytes: gigabytes(limits.elements.limit) })),
    el("h3", { textContent: "People" }),
    el("ul", { className: "admin-list" }, ...users.map((person) => {
      const input = el("input", { type: "number", min: 0, max: 9.5, step: "any", required: true, value: person.limit / 1e9, ariaLabel: `Allowance in GB for ${person.email}` });
      const form = el("form", {}, input, el("span", { textContent: "GB" }), el("button", { type: "submit", className: "link-button", textContent: "Save" }));
      return el("li", {}, el("div", {}, el("strong", { textContent: person.email }), el("span", { textContent: `${formatBytes(person.used)}, ${plural(person.files, "file")}${person.paid ? `, pays for ${formatBytes(person.paid)}` : ""}` })),
        save(form, () => api("PATCH", `admin/users/${person.id}`, { limitBytes: gigabytes(input) })));
    })),
    el("h3", { textContent: "Feedback" }), feedbackList(feedback, "Nobody has sent any feedback yet."));
};

// ---------------------------------------------------------------- Feedback

const TYPES = [["bug", "Something's broken"], ["feature_request", "An idea for a feature"], ["general", "A general comment"], ["rating", "Just a rating"]];
const feedbackList = (feedback, none) => (feedback.length ? el("ul", { className: "feedback-list" }, ...feedback.map((item) => el("li", {},
  el("div", {}, el("strong", { textContent: TYPES.find(([type]) => type === item.category)?.[1] ?? item.category }),
    el("span", { textContent: [item.rating && `${item.rating} out of 5`, item.email, formatDate(item.createdAt)].filter(Boolean).join(" · ") })), el("p", { textContent: item.message })))) : el("p", { className: "small", textContent: none }));

const drawFeedback = async () => {
  const mine = turn;
  const { feedback } = await api("GET", "feedback");
  if (mine !== turn) return;
  const message = el("textarea", { name: "message", rows: 6, maxLength: 5000 });
  const label = el("span", { className: "field-label", textContent: "Your message" });
  const optional = el("span", { className: "optional", textContent: "(optional)" });
  const stars = el("div", { className: "choices", role: "radiogroup", ariaLabel: "Rating from 1 to 5" }, ...[1, 2, 3, 4, 5].map((value) =>
    el("label", { className: "choice" }, el("input", { type: "radio", name: "rating", value }), el("span", { textContent: value }))));
  const ratingOptional = optional.cloneNode(true);
  const sync = (type) => {
    message.required = type !== "rating";
    optional.hidden = type !== "rating";
    ratingOptional.hidden = type === "rating";
    for (const input of stars.querySelectorAll("input")) input.required = type === "rating";
  };
  const form = el("form", { className: "feedback-form" },
    el("div", { className: "field" }, el("span", { className: "field-label", textContent: "What is it about?" }), choices("type", TYPES, "bug", sync)),
    el("div", { className: "field" }, el("span", { className: "field-label" }, "How happy are you with Storage?", ratingOptional), stars, el("p", { className: "small", textContent: "1 is very unhappy and 5 is very happy." })),
    el("label", { className: "field" }, label, message),
    el("button", { type: "submit", className: "button button-primary", textContent: "Send" }));
  label.append(optional);
  sync("bug");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const send = form.querySelector("[type=submit]");
    send.disabled = true;
    attempt(async () => {
      const data = new FormData(form);
      await api("POST", "feedback", { type: data.get("type"), message: data.get("message"), ...(data.get("rating") && { rating: Number(data.get("rating")) }), page: "/files/feedback" });
      toast("Thank you. Your feedback was sent.");
      await drawFeedback();
    }).finally(() => { send.disabled = false; });
  });
  box.replaceChildren(el("div", { className: "view-head" }, el("h1", { textContent: "Feedback" })),
    el("p", { className: "view-note", textContent: "Report a problem or suggest an improvement. Feedback is saved with your account and doesn't include any of your files." }), form,
    el("h2", { className: "sub-head", textContent: "What you've sent" }), feedbackList(feedback, "Nothing so far."));
};

// ---------------------------------------------------------------- Moving between pages

const LISTS = ["files", "recent", "starred", "trash", "search"];
const PAGES = { home: ["Home", drawHome], shared: ["Shared", drawShared], settings: ["Settings", drawSettings], feedback: ["Feedback", drawFeedback] };

const reload = async () => {
  if (LISTS.includes(page)) await reloadItems();
  else await PAGES[page][1]();
};

const show = async () => {
  const query = new URLSearchParams(location.search);
  const name = location.pathname.split("/")[2] || "files";
  const before = page;
  page = LISTS.includes(name) || Object.hasOwn(PAGES, name) ? name : "files";
  turn++;
  const mine = turn;
  closeSide();
  for (const link of document.querySelectorAll("#nav a")) {
    if (link.dataset.view === page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const words = (query.get("q") ?? "").trim();
  if (page !== "search") search.value = "";
  else if (document.activeElement !== search) search.value = words;
  if (page !== "search" || before !== "search") scrollTo(0, 0);
  try {
    if (page === "search" && !words) {
      leaveItems();
      box.replaceChildren(el("div", { className: "empty" }, icon("search"), el("h2", { textContent: "Search your files" }), el("p", { textContent: "Type part of a file or folder name in the box above." })));
      document.title = "Search | Kivero Storage";
    } else if (LISTS.includes(page)) await showItems(box, page, { folder: query.get("folder"), words });
    else {
      leaveItems();
      const [title, draw] = PAGES[page];
      document.title = `${title} | Kivero Storage`;
      if (before !== page) box.replaceChildren(el("p", { className: "loading", textContent: "Loading…" }));
      await draw();
    }
  } catch (error) {
    if (mine !== turn || error.status === 401) return;
    if (error.code === "folder_not_found") {
      toast(error.message, { tone: "error" });
      navigate("/files", true);
      return;
    }
    leaveItems();
    const again = button("Try again", "restore");
    again.addEventListener("click", show);
    box.replaceChildren(el("div", { className: "empty" }, icon("alert"), el("h2", { textContent: "This page couldn't be loaded" }), el("p", { textContent: error.message }), el("div", { className: "empty-actions" }, again, contactLink("Files couldn't be loaded", problemOf(error), "button button-plain"))));
  }
};

const navigate = (address, replace = false) => {
  history[replace ? "replaceState" : "pushState"](null, "", address);
  return show();
};

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='/files']");
  if (!link || !user || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(link.getAttribute("href"));
});
window.addEventListener("popstate", show);

// ---------------------------------------------------------------- Search

const search = $("search").elements.q;
let searchTimer = 0;
const runSearch = () => {
  clearTimeout(searchTimer);
  const words = search.value.trim();
  if (!words && page !== "search") return;
  if (page === "search" && words === (new URLSearchParams(location.search).get("q") ?? "")) return;
  // One history entry for a whole search, not one for every letter.
  navigate(`/files/search${words ? `?q=${encodeURIComponent(words)}` : ""}`, page === "search");
};
search.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300); });
$("search").addEventListener("submit", (event) => { event.preventDefault(); runSearch(); });
document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || document.querySelector("dialog[open]") || event.target.closest("input, textarea, select")) return;
  event.preventDefault();
  search.focus();
});

// ---------------------------------------------------------------- The menu on phones

const menu = document.querySelector("[data-action=menu]");
const setSide = (open) => {
  $("app").classList.toggle("is-open", open);
  menu.setAttribute("aria-expanded", String(open));
};
const closeSide = () => setSide(false);
menu.addEventListener("click", () => { setSide(true); document.querySelector("#nav [aria-current]")?.focus(); });
$("shade").addEventListener("click", closeSide);
$("side").addEventListener("keydown", (event) => { if (event.key === "Escape" && $("app").classList.contains("is-open")) { closeSide(); menu.focus(); } });

$("new").addEventListener("click", () => openMenu([
  { label: "Upload files", icon: "upload", run: choose("pick-files") }, { label: "Upload a folder", icon: "folder-up", run: choose("pick-folder") }, null,
  { label: "New folder", icon: "folder-plus", run: newFolder },
], { opener: $("new") }));

// ---------------------------------------------------------------- Starting

const showSignedOut = () => {
  user = null;
  accountNav.show(null); // In header.js.
  leaveItems();
  turn++;
  document.body.classList.add("is-signed-out");
  document.title = "Log in | Kivero Storage";
  box.replaceChildren(el("div", { className: "empty" }, el("img", { src: "/favicon.svg", alt: "", width: 44, height: 44 }), el("h1", { textContent: "Log in to see your files" }),
    el("p", { textContent: "You've been logged out, or haven't logged in on this device." }), el("div", { className: "empty-actions" }, el("a", { className: "button button-primary", href: "/account", textContent: "Log in" }), el("a", { className: "button button-plain", href: "/", textContent: "Go to the homepage" })),
    el("p", { className: "small" }, "Can't log in? ", contactLink("Can't log in"))));
};

whenSignedOut(showSignedOut);
// Logged out from the menu at the top, or logged in or out in another tab.
document.addEventListener("loggedout", () => { if (user) showSignedOut(); });
document.addEventListener("loggedin", () => { if (!user) location.reload(); });
setUpItems({ reload, navigate, newFolder, upload: choose("pick-files"), spaceChanged: () => { refreshUsageSoon(); } });
setUpUploads({ serviceFull: () => usage?.serviceFull, finished: refreshListSoon, changed: () => refreshUsageSoon(1) });

const start = async () => {
  // Also keeps the sign-in from running out while someone is using it.
  const session = await api("GET", "auth/get-session");
  if (!session?.user) return showSignedOut();
  ({ user } = session);
  accountNav.show(user);
  $("side-name").textContent = user.name;
  $("side-email").textContent = user.email;
  avatar($("side-avatar"));
  $("side-user").hidden = false;
  await refreshUsage();
  listenForFiles(() => (user && usage.configured && !["trash", "settings", "feedback", "shared"].includes(page) ? openPlace() : null));
  await show();
  if (usage.configured && !usage.checking) await showUnfinished().catch(() => {});
  if (usage.checking) refreshUsageSoon(45);
  return undefined;
};

const begin = () => start().catch((error) => {
  if (error.status === 401) return;
  const again = button("Try again", "restore");
  again.addEventListener("click", begin);
  box.replaceChildren(el("div", { className: "empty" }, icon("alert"), el("h2", { textContent: "Your files couldn't be loaded" }), el("p", { textContent: error.message }), el("div", { className: "empty-actions" }, again, contactLink("Files couldn't be loaded", problemOf(error), "button button-plain"))));
});
begin();
