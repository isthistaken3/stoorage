/* Files page. The Worker (storage.ts) checks every request again, including sizes and limits. */
const $ = (id) => document.getElementById(id);
const statusBox = $("files-status");
const dialog = $("dialog");

let folder = null; // The open folder's ID; null is the top level.
let inTrash = false;
let shown = 0;
let serviceFull = false;

// ---------------------------------------------------------------- Helpers

const UNITS = ["bytes", "KB", "MB", "GB"];
/** Decimal units, matching the 2,000,000,000-byte allowance. */
const formatBytes = (bytes) => {
  const step = bytes < 1000 ? 0 : Math.min(3, Math.floor(Math.log10(bytes) / 3));
  return `${Number((bytes / 1000 ** step).toFixed(step === 3 ? 2 : step && 1))} ${UNITS[step]}`;
};
const formatDate = (text) => (text ? new Date(text).toLocaleDateString(undefined, { dateStyle: "medium" }) : "never");
const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

const element = (tag, properties = {}, ...children) => {
  const { dataset, ...rest } = properties;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, dataset);
  node.append(...children);
  return node;
};

const showMessage = (message = "", tone = "error") => {
  statusBox.textContent = message;
  statusBox.dataset.tone = tone;
  statusBox.hidden = !message;
  if (message) statusBox.scrollIntoView({ block: "nearest" });
};

/** Calls the file API. Throws an Error whose message can be shown to the visitor. */
const api = async (method, path, body) => {
  let response;
  let result;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    result = await response.json();
  } catch {
    throw Object.assign(new Error("We couldn't reach Stoorage. Please check your connection and try again."), { status: 0 });
  }
  if (response.ok) return result;
  if (response.status === 401) showClosed("Please sign in to see your files.");
  const { message, ...details } = result;
  throw Object.assign(new Error(message || "Something went wrong. Please try again."), { ...details, status: response.status });
};

const showClosed = (message) => {
  $("closed-text").textContent = message;
  $("closed").hidden = false;
  $("files").hidden = true;
};

let lastQuestion = Promise.resolve();
/** Shows a question once any earlier one is answered. Resolves to the chosen button's value, or "" if it was closed. */
const ask = (question) => {
  lastQuestion = lastQuestion.then(() => showQuestion(question));
  return lastQuestion;
};

const showQuestion = ({ title, text = "", body = [], buttons, all = false }) => new Promise((resolve) => {
  $("dialog-title").textContent = title;
  $("dialog-text").textContent = text;
  $("dialog-body").replaceChildren(...body);
  $("dialog-all").hidden = !all;
  $("dialog-all").querySelector("input").checked = false;
  $("dialog-buttons").replaceChildren(...buttons.map(([label, value, main]) =>
    element("button", { type: "submit", value, textContent: label, className: `button ${main ? "button-primary" : "button-plain"}`, formNoValidate: !main })));
  // The main button comes first, because Enter presses the first one.
  dialog.returnValue = "";
  dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
  dialog.showModal();
  const input = dialog.querySelector(".field input");
  if (!input) return;
  const dot = input.value.lastIndexOf(".");
  input.focus();
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
});

const askName = async (title, button, current = "") => {
  const input = element("input", { type: "text", value: current, maxLength: 255, required: true, autocomplete: "off" });
  input.setAttribute("aria-label", "Name");
  const answer = await ask({ title, body: [element("div", { className: "field" }, input)], buttons: [[button, "yes", true], ["Cancel", ""]] });
  return answer === "yes" ? input.value : null;
};

const confirmForever = async (title, text) =>
  (await ask({ title, text: `${text} This can't be undone.`, buttons: [["Delete forever", "yes", true], ["Cancel", ""]] })) === "yes";

// ---------------------------------------------------------------- Space, notices and administration

