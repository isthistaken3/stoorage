/* Files and folders: lists, selection, menus, moving, details and the viewer. */
import { $, api, ask, askName, attempt, button, confirmForever, el, formatBytes, formatDate, formatExact, icon, iconButton, openMenu, plural, preference, savePreference, toast } from "./core.js";

const AT_ONCE = 100; // The server changes up to 100 items per request.
const TEXT_LIMIT = 1_000_000; // Longer text files show their first million bytes.

const hooks = { reload: async () => {}, spaceChanged: () => {}, navigate: () => {}, upload: () => {}, newFolder: () => {} };
export const setUpItems = (given) => Object.assign(hooks, given);

const VIEWS = {
  files: { title: "My Files", path: "files", sorts: true, empty: ["folder", "This folder is empty", "Drop files here, or use the Upload button."] },
  recent: { title: "Recent", path: "recent", note: "The last 100 files you opened or uploaded, newest first.", empty: ["clock", "Nothing recent yet", "Files you open or upload show up here."] },
  starred: { title: "Starred", path: "starred", sorts: true, empty: ["star", "Nothing starred yet", "Star the files and folders you want to find quickly."] },
  search: { title: "Search", path: "search", sorts: true, empty: ["search", "No matches", "Check the spelling, or try part of the name."] },
  trash: { title: "Recycle Bin", path: "trash", empty: ["trash", "The recycle bin is empty", "Files you delete are kept here for 30 days."] },
};

// ---------------------------------------------------------------- What kind of file it is

const KINDS = {
  text: "pdf doc docx odt rtf txt md pages epub", sheet: "xls xlsx ods csv tsv numbers", archive: "zip rar 7z tar gz bz2 xz iso dmg",
  code: "js ts jsx tsx mjs html css json xml yml yaml py rb go rs java kt c h cpp cs php sh ps1 bat sql toml", image: "svg heic tif tiff psd ico",
  video: "mkv avi mov", audio: "m4a wma aiff",
};
const KIND_OF = Object.fromEntries(Object.entries(KINDS).flatMap(([kind, endings]) => endings.split(" ").map((ending) => [ending, kind])));
const endingOf = (name) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");
const kindOf = (item) => {
  if (item.kind === "folders") return "folder";
  const [main] = item.type.split("/");
  if (["image", "video", "audio"].includes(main)) return main;
  return KIND_OF[endingOf(item.name)] ?? (main === "text" ? "text" : "file");
};
const KIND_NAMES = { folder: "Folder", text: "Document", sheet: "Spreadsheet", archive: "Archive", code: "Code", image: "Picture", video: "Video", audio: "Audio", file: "File" };

const asItems = ({ folders = [], files = [] }) => [...folders.map((item) => ({ ...item, kind: "folders" })), ...files.map((item) => ({ ...item, kind: "files" }))];
const fileAddress = (item, action) => `/api/files/${item.id}/${action}`;
const placeOf = (item) => (item.location ? `My Files / ${item.location}` : "My Files");
const named = (items) => (items.length === 1 ? `"${items[0].name}"` : plural(items.length, "item"));

// ---------------------------------------------------------------- Rows and tiles

const nodes = new WeakMap(); // From a row to its item.
let view = null; // The list on screen, or null on pages without one.
let layout = preference("layout", "list");

const picture = (item, large) => {
  const box = el("span", { className: "item-picture" }, icon(kindOf(item)));
  if (!large || !item.hasThumbnail) return box;
  const image = el("img", { alt: "", loading: "lazy", decoding: "async", draggable: false });
  image.addEventListener("load", () => { box.replaceChildren(image); }, { once: true });
  // If it can't be shown, the icon stays.
  image.src = `${fileAddress(item, "preview")}?thumbnail&v=${item.version}`;
  image.className = "is-loading";
  image.addEventListener("error", () => image.remove(), { once: true });
  box.append(image);
  return box;
};

const starButton = (item) => iconButton(item.starred ? "Remove star" : "Add star", "star", {
  className: "item-star", dataset: { item: "star" }, aria: { pressed: String(item.starred), label: `Star ${item.name}` },
});

