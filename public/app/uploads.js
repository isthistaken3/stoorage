/* Uploads: the queue, sending files in parts, and the panel that shows how they're going. */
import { $, api, ask, askForAll, attempt, button, el, formatBytes, formatTime, icon, iconButton, plural, toast } from "./core.js";

const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 3;
const RETRY_AFTER = [1, 3, 10, 30, 60, 60]; // Seconds. Long enough for a dropped connection to come back.
const SPEED_WINDOW = 5000; // Speed is measured over the last 5 seconds.

const uploads = []; // Everything in the panel, in order.
const queue = [];
let running = 0;
let sameForAll = "";
let asking = Promise.resolve();
// Turned off if this browser can't reach Backblaze, in which case parts go through Kivero Storage.
let direct = true;
let moved = 0; // Bytes that have really left the browser.
let samples = [];
let ticker = 0;
let collapsed = false;

const hooks = { serviceFull: () => false, finished: () => {}, changed: () => {} };
export const setUpUploads = (given) => Object.assign(hooks, given);
const isActive = (upload) => upload.state === "waiting" || upload.state === "active";

class Canceled extends Error {}

// ---------------------------------------------------------------- The panel

const summary = el("div", { className: "uploads-text" }, el("strong"), el("span"));
const totalBar = el("progress", { max: 1, value: 0, aria: { label: "All uploads" } });
const list = el("ul", { className: "uploads-list" });
const collapse = iconButton("Collapse", "down", { aria: { expanded: "true" } });
const closePanel = iconButton("Close", "close");
$("uploads").append(el("header", {}, summary, collapse, closePanel), totalBar, list);

collapse.addEventListener("click", () => {
  collapsed = !collapsed;
  $("uploads").classList.toggle("is-collapsed", collapsed);
  collapse.setAttribute("aria-expanded", String(!collapsed));
  collapse.title = collapsed ? "Expand" : "Collapse";
  collapse.setAttribute("aria-label", collapse.title);
});
closePanel.addEventListener("click", () => {
  uploads.length = 0;
  list.replaceChildren();
  $("uploads").hidden = true;
});

const sentOf = (upload) => {
  if (upload.state === "done") return upload.file.size;
  let sent = upload.finished;
  for (const amount of upload.sending.values()) sent += amount;
  return Math.min(sent, upload.file.size);
};

const showRow = (upload) => {
  const { state, file } = upload;
  const sent = sentOf(upload);
  upload.row.dataset.state = state;
  upload.bar.value = state === "done" ? 1 : file.size ? sent / file.size : 0;
  upload.bar.hidden = !isActive(upload);
  upload.label.textContent = {
    waiting: "Waiting", done: formatBytes(file.size), canceled: "Canceled", failed: upload.problem,
    active: upload.note || `${formatBytes(sent)} of ${formatBytes(file.size)}`,
  }[state];
  upload.mark.replaceChildren(icon({ done: "check", failed: "alert", canceled: "close" }[state] ?? "file"));
  upload.cancel.hidden = !isActive(upload);
  upload.retry.hidden = state !== "failed" && state !== "canceled";
};

const showTotals = () => {
  const counted = uploads.filter((upload) => upload.state !== "canceled" && upload.state !== "failed");
  const active = uploads.filter(isActive);
  const failed = uploads.filter((upload) => upload.state === "failed").length;
  const done = counted.length - active.length;
  const total = counted.reduce((sum, upload) => sum + upload.file.size, 0);
  const sent = counted.reduce((sum, upload) => sum + sentOf(upload), 0);
  const [heading, details] = summary.children;
  closePanel.hidden = active.length > 0;
  totalBar.hidden = !active.length;
  totalBar.value = total ? sent / total : 0;
  if (!active.length) {
    heading.textContent = failed ? `${plural(failed, "upload")} failed` : done ? `${plural(done, "upload")} finished` : "Uploads canceled";
    details.textContent = failed && done ? `${done} finished` : "";
    return;
  }
  heading.textContent = `Uploading ${done + 1} of ${counted.length}`;
  const parts = [`${formatBytes(sent)} of ${formatBytes(total)}`];
  // Only shown once there's enough real progress to measure.
  const [oldest, newest] = [samples[0], samples.at(-1)];
  const speed = samples.length > 2 && newest.moved > oldest.moved ? (newest.moved - oldest.moved) / ((newest.time - oldest.time) / 1000) : 0;
  if (speed) parts.push(`${formatBytes(Math.round(speed))}/s`, formatTime((total - sent) / speed));
  details.textContent = parts.join(" · ");
};