const refreshUsage = async () => {
  const usage = await api("GET", "storage");
  serviceFull = usage.serviceFull;
  $("service-full").hidden = !serviceFull;
  $("usage").hidden = false;
  $("usage-bar").value = usage.limit ? Math.min(1, usage.used / usage.limit) : 1;
  $("usage-text").textContent = `${formatBytes(usage.used)} of ${formatBytes(usage.limit)} used`;
  const notices = usage.notices.filter((notice) => notice.type !== "storage_full");
  $("notices").hidden = !notices.length;
  $("notices").replaceChildren(...notices.map((notice) =>
    element("li", {}, element("strong", { textContent: notice.title }), ` ${notice.body ?? ""}`)));
  if (notices.length) {
    $("notices").append(element("li", {}, element("button", { type: "button", className: "link-button", textContent: "Mark as read", dataset: { action: "read-notices" } })));
  }
  $("admin").hidden = !usage.admin;
  return usage;
};

/** Space is given back a moment after something is deleted or canceled, so look again shortly. */
const refreshUsageSoon = () => {
  for (const delay of [1500, 5000]) setTimeout(() => refreshUsage().catch(() => {}), delay);
};

const showAdmin = async () => {
  const { totals, users } = await api("GET", "admin/storage");
  const total = totals.used_bytes + totals.reserved_bytes + totals.unaccounted_bytes;
  $("admin-totals").textContent = `${total.toLocaleString()} of ${totals.limit_bytes.toLocaleString()} bytes: files ${formatBytes(totals.used_bytes)}, ` +
    `uploads in progress ${formatBytes(totals.reserved_bytes)}, backups and anything unexplained ${formatBytes(totals.unaccounted_bytes)}.`;
  const { check } = totals;
  $("admin-check").textContent = `Last check: ${totals.checked_at ? new Date(totals.checked_at).toLocaleString() : "not yet"}` +
    `${check ? ` (${check.missingFiles} missing, ${check.unknownFiles} unexplained)` : ""}. Last backup: ${totals.backed_up_at ? new Date(totals.backed_up_at).toLocaleString() : "not yet"}.`;
  for (const name of ["warning", "urgent", "limit"]) $("admin-limits").elements[name].value = totals[`${name}_bytes`] / 1e9;
  $("admin-users").replaceChildren(...users.map((user) => {
    const input = element("input", { type: "number", min: 0, max: 9.5, step: "any", required: true, value: user.limit / 1e9 });
    input.setAttribute("aria-label", `Allowance in GB for ${user.email}`);
    const form = element("form", { className: "files-allowance", dataset: { user: user.id } }, input, " GB ", element("button", { type: "submit", className: "link-button", textContent: "Save" }));
    return element("li", {}, element("span", { className: "files-name", textContent: user.email }), element("span", { className: "files-meta", textContent: `${formatBytes(user.used)}, ${user.files} files` }), form);
  }));
};

const saveForm = async (form) => {
  const bytes = (input) => Math.round(Number(input.value) * 1e9);
  if (form.id === "admin-limits") {
    const { warning, urgent, limit } = form.elements;
    await api("PATCH", "admin/storage", { warningBytes: bytes(warning), urgentBytes: bytes(urgent), limitBytes: bytes(limit) });
  } else {
    await api("PATCH", `admin/users/${form.dataset.user}`, { limitBytes: bytes(form.querySelector("input")) });
  }
  showMessage("Saved.", "ok");
  await showAdmin();
};

// ---------------------------------------------------------------- Listing

const actionButton = (label, action, item, kind) =>
  element("button", { type: "button", textContent: label, dataset: { action, id: item.id, kind, name: item.name } });

const actionMenu = (item, ...actions) => {
  const summary = element("summary", { textContent: "Options" });
  summary.setAttribute("aria-label", `Options for ${item.name}`);
  return element("details", { className: "files-menu" }, summary, element("div", {}, ...actions));
};