/** One file or folder. The same row is a tile in the grid. */
const itemNode = (item, { large, where = "", choosing = true, trash = false, cells = null }) => {
  const opens = item.kind === "folders" && !trash;
  const name = trash
    ? el("span", { className: "item-open", title: item.name }, picture(item, large), el("span", { className: "item-name", textContent: item.name }))
    : el(opens ? "a" : "button", { className: "item-open", title: item.name, ...(opens ? { href: `/files?folder=${item.id}` } : { type: "button", dataset: { item: "open" } }) },
      picture(item, large), el("span", { className: "item-name", textContent: item.name }));
  const node = el("li", { className: "item", dataset: { kind: kindOf(item) } },
    choosing && el("input", { type: "checkbox", className: "item-check", checked: Boolean(view?.chosen.has(item.id)), aria: { label: `Select ${item.name}` } }),
    name,
    where && el("span", { className: "item-where", textContent: where, title: where }),
    ...(cells ?? [
      el("span", { className: "item-date", textContent: formatDate(item.modifiedAt ?? item.uploadedAt), title: formatExact(item.modifiedAt ?? item.uploadedAt) }),
      el("span", { className: "item-used", textContent: item.kind === "folders" ? "" : formatDate(item.lastAccessedAt), title: item.kind === "folders" ? "" : formatExact(item.lastAccessedAt) }),
      el("span", { className: "item-size", textContent: item.kind === "folders" ? "" : formatBytes(item.size) }),
    ]),
    el("span", { className: "item-buttons" }, ...(trash
      ? [iconButton("Restore", "restore", { dataset: { item: "restore" }, aria: { label: `Restore ${item.name}` } }),
        iconButton("Delete forever", "trash", { dataset: { item: "purge" }, aria: { label: `Delete ${item.name} forever` } })]
      : [starButton(item), iconButton("More", "more", { dataset: { item: "menu" }, aria: { label: `More for ${item.name}`, haspopup: "menu", expanded: "false" } })])));
  nodes.set(node, item);
  return node;
};

/** A short list for the Home page, without selection. */
export const shortList = (files, { large = false, note }) => el("ul", { className: "items", dataset: { layout: large ? "grid" : "short" } },
  ...files.map((file) => itemNode({ ...file, kind: "files" }, { large, choosing: false, cells: [el("span", { className: "item-note", textContent: note(file) })] })));

const rowFor = (item) => {
  const large = layout === "grid";
  if (view.kind !== "trash") return itemNode(item, { large, where: view.kind === "files" ? "" : placeOf(item) });
  const removed = new Date(Date.parse(item.deletedAt) + view.keptForDays * 86400000).toISOString();
  const inside = item.kind === "folders" ? `${plural(item.files, "file")}, ` : "";
  return itemNode(item, {
    large, trash: true, where: `From ${placeOf(item)}`,
    cells: [el("span", { className: "item-date", textContent: formatDate(item.deletedAt), title: `Deleted ${formatExact(item.deletedAt)}` }),
      el("span", { className: "item-used", textContent: new Date(removed).toLocaleDateString(undefined, { dateStyle: "medium" }), title: "When it's deleted forever" }),
      el("span", { className: "item-size", textContent: `${inside}${formatBytes(item.size)}` })],
  });
};

// ---------------------------------------------------------------- The list page

const SORTS = { name: "Name", date: "Last changed", accessed: "Last opened", size: "Size" };
const savedSort = () => {
  const [sort, direction] = preference("sort", "name asc").split(" ");
  return { sort: Object.hasOwn(SORTS, sort) ? sort : "name", direction: direction === "desc" ? "desc" : "asc" };
};

const listAddress = (shown, after) => {
  const query = new URLSearchParams();
  if (shown.kind === "files" && shown.folder) query.set("folder", shown.folder);
  if (shown.kind === "search") query.set("q", shown.words);
  if (VIEWS[shown.kind].sorts) {
    const { sort, direction } = savedSort();
    query.set("sort", sort);
    query.set("dir", direction);
  }
  if (after) query.set("after", after);
  return `${VIEWS[shown.kind].path}?${query}`;
};

const sortBy = (sort) => {
  const now = savedSort();
  // Dates and sizes are most useful with the newest or biggest first.
  const direction = now.sort === sort ? (now.direction === "asc" ? "desc" : "asc") : sort === "name" ? "asc" : "desc";
  savePreference("sort", `${sort} ${direction}`);
  attempt(() => reloadItems());
};