const tick = () => {
  const now = performance.now();
  samples.push({ time: now, moved });
  samples = samples.filter((sample) => now - sample.time <= SPEED_WINDOW);
  for (const upload of uploads) if (upload.state === "active") showRow(upload);
  showTotals();
  if (uploads.some(isActive)) return;
  clearInterval(ticker);
  ticker = 0;
  samples = [];
};

const setState = (upload, state, problem = "") => {
  Object.assign(upload, { state, problem, note: "" });
  showRow(upload);
  showTotals();
};
const setNote = (upload, note) => { upload.note = note; showRow(upload); };

// ---------------------------------------------------------------- Sending

/** Sends data and reports real progress. Status 0 means the connection failed. */
const send = (upload, url, data, slot) => new Promise((resolve, reject) => {
  if (upload.canceled) return reject(new Canceled());
  const request = new XMLHttpRequest();
  let before = 0;
  request.open("PUT", url);
  request.upload.onprogress = ({ loaded }) => {
    upload.note = "";
    moved += Math.max(0, loaded - before);
    before = loaded;
    upload.sending.set(slot, loaded);
  };
  request.onloadend = () => {
    upload.requests.delete(request);
    upload.sending.delete(slot);
    if (upload.canceled) return reject(new Canceled());
    let result = {};
    try {
      result = JSON.parse(request.responseText);
    } catch {
      // Backblaze replies with nothing, or XML.
    }
    return resolve({ ...result, status: request.status });
  };
  upload.requests.add(request);
  // Without a type, so the browser doesn't add a header that Backblaze hasn't approved.
  request.send(data.slice(0, data.size, ""));
  return undefined;
});

const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** Repeats something that failed for a reason that may pass. */
const persist = async (upload, action) => {
  for (let attempts = 0; ; attempts++) {
    if (upload.canceled) throw new Canceled();
    try {
      return await action();
    } catch (error) {
      const passing = error.status === 0 || error.status === 429 || error.status >= 500 || error.code === "still_sending";
      const final = ["service_full", "user_full", "too_many_files", "not_ready"].includes(error.code);
      if (error instanceof Canceled || !passing || final || attempts >= RETRY_AFTER.length) throw error;
      setNote(upload, "Connection problem. Trying again soon");
      await wait(RETRY_AFTER[attempts]);
    }
  }
};

const failure = (result) => Object.assign(new Error(result.message || "The connection was lost."), { status: result.status, code: result.code });

const chooseForTaken = (name) => {
  // One question at a time, even when several uploads need an answer.
  const answer = asking.then(async () => {
    if (sameForAll) return sameForAll;
    const choice = await ask({
      title: "That name is taken", text: `"${name}" is already in this folder. If you replace it, the old version is kept for 30 days.`,
      buttons: [["Replace", "replace", true], ["Keep both", "rename"], ["Skip", ""]], all: queue.length > 0 || running > 1,
    }) || "skip";
    if (askForAll()) sameForAll = choice;
    return choice;
  });
  asking = answer.catch(() => {});
  return answer;
};