const folderRow = (item) => element("li", {},
  element("button", { type: "button", className: "files-name", textContent: item.name, dataset: { action: "open", id: item.id, type: "folder" } }),
  element("span", { className: "files-meta", textContent: "Folder" }),
  actionMenu(item, actionButton("Rename", "rename", item, "folders"), actionButton("Move", "move", item, "folders"), actionButton("Delete", "delete", item, "folders")));

const fileRow = (item) => {
  const address = `/api/files/${item.id}`;
  const name = item.canPreview
    ? element("a", { className: "files-name", href: `${address}/preview`, target: "_blank", rel: "noopener", textContent: item.name })
    : element("a", { className: "files-name", href: `${address}/download`, download: "", textContent: item.name });
  return element("li", {}, name,
    element("span", { className: "files-meta", textContent: `${formatBytes(item.size)}, ${formatDate(item.modifiedAt)}` }),
    actionMenu(item, element("a", { href: `${address}/download`, download: "", textContent: "Download" }), actionButton("Rename", "rename", item, "files"),
      actionButton("Move", "move", item, "files"), Object.assign(actionButton("Details and versions", "details", item, "files"), { item }), actionButton("Delete", "delete", item, "files")));
};

const trashRow = (kind) => (item) => element("li", {},
  element("span", { className: "files-name", textContent: item.name, dataset: { type: kind === "folders" ? "folder" : "file" } }),
  element("span", { className: "files-meta", textContent: `${kind === "folders" ? `Folder, ${item.files} files, ` : ""}${formatBytes(item.size)}, deleted ${formatDate(item.deletedAt)}` }),
  actionMenu(item, actionButton("Restore", "restore", item, kind), actionButton("Delete forever", "delete-forever", item, kind)));

const showPath = (path) => {
  const places = [{ id: "", name: "Your files" }, ...path];
  $("path").replaceChildren(...places.map((place, index) => index === places.length - 1
    ? element("span", { textContent: place.name, ariaCurrent: "page" })
    : element("button", { type: "button", textContent: place.name, dataset: { action: "open", id: place.id } })));
};

const refresh = async (offset = 0) => {
  $("tools").hidden = inTrash;
  $("trash-tools").hidden = !inTrash;
  $("path").hidden = inTrash;
  $("title").textContent = inTrash ? "Recycle bin" : "Your files";
  if (inTrash) {
    const { folders, files, keptForDays } = await api("GET", "trash");
    $("list").replaceChildren(...folders.map(trashRow("folders")), ...files.map(trashRow("files")));
    $("more").hidden = true;
    $("note").textContent = folders.length + files.length
      ? `Things here are deleted forever after ${keptForDays} days. Until then, they count towards your allowance.` : "The recycle bin is empty.";
    return;
  }
  const result = await api("GET", `files?folder=${folder ?? ""}&offset=${offset}`);
  showPath(result.path);
  const rows = result.files.map(fileRow);
  if (offset) $("list").append(...rows);
  else $("list").replaceChildren(...result.folders.map(folderRow), ...rows);
  shown = offset + rows.length;
  $("more").hidden = !result.more;
  $("note").textContent = $("list").childElementCount ? "" : "Nothing here yet. Upload something, or drop files onto this page.";
};

const openFolder = async (id) => {
  folder = id || null;
  history.pushState(null, "", folder ? `/files?folder=${folder}` : "/files");
  await refresh();
};

// ---------------------------------------------------------------- Uploading

const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 3;
const RETRY_AFTER = [1, 3, 10, 30, 60, 60]; // Seconds. Long enough for a dropped connection to come back.
const queue = [];
const uploads = new Set();
let running = 0;
let sameForAll = "";
let asking = Promise.resolve();
// Turned off if this browser can't reach Backblaze, in which case parts go through Stoorage.
let direct = true;

class Canceled extends Error {}