const columnHeads = (kind) => {
  const { sorts } = VIEWS[kind];
  const { sort: current, direction } = savedSort();
  const head = (name, label, className) => {
    if (!sorts) return el("span", { className, textContent: label });
    const active = name === current;
    const node = el("button", { type: "button", className, ariaLabel: `Sort by ${label.toLowerCase()}${active ? `, ${direction === "asc" ? "ascending" : "descending"} now` : ""}` },
      el("span", { textContent: label }), active && icon(direction === "asc" ? "sort-up" : "sort-down"));
    node.addEventListener("click", () => sortBy(name));
    return node;
  };
  const all = el("input", { type: "checkbox", className: "item-check", aria: { label: "Select everything shown" } });
  all.addEventListener("change", () => choose(all.checked ? view.items : []));
  return el("div", { className: "item heads" }, all, head("name", "Name", "item-open"),
    head("date", kind === "trash" ? "Deleted" : "Last changed", "item-date"),
    head("accessed", kind === "trash" ? "Kept until" : "Last opened", "item-used"), head("size", "Size", "item-size"), el("span", { className: "item-buttons" }));
};

const sortTools = () => {
  const { sort, direction } = savedSort();
  const pick = el("select", { ariaLabel: "Sort by" }, ...Object.entries(SORTS).map(([value, label]) => el("option", { value, textContent: label, selected: value === sort })));
  pick.addEventListener("change", () => { savePreference("sort", `${pick.value} ${pick.value === "name" ? "asc" : "desc"}`); attempt(() => reloadItems()); });
  const turn = iconButton(direction === "asc" ? "Ascending" : "Descending", direction === "asc" ? "sort-up" : "sort-down");
  turn.addEventListener("click", () => sortBy(sort));
  return el("div", { className: "sort" }, pick, turn);
};

const layoutTools = () => {
  const choice = (name, label) => {
    const node = iconButton(label, name, { aria: { pressed: String(layout === name) } });
    node.addEventListener("click", () => { setLayout(name); draw(); });
    return node;
  };
  return el("div", { className: "switch", role: "group", ariaLabel: "View" }, choice("list", "List"), choice("grid", "Grid"));
};
export const setLayout = (name) => { layout = name; savePreference("layout", name); };
export const getLayout = () => layout;

const heading = () => {
  if (view.kind === "search") return el("h1", { textContent: `Results for "${view.words}"` });
  if (view.kind !== "files") return el("h1", { textContent: VIEWS[view.kind].title });
  if (!view.path.length) return el("h1", { textContent: "My Files" });
  const before = [{ name: "My Files", href: "/files" }, ...view.path.slice(0, -1).map(({ id, name }) => ({ name, href: `/files?folder=${id}` }))];
  return el("nav", { className: "crumbs", ariaLabel: "Folders" },
    ...before.flatMap(({ name, href }) => [el("a", { href, textContent: name, title: name }), icon("right")]), el("h1", { textContent: view.path.at(-1).name }));
};

const emptyState = () => {
  const [picture, title, text] = VIEWS[view.kind].empty;
  const actions = view.kind === "files" ? [button("Upload files", "upload"), button("New folder", "folder-plus")] : [];
  actions[0]?.addEventListener("click", hooks.upload);
  actions[1]?.addEventListener("click", () => attempt(hooks.newFolder));
  return el("div", { className: "empty" }, icon(picture), el("h2", { textContent: title }), el("p", { textContent: text }), actions.length > 0 && el("div", { className: "empty-actions" }, ...actions));
};

/** Draws the list from what's already loaded. */
const draw = () => {
  const { kind, items, box } = view;
  const note = kind === "trash" && items.length
    ? `Everything here is deleted forever after ${view.keptForDays} days. Until then, it counts towards your storage.` : VIEWS[kind].note;
  const tools = el("div", { className: "tools" });
  if (kind === "files") {
    const add = button("New folder", "folder-plus", { title: "New folder", ariaLabel: "New folder" });
    add.addEventListener("click", () => attempt(hooks.newFolder));
    tools.append(add);
  }
  if (kind === "trash" && items.length) {
    const empty = button("Empty the bin", "trash", { className: "button button-danger" });
    empty.addEventListener("click", () => attempt(emptyTrash));
    tools.append(empty);
  }
  if (VIEWS[kind].sorts && items.length) tools.append(sortTools());
  tools.append(layoutTools());
  view.bar = el("div", { className: "selection", role: "toolbar", ariaLabel: "Selected items", hidden: true });
  view.list = el("ul", { className: "items", dataset: { layout } }, ...items.map(rowFor));
  view.end = el("div", { className: "more", hidden: !view.next }, el("span", { textContent: "Loading more…" }));
  box.replaceChildren(el("div", { className: "view-head" }, heading(), tools, view.bar), note && items.length ? el("p", { className: "view-note", textContent: note }) : "",
    items.length ? el("div", { className: "explorer", dataset: { layout, view: kind } }, columnHeads(kind), view.list) : emptyState(), view.end);
  document.title = `${kind === "files" && view.path.length ? view.path.at(-1).name : VIEWS[kind].title} | Kivero Storage`;
  showChosen();
  watcher.disconnect();
  if (view.next) watcher.observe(view.end);
};