const beginUpload = async (upload) => {
  const { file } = upload;
  const details = { name: file.name, size: file.size, type: file.type, folderId: upload.folder, modifiedAt: file.lastModified };
  const unfinished = upload.batch.unfinished.find((item) => item.partSize && item.name === file.name && item.size === file.size &&
    item.folderId === upload.folder && Date.parse(item.modifiedAt) === file.lastModified && !uploads.some((other) => other !== upload && other.id === item.id));
  if (unfinished) {
    upload.id = unfinished.id;
    const state = await persist(upload, () => api("GET", `uploads/${unfinished.id}`));
    if (state.status === "pending" && state.partSize) return state;
  }
  upload.id = crypto.randomUUID();
  const start = () => persist(upload, () => api("POST", "uploads", { ...details, id: upload.id, ifExists: upload.ifExists }));
  try {
    return await start();
  } catch (error) {
    if (error.code !== "name_taken") throw error;
    setNote(upload, "Waiting for your answer");
    const choice = await chooseForTaken(file.name);
    if (choice === "skip") {
      upload.id = null; // Nothing was reserved.
      throw new Canceled();
    }
    upload.ifExists = choice;
    return start();
  }
};

const sendParts = async (upload, info, wanted) => {
  const { file } = upload;
  const links = {};
  const left = [...wanted];
  const piece = (part) => file.slice((part - 1) * info.partSize, Math.min(part * info.partSize, file.size), "");
  const throughWorker = async (part) => {
    const result = await send(upload, `/api/uploads/${upload.id}/parts/${part}`, piece(part), part);
    if (result.status !== 200) throw failure(result);
  };
  const sendPart = async (part) => {
    if (!direct) return throughWorker(part);
    if (!links[part]) {
      const next = [part, ...left.filter((other) => !links[other])].slice(0, PARTS_AT_ONCE);
      Object.assign(links, (await api("POST", `uploads/${upload.id}/parts`, { parts: next })).links);
    }
    const link = links[part];
    delete links[part]; // A second try gets a new link, in case this one was too old.
    const result = await send(upload, link, piece(part), part);
    if (result.status === 200) return undefined;
    if (result.status !== 0) throw failure({ status: result.status === 403 ? 503 : result.status });
    // Either the connection dropped or Backblaze doesn't allow this website yet (see backblaze-setup.md).
    await throughWorker(part);
    direct = false;
    return undefined;
  };
  const worker = async () => {
    while (left.length) {
      const part = left.shift();
      await persist(upload, () => sendPart(part));
      upload.finished += piece(part).size;
    }
  };
  await Promise.all(Array.from({ length: PARTS_AT_ONCE }, worker));
};