/** Sends data with progress. Status 0 means the connection failed. */
const send = (upload, url, data, onProgress) => new Promise((resolve, reject) => {
  if (upload.canceled) return reject(new Canceled());
  const request = new XMLHttpRequest();
  const done = () => {
    upload.requests.delete(request);
    onProgress(0);
    if (upload.canceled) return reject(new Canceled());
    let result = {};
    try {
      result = JSON.parse(request.responseText);
    } catch {
      // Backblaze replies with nothing, or XML.
    }
    resolve({ ...result, status: request.status });
  };
  request.open("PUT", url);
  request.upload.onprogress = (event) => onProgress(event.loaded);
  request.onloadend = done;
  upload.requests.add(request);
  // Without a type, so the browser doesn't add a header that Backblaze hasn't approved.
  request.send(data.slice(0, data.size, ""));
});

/** Repeats something that failed for a reason that may pass. */
const persist = async (upload, action) => {
  for (let attempt = 0; ; attempt++) {
    if (upload.canceled) throw new Canceled();
    try {
      return await action();
    } catch (error) {
      const passing = error.status === 0 || error.status === 429 || error.status >= 500 || error.code === "still_sending";
      const final = ["service_full", "user_full", "too_many_files", "not_ready"].includes(error.code);
      if (error instanceof Canceled || !passing || final || attempt >= RETRY_AFTER.length) throw error;
      showProgress(upload, "Waiting to try again");
      await wait(RETRY_AFTER[attempt]);
    }
  }
};

const failure = (result) => Object.assign(new Error(result.message || "The connection was lost."), { status: result.status, code: result.code });

const showProgress = (upload, text) => {
  let sent = upload.finished;
  for (const amount of upload.sending.values()) sent += amount;
  const share = upload.file.size ? Math.min(1, sent / upload.file.size) : 0;
  upload.bar.value = share;
  upload.label.textContent = text ?? `${Math.floor(share * 100)}% of ${formatBytes(upload.file.size)}`;
};

const chooseForTaken = (name) => {
  // One question at a time, even when several uploads need an answer.
  const answer = asking.then(async () => {
    if (sameForAll) return sameForAll;
    const choice = await ask({
      title: "That name is taken", text: `"${name}" is already in this folder. If you replace it, the old version is kept for 30 days.`,
      buttons: [["Replace", "replace", true], ["Keep both", "rename"], ["Skip", ""]], all: queue.length > 0 || running > 1,
    });
    if ($("dialog-all").querySelector("input").checked) sameForAll = choice || "skip";
    return choice || "skip";
  });
  asking = answer.catch(() => {});
  return answer;
};

const beginUpload = async (upload) => {
  const { file } = upload;
  const details = { name: file.name, size: file.size, type: file.type, folderId: upload.folder, modifiedAt: file.lastModified };
  const unfinished = upload.batch.unfinished.find((item) => item.partSize && item.name === file.name && item.size === file.size &&
    item.folderId === upload.folder && Date.parse(item.modifiedAt) === file.lastModified && ![...uploads].some((other) => other.id === item.id));
  if (unfinished) {
    upload.id = unfinished.id;
    const state = await persist(upload, () => api("GET", `uploads/${unfinished.id}`));
    if (state.status === "pending" && state.partSize) return state;
  }
  upload.id = crypto.randomUUID();
  const start = (ifExists) => persist(upload, () => api("POST", "uploads", { ...details, id: upload.id, ifExists }));
  try {
    return await start();
  } catch (error) {
    if (error.code !== "name_taken") throw error;
    showProgress(upload, "Waiting for your answer");
    const choice = await chooseForTaken(file.name);
    if (choice === "skip") {
      upload.id = null; // Nothing was reserved.
      throw new Canceled();
    }
    return start(choice);
  }
};