// The next 100 load when the end of the list is nearly in sight.
const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) loadMore(); }, { rootMargin: "800px" });

const loadMore = async () => {
  const shown = view;
  if (!shown?.next || shown.loading) return;
  shown.loading = true;
  try {
    const result = await api("GET", listAddress(shown, shown.next));
    if (view !== shown) return;
    const known = new Set(shown.items.map((item) => item.id));
    const items = asItems({ files: result.files }).filter((item) => !known.has(item.id));
    shown.next = result.next;
    shown.items.push(...items);
    shown.list.append(...items.map(rowFor));
    shown.end.hidden = !shown.next;
    watcher.disconnect();
    if (shown.next) watcher.observe(shown.end);
    showChosen();
  } catch (error) {
    const again = button("Try again", "restore");
    again.addEventListener("click", () => { shown.end.replaceChildren(el("span", { textContent: "Loading more…" })); loadMore(); });
    shown.end.replaceChildren(el("span", { textContent: error.message }), again);
  } finally {
    shown.loading = false;
  }
};

/** Gets the list again, as far as it had been loaded. */
export const reloadItems = async (wanted = view?.items.length) => {
  const shown = view;
  if (!shown) return;
  const ticket = Symbol("request");
  shown.ticket = ticket;
  const first = await api("GET", listAddress(shown));
  const items = asItems(first);
  let { next } = first;
  while (next && items.length < wanted) {
    const result = await api("GET", listAddress(shown, next));
    items.push(...asItems({ files: result.files }));
    next = result.next;
  }
  // Ignored if someone has moved on, or a newer request has been made.
  if (view !== shown || shown.ticket !== ticket) return;
  Object.assign(shown, { items, next, path: first.path, keptForDays: first.keptForDays });
  const ids = new Set(items.map((item) => item.id));
  for (const id of shown.chosen) if (!ids.has(id)) shown.chosen.delete(id);
  draw();
};

export const showItems = async (box, kind, { folder = null, words = "" } = {}) => {
  // Searching again keeps the old results on screen until the new ones arrive.
  const same = view?.list && view.kind === kind && kind === "search";
  const old = same ? { items: view.items, list: view.list, bar: view.bar } : { items: [] };
  view = { box, kind, folder, words, chosen: new Set(), next: null, path: [], keptForDays: 30, last: null, ...old };
  if (!same) box.replaceChildren(el("p", { className: "loading", textContent: "Loading…" }));
  await reloadItems(0);
};
export const leaveItems = () => { view = null; watcher.disconnect(); };
/** The open folder, for uploads and new folders. */
export const openPlace = () => (view?.kind === "files" ? { id: view.folder, name: view.path.at(-1)?.name ?? "My Files" } : { id: null, name: "My Files" });

// ---------------------------------------------------------------- Selecting

const chosenItems = () => view.items.filter((item) => view.chosen.has(item.id));