const runUpload = async (upload) => {
  setNote(upload, "Starting");
  const info = await beginUpload(upload);
  upload.inParts = Boolean(info.partSize);
  if (upload.canceled) throw new Canceled();
  if (info.status === "completed") return;
  if (!info.partSize) {
    await persist(upload, async () => {
      const result = await send(upload, `/api/uploads/${upload.id}/content`, upload.file, 0);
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
    setNote(upload, "Finishing");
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
  setState(upload, "active");
  try {
    await runUpload(upload);
    setState(upload, "done");
    hooks.finished(upload.folder);
  } catch (error) {
    for (const request of upload.requests) request.abort();
    if (error instanceof Canceled) setState(upload, "canceled");
    else setState(upload, "failed", error.message);
    // Nothing else will fit either, so don't send dozens of requests to find that out.
    if (error.code === "service_full") for (const other of queue.splice(0)) setState(other, "failed", error.message);
    // A failed big upload stays open for two hours, so trying again carries on from there.
    if (upload.id && (upload.canceled || !upload.inParts)) api("DELETE", `uploads/${upload.id}`).catch(() => {});
  } finally {
    running--;
    if (!running && !queue.length) {
      sameForAll = "";
      hooks.changed();
    }
    nextUpload();
  }
};

const startQueue = () => {
  if (!ticker) ticker = setInterval(tick, 500);
  $("uploads").hidden = false;
  showTotals();
  for (let index = 0; index < FILES_AT_ONCE; index++) nextUpload();
};

const cancelUpload = (upload) => {
  upload.canceled = true;
  for (const request of upload.requests) request.abort();
  const waiting = queue.indexOf(upload);
  if (waiting >= 0) queue.splice(waiting, 1);
  setState(upload, "canceled");
  hooks.changed();
};

const retryUpload = async (upload) => {
  if (isActive(upload)) return;
  setState(upload, "waiting");
  try {
    upload.batch = { unfinished: (await api("GET", "uploads")).uploads };
  } catch (error) {
    setState(upload, "failed", error.message);
    return;
  }
  // A canceled one starts from the beginning. A failed one keeps the parts that arrived.
  Object.assign(upload, { canceled: false, finished: 0, requests: new Set(), sending: new Map() });
  queue.push(upload);
  startQueue();
};

const addRow = (upload) => {
  const { file } = upload;
  Object.assign(upload, {
    mark: el("span", { className: "uploads-mark" }), label: el("span", { className: "uploads-label" }),
    bar: el("progress", { max: 1, value: 0, aria: { label: file.name } }),
    cancel: iconButton("Cancel", "close", { aria: { label: `Cancel ${file.name}` } }),
    retry: button("Retry", "restore", { className: "link-button", ariaLabel: `Retry ${file.name}` }),
  });
  upload.cancel.addEventListener("click", () => cancelUpload(upload));
  upload.retry.addEventListener("click", () => retryUpload(upload));
  upload.row = el("li", {}, upload.mark, el("div", { className: "uploads-file" }, el("strong", { textContent: file.name, title: file.name }), upload.label, upload.bar), upload.cancel, upload.retry);
  list.append(upload.row);
  showRow(upload);
};

/** Adds files to the queue. `items` are { file, path }, where path lists the folders it was in. */
export const addFiles = async (items, target) => {
  if (!items.length) return;
  if (hooks.serviceFull()) {
    toast("New uploads are paused, because Kivero Storage as a whole has run out of room.", { tone: "error" });
    return;
  }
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
  for (const { file, path } of items) {
    const upload = {
      file, batch, folder: folders.get(path.map((name) => `/${name}`).join("")), id: null, state: "waiting", note: "", problem: "",
      canceled: false, finished: 0, requests: new Set(), sending: new Map(),
    };
    uploads.push(upload);
    addRow(upload);
    queue.push(upload);
  }
  if (folders.size > 1) hooks.finished(target);
  startQueue();
};

// ---------------------------------------------------------------- Choosing and dropping files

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

/** `target` gives { id, name } for the folder uploads go to, or null when they can't be added. */
export const listenForFiles = (target) => {
  for (const id of ["pick-files", "pick-folder"]) {
    $(id).addEventListener("change", () => {
      const items = [...$(id).files].map((file) => ({ file, path: file.webkitRelativePath ? file.webkitRelativePath.split("/").slice(0, -1) : [] }));
      $(id).value = "";
      attempt(() => addFiles(items, target()?.id ?? null));
    });
  }
  let depth = 0;
  const cover = $("drop-cover");
  const wanted = (event) => event.dataTransfer?.types.includes("Files") && !document.querySelector("dialog[open]") && target();
  const reset = () => { depth = 0; cover.classList.remove("is-shown"); };
  document.addEventListener("dragenter", (event) => {
    const place = wanted(event);
    if (!place) return;
    depth++;
    cover.querySelector("span").textContent = `Drop to upload to ${place.name}`;
    cover.classList.add("is-shown");
  });
  document.addEventListener("dragleave", (event) => { if (wanted(event) && --depth <= 0) reset(); });
  document.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
  document.addEventListener("drop", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault(); // Never lets the browser leave the page to open a dropped file.
    const place = wanted(event);
    reset();
    if (place) attempt(async () => addFiles(await readDropped(event.dataTransfer), place.id));
  });
  window.addEventListener("beforeunload", (event) => { if (uploads.some(isActive)) event.preventDefault(); });
};

/** Uploads that were cut off earlier, for example by closing the page. */
export const showUnfinished = async () => {
  const { uploads: unfinished } = await api("GET", "uploads");
  if (!unfinished.length) return;
  const more = unfinished.length > 3 ? ` and ${unfinished.length - 3} more` : "";
  toast(`Not finished: ${unfinished.slice(0, 3).map((item) => item.name).join(", ")}${more}. Choose the same files again within 2 hours to carry on.`, { tone: "info" });
};