const sendParts = async (upload, info, wanted) => {
  const { file } = upload;
  const links = {};
  const left = [...wanted];
  const piece = (part) => file.slice((part - 1) * info.partSize, Math.min(part * info.partSize, file.size), "");
  const progress = (part) => (amount) => {
    if (amount) upload.sending.set(part, amount);
    else upload.sending.delete(part);
    showProgress(upload);
  };
  const throughStoorage = async (part) => {
    const result = await send(upload, `/api/uploads/${upload.id}/parts/${part}`, piece(part), progress(part));
    if (result.status !== 200) throw failure(result);
  };
  const sendPart = async (part) => {
    if (!direct) return throughStoorage(part);
    if (!links[part]) {
      const next = [part, ...left.filter((other) => !links[other])].slice(0, PARTS_AT_ONCE);
      Object.assign(links, (await api("POST", `uploads/${upload.id}/parts`, { parts: next })).links);
    }
    const link = links[part];
    delete links[part]; // A second try gets a new link, in case this one was too old.
    const result = await send(upload, link, piece(part), progress(part));
    if (result.status === 200) return undefined;
    if (result.status !== 0) throw failure({ status: result.status === 403 ? 503 : result.status });
    // Either the connection dropped or Backblaze doesn't allow this website yet (see backblaze-setup.md).
    await throughStoorage(part);
    direct = false;
    return undefined;
  };
  const worker = async () => {
    while (left.length) {
      const part = left.shift();
      await persist(upload, () => sendPart(part));
      upload.finished += piece(part).size;
      showProgress(upload);
    }
  };
  await Promise.all(Array.from({ length: PARTS_AT_ONCE }, worker));
};

const runUpload = async (upload) => {
  showProgress(upload, "Starting");
  const info = await beginUpload(upload);
  upload.inParts = Boolean(info.partSize);
  if (upload.canceled) throw new Canceled();
  if (info.status === "completed") return;
  if (!info.partSize) {
    await persist(upload, async () => {
      const result = await send(upload, `/api/uploads/${upload.id}/content`, upload.file, (amount) => {
        upload.sending.set(0, amount);
        showProgress(upload);
      });
      if (result.status !== 200) throw failure(result);
    });
    return;
  }
  const arrived = new Set(info.arrived);
  let wanted = Array.from({ length: info.parts }, (_, index) => index + 1).filter((part) => !arrived.has(part));
  const sizeOf = (part) => Math.min(info.partSize, upload.file.size - (part - 1) * info.partSize);
  for (let round = 0; ; round++) {
    upload.finished = upload.file.size - wanted.reduce((sum, part) => sum + sizeOf(part), 0);
    await sendParts(upload, info, wanted);
    showProgress(upload, "Finishing");
    try {
      await persist(upload, () => api("POST", `uploads/${upload.id}/complete`, {}));
      return;
    } catch (error) {
      if (error.code !== "parts_missing" || round >= 2) throw error;
      wanted = error.missing;
    }
  }
};

const nextUpload = async () => {
  if (running >= FILES_AT_ONCE || !queue.length) return;
  const upload = queue.shift();
  running++;
  nextUpload();
  try {
    await runUpload(upload);
    upload.bar.value = 1;
    upload.label.textContent = "Done";
  } catch (error) {
    if (!(error instanceof Canceled)) {
      upload.label.textContent = error.message;
      upload.row.dataset.tone = "error";
      if (error.code === "service_full") {
        // Nothing else will fit either, so don't send dozens of requests to find that out.
        for (const other of queue.splice(0)) finishRow(other, error.message);
      }
    } else {
      upload.label.textContent = "Canceled";
    }
    for (const request of upload.requests) request.abort();
    // A failed big upload stays open for two hours, so choosing the file again carries on from there.
    if (upload.id && (upload.canceled || !upload.inParts)) api("DELETE", `uploads/${upload.id}`).catch(() => {});
  } finally {
    running--;
    finishRow(upload);
    if (!running && !queue.length) {
      sameForAll = "";
      refreshUsage().catch(() => {});
    }
    if (upload.folder === folder && !inTrash && !queue.length) refresh().catch(() => {});
    nextUpload();
  }
};