const showChosen = () => {
  const items = chosenItems();
  for (const node of view.list.children) {
    const on = view.chosen.has(nodes.get(node)?.id);
    node.classList.toggle("is-chosen", on);
    const check = node.querySelector(".item-check");
    if (check) check.checked = on;
  }
  const all = view.box.querySelector(".heads .item-check");
  if (all) {
    all.checked = items.length > 0 && items.length === view.items.length;
    all.indeterminate = items.length > 0 && !all.checked;
  }
  view.list.classList.toggle("is-choosing", items.length > 0);
  view.bar.parentElement?.classList.toggle("is-choosing", items.length > 0);
  view.bar.hidden = !items.length;
  if (!items.length) return;
  const clear = iconButton("Clear the selection", "close");
  clear.addEventListener("click", () => choose([]));
  const size = items.reduce((sum, item) => sum + (item.size ?? 0), 0);
  view.bar.replaceChildren(clear, el("strong", { textContent: `${items.length.toLocaleString()} selected`, title: size ? formatBytes(size) : "" }),
    ...actionsFor(items).filter(Boolean).map((action) => {
      const node = action.href ? el("a", { href: action.href, download: "", className: "button button-plain", title: action.label }, icon(action.icon), el("span", { textContent: action.label }))
        : button(action.label, action.icon, { title: action.label, className: `button ${action.danger ? "button-danger" : "button-plain"}` });
      if (action.run) node.addEventListener("click", () => attempt(action.run));
      return node;
    }));
};

const choose = (items) => { view.chosen = new Set(items.map((item) => item.id)); showChosen(); };

const toggle = (item, event) => {
  const from = view.items.findIndex((other) => other.id === view.last);
  const to = view.items.indexOf(item);
  if (event.shiftKey && from >= 0) for (const other of view.items.slice(Math.min(from, to), Math.max(from, to) + 1)) view.chosen.add(other.id);
  else if (!view.chosen.delete(item.id)) view.chosen.add(item.id);
  view.last = item.id;
  showChosen();
};

// ---------------------------------------------------------------- Changing things

/** Makes one change to any number of items. Returns the ones it worked for. */
const change = async (action, items, details = {}) => {
  const failed = new Map();
  for (let start = 0; start < items.length; start += AT_ONCE) {
    const some = items.slice(start, start + AT_ONCE);
    const ids = (kind) => some.filter((item) => item.kind === kind).map((item) => item.id);
    const result = await api("POST", "selection", { action, files: ids("files"), folders: ids("folders"), ...details });
    for (const { id, message } of result.failed) failed.set(id, message);
  }
  if (failed.size) {
    const [[id, message]] = failed;
    const name = items.find((item) => item.id === id)?.name;
    toast(failed.size === 1 ? `"${name}": ${message}` : `${failed.size} items couldn't be changed. "${name}": ${message}`, { tone: "error" });
  }
  return items.filter((item) => !failed.has(item.id));
};

/** Takes items off the list without asking the server for it again. */
const removeFromList = (items) => {
  if (!view) return hooks.reload();
  const ids = new Set(items.map((item) => item.id));
  view.items = view.items.filter((item) => !ids.has(item.id));
  for (const id of ids) view.chosen.delete(id);
  for (const node of [...view.list.children]) if (ids.has(nodes.get(node)?.id)) node.remove();
  if (view.items.length) showChosen();
  else if (view.next) return reloadItems();
  else draw();
  return undefined;
};

const setStar = async (items, starred) => {
  const changed = await change(starred ? "star" : "unstar", items);
  for (const item of changed) item.starred = starred;
  if (view?.kind === "starred" && !starred) return removeFromList(changed);
  const ids = new Set(changed.map((item) => item.id));
  for (const node of document.querySelectorAll(".items .item")) {
    const item = nodes.get(node);
    if (!ids.has(item?.id)) continue;
    item.starred = starred; // The Home page can list the same file more than once.
    node.querySelector(".item-star")?.replaceWith(starButton(item));
  }
  if (view) showChosen();
  return undefined;
};

const trash = async (items) => {
  const gone = await change("trash", items);
  if (!gone.length) return;
  await removeFromList(gone);
  toast(`${named(gone)} moved to the recycle bin.`, { label: "Undo", action: async () => { await change("restore", gone); await hooks.reload(); } });
};

const restore = async (items) => {
  const back = await change("restore", items);
  if (!back.length) return;
  await removeFromList(back);
  toast(`${named(back)} restored.`);
};

const purge = async (items) => {
  const folders = items.some((item) => item.kind === "folders");
  if (!await confirmForever(`Delete ${named(items)} forever?`, `${items.length === 1 ? "It" : "They"}${folders ? ", and everything inside," : ""} will be deleted.`)) return;
  const gone = await change("purge", items, { confirm: true });
  await removeFromList(gone);
  hooks.spaceChanged();
  if (gone.length) toast(`${named(gone)} deleted forever.`);
};