const finishRow = (upload, message) => {
  uploads.delete(upload);
  upload.cancel.hidden = true;
  if (message) upload.label.textContent = message;
};

const cancelUpload = (upload) => {
  upload.canceled = true;
  for (const request of upload.requests) request.abort();
  const waiting = queue.indexOf(upload);
  if (waiting >= 0) {
    queue.splice(waiting, 1);
    finishRow(upload, "Canceled");
  }
  refreshUsageSoon();
};

/** Adds files to the queue. `items` are { file, path }, where path lists the folders it was in. */
const addFiles = async (items) => {
  if (!items.length || inTrash) return;
  if (serviceFull) return showMessage("New uploads are paused, because Stoorage as a whole has run out of room.");
  showMessage();
  const target = folder;
  const batch = { unfinished: (await api("GET", "uploads")).uploads };
  const folders = new Map([["", target]]);
  for (const { path } of items) {
    let key = "";
    for (const name of path) {
      const parent = folders.get(key);
      key += `/${name}`;
      if (!folders.has(key)) folders.set(key, (await api("POST", "folders", { name, folderId: parent, reuse: true })).id);
    }
  }
  $("uploads").hidden = false;
  for (const { file, path } of items) {
    const upload = {
      file, batch, folder: folders.get(path.map((name) => `/${name}`).join("")), id: null, canceled: false, requests: new Set(), finished: 0, sending: new Map(),
      bar: element("progress", { max: 1, value: 0, ariaLabel: `Uploading ${file.name}` }), label: element("span", { className: "files-meta", textContent: "Waiting" }),
      cancel: element("button", { type: "button", className: "link-button", textContent: "Cancel", ariaLabel: `Cancel ${file.name}` }),
    };
    upload.cancel.addEventListener("click", () => cancelUpload(upload));
    upload.row = element("li", {}, element("span", { className: "files-name", textContent: file.name }), upload.bar, upload.label, upload.cancel);
    $("upload-list").append(upload.row);
    uploads.add(upload);
    queue.push(upload);
  }
  if (folders.size > 1) await refresh();
  for (let index = 0; index < FILES_AT_ONCE; index++) nextUpload();
};

/** Reads dropped files, including everything inside dropped folders. */
const readDropped = async (transfer) => {
  const entries = [...transfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  const found = [];
  const read = async (entry, path) => {
    if (entry.isFile) {
      found.push({ file: await new Promise((resolve, reject) => entry.file(resolve, reject)), path });
      return;
    }
    const reader = entry.createReader();
    for (;;) {
      const inside = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!inside.length) return;
      for (const child of inside) await read(child, [...path, entry.name]);
    }
  };
  for (const entry of entries) await read(entry, []);
  return found;
};

const showUnfinished = async () => {
  const { uploads: unfinished } = await api("GET", "uploads");
  if (unfinished.length) {
    const names = unfinished.slice(0, 5).map((item) => item.name).join(", ");
    showMessage(`Some uploads didn't finish: ${names}${unfinished.length > 5 ? " and more" : ""}. Choose the same files again to carry on. Otherwise they're cleared after 2 hours.`, "ok");
  }
};

// ---------------------------------------------------------------- Buttons

const chooseFolder = async ({ id, kind, name }) => {
  let place = null;
  const list = element("ul", { className: "files-list" });
  const where = element("p", { className: "files-note" });
  const open = async (next) => {
    const { path, folders } = await api("GET", `files?folder=${next ?? ""}`);
    place = next;
    where.textContent = ["Your files", ...path.map((item) => item.name)].join(" / ");
    const up = next ? [{ id: path.at(-2)?.id ?? null, name: "↑ Up one level" }] : [];
    list.replaceChildren(...[...up, ...folders.filter((item) => kind !== "folders" || item.id !== id)].map((item) => {
      const button = element("button", { type: "button", className: "files-name", textContent: item.name });
      button.addEventListener("click", () => open(item.id).catch((error) => { where.textContent = error.message; }));
      return element("li", {}, button);
    }));
  };
  await open(folder);
  const answer = await ask({ title: `Move "${name}"`, body: [where, list], buttons: [["Move here", "yes", true], ["Cancel", ""]] });
  return answer === "yes" ? { folderId: place } : null;
};

const showDetails = async (item) => {
  const { versions, keptForDays } = await api("GET", `files/${item.id}/versions`);
  const facts = [["Size", `${item.size.toLocaleString()} bytes`], ["Uploaded", formatDate(item.uploadedAt)], ["Last changed", formatDate(item.modifiedAt)],
    ["Last opened", formatDate(item.lastAccessedAt)], ["Downloads", item.downloads], ["Previews", item.previews]];
  const list = element("ul", { className: "files-list" }, ...versions.map((version) => element("li", {},
    element("span", { className: "files-name", textContent: version.current ? "Current version" : new Date(version.uploadedAt).toLocaleString() }),
    element("span", { className: "files-meta", textContent: formatBytes(version.size) }),
    ...(version.current ? [] : [element("span", { className: "files-links" },
      element("a", { href: `/api/files/${item.id}/download?version=${version.id}`, download: "", textContent: "Download" }),
      element("button", { type: "submit", formNoValidate: true, value: `restore ${version.id}`, className: "link-button", textContent: "Restore" }),
      element("button", { type: "submit", formNoValidate: true, value: `delete ${version.id}`, className: "link-button", textContent: "Delete forever" }))]))));
  const answer = await ask({
    title: item.name, text: versions.length > 1 ? `Older versions are kept for ${keptForDays} days and count towards your allowance.` : "",
    body: [element("dl", { className: "account-details" }, ...facts.map(([label, value]) => element("div", {}, element("dt", { textContent: label }), element("dd", { textContent: value })))), list],
    buttons: [["Close", "", true]],
  });
  const [choice, version] = answer.split(" ");
  if (choice === "restore") await api("POST", `files/${item.id}/versions/${version}/restore`, {});
  if (choice === "delete" && await confirmForever("Delete this version forever?", `The current version of "${item.name}" stays.`)) {
    await api("DELETE", `files/${item.id}/versions/${version}`, { confirm: true });
    refreshUsageSoon();
  }
};

const ACTIONS = {
  "choose-files": () => $("pick-files").click(),
  "choose-folder": () => $("pick-folder").click(),
  "clear-uploads": () => {
    for (const row of [...$("upload-list").children]) if (![...uploads].some((upload) => upload.row === row)) row.remove();
    $("uploads").hidden = !$("upload-list").childElementCount;
  },
  "read-notices": async () => { await api("POST", "notifications/read", {}); await refreshUsage(); },
  "check-now": async () => { await api("POST", "admin/check", {}); showMessage("Checking. This can take a minute.", "ok"); setTimeout(() => showAdmin().catch(() => {}), 5000); },
  more: () => refresh(shown),
  open: ({ id }) => openFolder(id),
  "open-trash": () => { inTrash = true; return refresh(); },
  "close-trash": () => { inTrash = false; return refresh(); },
  "new-folder": async () => {
    const name = await askName("New folder", "Create");
    if (name === null) return;
    await api("POST", "folders", { name, folderId: folder });
    await refresh();
  },
  rename: async ({ id, kind, name }) => {
    const next = await askName("Rename", "Rename", name);
    if (next === null || next === name) return;
    await api("PATCH", `${kind}/${id}`, { name: next });
    await refresh();
  },
  move: async (item) => {
    const target = await chooseFolder(item);
    if (!target) return;
    await api("PATCH", `${item.kind}/${item.id}`, target);
    await refresh();
  },
  details: async (_, button) => { await showDetails(button.item); await refresh(); },
  delete: async ({ id, kind, name }) => {
    await api("DELETE", `${kind}/${id}`);
    await refresh();
    showMessage(`"${name}" is in the recycle bin.`, "ok");
  },
  restore: async ({ id, kind }) => {
    const { name } = await api("POST", `trash/${kind}/${id}/restore`, {});
    await refresh();
    showMessage(`"${name}" is back in your files.`, "ok");
  },
  "delete-forever": async ({ id, kind, name }) => {
    if (!await confirmForever("Delete forever?", `"${name}"${kind === "folders" ? " and everything in it" : ""} will be deleted.`)) return;
    await api("DELETE", `trash/${kind}/${id}`, { confirm: true });
    await refresh();
    refreshUsageSoon();
  },
  "empty-trash": async () => {
    if (!await confirmForever("Empty the recycle bin?", "Everything in it will be deleted.")) return;
    await api("DELETE", "trash", { confirm: true });
    await refresh();
    refreshUsageSoon();
  },
};