const emptyTrash = async () => {
  if (!await confirmForever("Empty the recycle bin?", "Everything in it will be deleted.")) return;
  await api("DELETE", "trash", { confirm: true });
  await reloadItems();
  hooks.spaceChanged();
  toast("The recycle bin is empty.");
};

const rename = async (item) => {
  const name = await askName("Rename", "Rename", item.name);
  if (name === null || name === item.name) return;
  await api("PATCH", `${item.kind}/${item.id}`, { name });
  await hooks.reload();
};

/** Lets someone browse to a folder. Returns its ID (null is the top level), or undefined if they changed their mind. */
const chooseFolder = async (items) => {
  const moving = new Set(items.map((item) => item.id));
  let place = null;
  let ticket = 0;
  const where = el("p", { className: "picker-path" });
  const list = el("ul", { className: "picker" });
  const open = async (id) => {
    const mine = ++ticket;
    const { path, folders } = await api("GET", `files?folder=${id ?? ""}`);
    if (mine !== ticket) return;
    place = id;
    where.textContent = ["My Files", ...path.map((folder) => folder.name)].join(" / ");
    const row = (name, iconName, target) => {
      const node = el("button", { type: "button" }, icon(iconName), el("span", { textContent: name }));
      node.addEventListener("click", () => open(target).catch((error) => { where.textContent = error.message; }));
      return el("li", {}, node);
    };
    const inside = folders.filter((folder) => !moving.has(folder.id));
    list.replaceChildren(...(id ? [row("Up one level", "left", path.at(-2)?.id ?? null)] : []), ...inside.map((folder) => row(folder.name, "folder", folder.id)),
      ...(inside.length ? [] : [el("li", { className: "picker-none", textContent: "No folders in here." })]));
  };
  await open(view?.kind === "files" ? view.folder : null);
  const answer = await ask({ title: `Move ${named(items)}`, body: [where, list], buttons: [["Move here", "yes", true], ["Cancel", ""]] });
  return answer === "yes" ? { id: place, name: where.textContent.split(" / ").at(-1) } : undefined;
};

const move = async (items) => {
  const target = await chooseFolder(items);
  if (!target) return;
  const moved = await change("move", items, { folderId: target.id });
  await hooks.reload();
  if (moved.length) toast(`${named(moved)} moved to ${target.name}.`);
};