const attempt = async (action) => {
  try {
    await action();
  } catch (error) {
    showMessage(error.message);
  }
};

document.addEventListener("click", (event) => {
  const menu = event.target.closest(".files-menu");
  for (const other of document.querySelectorAll(".files-menu[open]")) if (other !== menu || !event.target.closest("summary")) other.open = false;
  const button = event.target.closest("[data-action]");
  if (!button) return;
  showMessage();
  attempt(() => ACTIONS[button.dataset.action](button.dataset, button));
});

document.addEventListener("keydown", (event) => {
  const menu = event.key === "Escape" && document.querySelector(".files-menu[open]");
  if (!menu) return;
  menu.open = false;
  menu.querySelector("summary").focus();
});

$("admin").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(() => saveForm(event.target));
});
$("admin").addEventListener("toggle", () => { if ($("admin").open) attempt(showAdmin); });

for (const id of ["pick-files", "pick-folder"]) {
  $(id).addEventListener("change", () => {
    const items = [...$(id).files].map((file) => ({ file, path: file.webkitRelativePath ? file.webkitRelativePath.split("/").slice(0, -1) : [] }));
    $(id).value = "";
    attempt(() => addFiles(items));
  });
}

let dragDepth = 0;
const dragging = (event) => !$("files").hidden && !inTrash && event.dataTransfer?.types.includes("Files");
const setDragging = (on) => { $("drop-zone").classList.toggle("is-dropping", on); };
document.addEventListener("dragenter", (event) => { if (dragging(event)) { dragDepth++; setDragging(true); } });
document.addEventListener("dragleave", (event) => { if (dragging(event) && --dragDepth <= 0) { dragDepth = 0; setDragging(false); } });
document.addEventListener("dragover", (event) => { if (dragging(event)) event.preventDefault(); });
document.addEventListener("drop", (event) => {
  if (!dragging(event)) return;
  event.preventDefault();
  dragDepth = 0;
  setDragging(false);
  attempt(async () => addFiles(await readDropped(event.dataTransfer)));
});

window.addEventListener("beforeunload", (event) => { if (uploads.size) event.preventDefault(); });
window.addEventListener("popstate", () => {
  inTrash = false;
  folder = new URLSearchParams(location.search).get("folder");
  attempt(refresh);
});

attempt(async () => {
  folder = new URLSearchParams(location.search).get("folder");
  // Also keeps the sign-in from running out while someone is using it.
  const session = await fetch("/api/auth/get-session").then((response) => response.json()).catch(() => null);
  if (!session?.user) return showClosed("Please sign in to see your files.");
  const usage = await refreshUsage();
  if (!usage.configured) return showClosed("File storage isn't open yet. Please come back soon.");
  $("files").hidden = false;
  if (usage.checking) showMessage("Stoorage is checking how much space is left. Uploads will work in a minute.", "ok");
  await refresh().catch(async (error) => {
    if (error.code !== "folder_not_found") throw error;
    await openFolder(null);
    showMessage(error.message);
  });
  return usage.checking ? undefined : showUnfinished();
});