const download = async (files) => {
  for (const [index, file] of files.entries()) {
    // One at a time, because browsers drop downloads that start together.
    if (index) await new Promise((resolve) => setTimeout(resolve, 900));
    const link = el("a", { href: fileAddress(file, "download"), download: "", hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
  }
};

const showDetails = async (item) => {
  const { versions, keptForDays } = await api("GET", `files/${item.id}/versions`);
  const facts = [["Kind", `${KIND_NAMES[kindOf(item)]}${item.type === "application/octet-stream" ? "" : ` (${item.type})`}`], ["Size", `${formatBytes(item.size)} (${plural(item.size, "byte")})`],
    ...(item.location === undefined ? [] : [["Folder", placeOf(item)]]), ["Uploaded", formatExact(item.uploadedAt)], ["Last changed", formatExact(item.modifiedAt)],
    ["Last opened", formatExact(item.lastAccessedAt)], ["Opened", plural(item.previews, "time")], ["Downloaded", plural(item.downloads, "time")]];
  const act = (label, value) => el("button", { type: "submit", formNoValidate: true, value, className: "link-button", textContent: label });
  const older = versions.filter((version) => !version.current);
  const answer = await ask({
    title: item.name, wide: true,
    body: [el("dl", { className: "facts" }, ...facts.map(([label, value]) => el("div", {}, el("dt", { textContent: label }), el("dd", { textContent: value })))),
      ...(older.length ? [el("h3", { textContent: "Older versions" }), el("p", { className: "small", textContent: `Kept for ${keptForDays} days after they're replaced. They count towards your storage.` }),
        el("ul", { className: "versions" }, ...older.map((version) => el("li", {}, el("span", { textContent: `${formatExact(version.uploadedAt)}, ${formatBytes(version.size)}` }),
          el("a", { className: "link-button", href: `${fileAddress(item, "download")}?version=${version.id}`, download: "", textContent: "Download" }),
          act("Restore", `restore ${version.id}`), act("Delete forever", `delete ${version.id}`))))] : [])],
    buttons: [["Close", "", true]],
  });
  const [choice, version] = answer.split(" ");
  if (choice === "restore") {
    await api("POST", `files/${item.id}/versions/${version}/restore`, {});
    await hooks.reload();
    toast(`The older version of "${item.name}" is back. The one it replaced is kept too.`);
  }
  if (choice === "delete" && await confirmForever("Delete this version forever?", `The current version of "${item.name}" stays.`)) {
    await api("DELETE", `files/${item.id}/versions/${version}`, { confirm: true });
    hooks.spaceChanged();
    toast("That version was deleted forever.");
  }
};

const showFolder = (item) => hooks.navigate(item.folderId ? `/files?folder=${item.folderId}` : "/files");

/** What can be done with the given items. Used by the menu and the selection bar. */
const actionsFor = (items, menu = false) => {
  const [item] = items;
  const one = items.length === 1;
  const files = items.filter((other) => other.kind === "files");
  if (view?.kind === "trash") {
    return [{ label: "Restore", icon: "restore", run: () => restore(items) }, menu && null, { label: "Delete forever", icon: "trash", danger: true, run: () => purge(items) }].filter((action) => action !== false);
  }
  const starred = items.every((other) => other.starred);
  const actions = [
    menu && one && (item.kind === "folders" ? { label: "Open", icon: "folder", run: () => hooks.navigate(`/files?folder=${item.id}`) } : { label: "Open", icon: "eye", run: () => openFile(item) }),
    // Folders can't be downloaded in one go, so this is only offered for files.
    files.length === items.length && (one ? { label: "Download", icon: "download", href: fileAddress(item, "download") } : { label: "Download", icon: "download", run: () => download(files) }),
    menu && null,
    { label: starred ? "Remove star" : "Add star", icon: "star", run: () => setStar(items, !starred) },
    one && { label: "Rename", icon: "pencil", run: () => rename(item) },
    { label: "Move", icon: "move", run: () => move(items) },
    menu && one && view?.kind !== "files" && { label: "Show in folder", icon: "folder", run: () => showFolder(item) },
    one && item.kind === "files" && { label: "Details and versions", icon: "info", run: () => showDetails(item) },
    menu && null,
    { label: "Delete", icon: "trash", danger: true, run: () => trash(items) },
  ];
  const kept = actions.filter((action) => action !== false);
  return kept[0] ? kept : kept.slice(1); // No line at the top.
};

// ---------------------------------------------------------------- The viewer

const viewer = $("viewer");
let viewing = null; // { files, index }
let textRequest = null;

const openFile = (item) => {
  // Browsers show PDFs best in a tab of their own.
  if (item.type === "application/pdf" && item.canPreview) {
    window.open(fileAddress(item, "preview"), "_blank", "noopener");
    return;
  }
  const files = view ? view.items.filter((other) => other.kind === "files" && other.type !== "application/pdf") : [item];
  viewing = { files, index: Math.max(0, files.findIndex((other) => other.id === item.id)) };
  drawViewer();
  if (!viewer.open) viewer.showModal();
};

const cannotShow = (title, text, item) => el("div", { className: "viewer-none" }, icon(kindOf(item)), el("h3", { textContent: title }), el("p", { textContent: text }),
  el("a", { className: "button button-primary", href: fileAddress(item, "download"), download: "" }, icon("download"), el("span", { textContent: "Download" })));

const viewerContent = (item) => {
  const address = fileAddress(item, "preview");
  if (!item.canPreview) return cannotShow("No preview for this kind of file", "You can download it and open it on your device.", item);
  const [main] = item.type.split("/");
  const broken = (node) => { node.addEventListener("error", () => node.replaceWith(cannotShow("This file couldn't be shown", "It may be damaged, or the connection was lost.", item)), { once: true }); return node; };
  if (main === "image") return broken(el("img", { src: address, alt: item.name }));
  if (main === "video") return broken(el("video", { src: address, controls: true, autoplay: true, playsInline: true }));
  if (main === "audio") return el("div", { className: "viewer-audio" }, icon("audio"), broken(el("audio", { src: address, controls: true, autoplay: true })));
  const text = el("pre", { tabIndex: 0, textContent: item.size ? "Loading…" : "This file is empty." });
  if (!item.size) return text;
  textRequest = new AbortController();
  fetch(address, { headers: item.size > TEXT_LIMIT ? { Range: `bytes=0-${TEXT_LIMIT - 1}` } : {}, signal: textRequest.signal }).then(async (response) => {
    if (!response.ok) throw new Error((await response.json()).message);
    text.textContent = await response.text();
    if (item.size > TEXT_LIMIT) text.before(el("p", { className: "viewer-note", textContent: `This is the first ${formatBytes(TEXT_LIMIT)} of ${formatBytes(item.size)}. Download the file to see the rest.` }));
  }).catch((error) => { if (error.name !== "AbortError") text.replaceWith(cannotShow("This file couldn't be shown", error.message, item)); });
  return text;
};

const drawViewer = () => {
  textRequest?.abort();
  const { files, index } = viewing;
  const item = files[index];
  const close = iconButton("Close", "close");
  close.addEventListener("click", () => viewer.close());
  const step = (label, name, by) => {
    const node = iconButton(label, name, { className: `viewer-${name}`, disabled: !files[index + by] });
    node.addEventListener("click", () => stepViewer(by));
    return node;
  };
  viewer.replaceChildren(
    el("header", {}, el("div", {}, el("h2", { id: "viewer-name", textContent: item.name, title: item.name }),
      el("span", { textContent: `${formatBytes(item.size)}${files.length > 1 ? ` · ${index + 1} of ${files.length}` : ""}` })),
    el("a", { className: "icon-button", href: fileAddress(item, "download"), download: "", title: "Download", ariaLabel: "Download" }, icon("download")), close),
    el("div", { className: "viewer-body" }, viewerContent(item)), ...(files.length > 1 ? [step("Previous", "left", -1), step("Next", "right", 1)] : []));
};
const stepViewer = (by) => {
  if (!viewing?.files[viewing.index + by]) return;
  viewing.index += by;
  drawViewer();
};
viewer.addEventListener("keydown", (event) => {
  if (event.target.closest("video, audio, pre")) return;
  if (event.key === "ArrowLeft") stepViewer(-1);
  if (event.key === "ArrowRight") stepViewer(1);
});
viewer.addEventListener("click", (event) => { if (event.target.classList.contains("viewer-body")) viewer.close(); });
viewer.addEventListener("close", () => {
  textRequest?.abort();
  viewer.replaceChildren(); // Also stops any sound.
  viewing = null;
});

// ---------------------------------------------------------------- Clicks and keys

const itemAt = (event) => {
  const node = event.target.closest?.(".items .item");
  return node ? [node, nodes.get(node)] : [];
};

$("view").addEventListener("click", (event) => {
  const [, item] = itemAt(event);
  if (!item) return;
  const control = event.target.closest("[data-item]");
  const does = control?.dataset.item;
  if (event.target.closest(".item-check")) return void toggle(item, event);
  const opener = event.target.closest(".item-open");
  const selecting = view && (event.shiftKey || event.ctrlKey || event.metaKey || (view.chosen.size && matchMedia("(pointer: coarse)").matches));
  if (view && (!control || does === "open") && (selecting || !opener)) {
    event.preventDefault();
    return void toggle(item, event);
  }
  if (does === "open") return void openFile(item);
  if (does === "star") return void attempt(() => setStar([item], !item.starred));
  if (does === "restore") return void attempt(() => restore([item]));
  if (does === "purge") return void attempt(() => purge([item]));
  if (does === "menu") openMenu(actionsFor([item], true), { opener: control });
  return undefined;
});

$("view").addEventListener("contextmenu", (event) => {
  const [, item] = itemAt(event);
  if (!item || event.shiftKey) return; // Shift keeps the browser's own menu within reach.
  event.preventDefault();
  const many = view?.chosen.has(item.id) && view.chosen.size > 1;
  if (view && !many && view.chosen.size) choose([item]);
  openMenu(actionsFor(many ? chosenItems() : [item], true), { x: event.clientX, y: event.clientY });
});

document.addEventListener("keydown", (event) => {
  if (!view?.items.length || event.defaultPrevented || document.querySelector("dialog[open]") || event.target.closest("input:not([type=checkbox]), textarea, select")) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    choose(view.items);
  } else if (event.key === "Escape" && view.chosen.size) choose([]);
  else if (event.key === "Delete" && view.chosen.size) attempt(() => (view.kind === "trash" ? purge(chosenItems()) : trash(chosenItems())));
});
