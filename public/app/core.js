/* Shared helpers for the file browser: requests, formatting, dialogs, menus and messages. */
export const $ = (id) => document.getElementById(id);

export const el = (tag, properties = {}, ...children) => {
  const { dataset, aria, ...rest } = properties;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, dataset);
  for (const [name, value] of Object.entries(aria ?? {})) node.setAttribute(`aria-${name}`, value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return node;
};

const SVG = "http://www.w3.org/2000/svg";
export const icon = (name) => {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
};

export const button = (label, iconName, properties = {}) =>
  el("button", { type: "button", ...properties, className: properties.className ?? "button button-plain" }, iconName && icon(iconName), el("span", { textContent: label }));
export const iconButton = (label, iconName, properties = {}) =>
  el("button", { type: "button", title: label, ...properties, className: `icon-button ${properties.className ?? ""}`, aria: { label, ...properties.aria } }, icon(iconName));

/** Remembers small preferences in this browser. */
export const preference = (name, fallback) => {
  try {
    return localStorage.getItem(`kivero-${name}`) ?? fallback;
  } catch {
    return fallback;
  }
};
export const savePreference = (name, value) => {
  try {
    localStorage.setItem(`kivero-${name}`, value);
  } catch {
    // Storage is blocked: it still applies until the page is closed.
  }
};

// ---------------------------------------------------------------- Formatting

const UNITS = ["bytes", "KB", "MB", "GB"];
/** Decimal units, matching the 2,000,000,000-byte allowance. */
export const formatBytes = (bytes) => {
  if (bytes === 1) return "1 byte";
  const step = bytes < 1000 ? 0 : Math.min(3, Math.floor(Math.log10(bytes) / 3));
  return `${Number((bytes / 1000 ** step).toFixed(step === 3 ? 2 : step && 1))} ${UNITS[step]}`;
};
export const formatExact = (text) => (text ? new Date(text).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Never");

const ago = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
/** "5 minutes ago", "yesterday", or the date once it's more than a week old. */
export const formatDate = (text) => {
  if (!text) return "Never";
  const date = new Date(text);
  const minutes = Math.round((date - Date.now()) / 60000);
  if (minutes > 0) return date.toLocaleDateString(undefined, { dateStyle: "medium" });
  if (minutes > -1) return "Just now";
  if (minutes > -60) return ago.format(minutes, "minute");
  const days = Math.round((new Date(date).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return ago.format(Math.round(minutes / 60), "hour");
  if (days > -7) return ago.format(days, "day");
  return date.toLocaleDateString(undefined, { dateStyle: "medium" });
};
export const formatTime = (seconds) => {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s left`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min left`;
  return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min left`;
};
export const plural = (count, one, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

// ---------------------------------------------------------------- Requests

let onSignedOut = () => {};
export const whenSignedOut = (action) => { onSignedOut = action; };

/** Calls the file API. Throws an Error whose message can be shown to the visitor. */
export const api = async (method, path, body) => {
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
  } catch (error) {
    throw Object.assign(new Error("Storage couldn't be reached. Please check your connection and try again."),
      { status: 0, detail: `${error.name}: ${error.message}${response ? ` (status ${response.status})` : ""}` });
  }
  if (response.ok) return result;
  if (response.status === 401) onSignedOut();
  const { message, ...details } = result;
  throw Object.assign(new Error(message || "Something went wrong. Please try again."), { ...details, status: response.status });
};

// ---------------------------------------------------------------- Messages

/** A short message at the bottom of the screen, with an optional button such as Undo. */
export const toast = (message, { tone = "ok", action, label } = {}) => {
  const box = el("div", { className: "toast", dataset: { tone } }, icon({ error: "alert", info: "info" }[tone] ?? "check"), el("p", { textContent: message }));
  if (tone === "error") box.setAttribute("role", "alert");
  let timer;
  const close = () => { clearTimeout(timer); box.remove(); };
  if (action) {
    const main = el("button", { type: "button", className: "link-button", textContent: label });
    main.addEventListener("click", () => { close(); attempt(action); });
    box.append(main);
  }
  const dismiss = iconButton("Dismiss", "close");
  dismiss.addEventListener("click", close);
  box.append(dismiss);
  $("toasts").append(box);
  while ($("toasts").childElementCount > 3) $("toasts").firstElementChild.remove();
  timer = setTimeout(close, action || tone === "error" ? 9000 : 4500);
};

/** Runs something and shows its error, if it has one. */
export const attempt = async (action) => {
  try {
    return await action();
  } catch (error) {
    if (error.status !== 401) toast(error.message, { tone: "error" });
    return undefined;
  }
};

// ---------------------------------------------------------------- Dialogs

let lastQuestion = Promise.resolve();
/** Shows a question once any earlier one is answered. Resolves to the chosen button's value, or "" if it was closed. */
export const ask = (question) => {
  lastQuestion = lastQuestion.then(() => showQuestion(question));
  return lastQuestion;
};

const showQuestion = ({ title, text = "", body = [], buttons, all = false, wide = false }) => new Promise((resolve) => {
  const dialog = $("dialog");
  dialog.classList.toggle("is-wide", wide);
  $("dialog-title").textContent = title;
  $("dialog-text").textContent = text;
  $("dialog-text").hidden = !text;
  $("dialog-body").replaceChildren(...body);
  $("dialog-all").hidden = !all;
  $("dialog-all").querySelector("input").checked = false;
  // The main button comes first, because Enter presses the first one.
  $("dialog-buttons").replaceChildren(...buttons.map(([label, value, look]) =>
    el("button", { type: "submit", value, textContent: label, className: `button ${look === "danger" ? "button-danger" : look ? "button-primary" : "button-plain"}`, formNoValidate: !look })));
  dialog.returnValue = "";
  dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
  dialog.showModal();
  const input = dialog.querySelector(".field input");
  if (!input) return;
  const dot = input.value.lastIndexOf(".");
  input.focus();
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
});

export const askForAll = () => $("dialog-all").querySelector("input").checked;

export const askName = async (title, action, current = "") => {
  const input = el("input", { type: "text", value: current, maxLength: 255, required: true, autocomplete: "off", aria: { label: "Name" } });
  const answer = await ask({ title, body: [el("div", { className: "field" }, input)], buttons: [[action, "yes", true], ["Cancel", ""]] });
  return answer === "yes" ? input.value : null;
};

export const confirmForever = async (title, text) => {
  // Cancel comes first here, so that pressing Enter by accident deletes nothing.
  const answer = await ask({ title, text: `${text} This can't be undone.`, buttons: [["Cancel", ""], ["Delete forever", "yes", "danger"]] });
  return answer === "yes";
};

// ---------------------------------------------------------------- Menus

let menuOpener = null;

export const closeMenu = (refocus = false) => {
  if ($("popup").hidden) return;
  $("popup").hidden = true;
  menuOpener?.setAttribute("aria-expanded", "false");
  if (refocus) menuOpener?.focus();
  menuOpener = null;
};

/** Opens a menu under a button, or at the pointer. `items` are { label, icon, run } or { label, icon, href }, or null for a line. */
export const openMenu = (items, { opener, x, y }) => {
  closeMenu();
  const popup = $("popup");
  popup.replaceChildren(...items.map((item) => {
    if (!item) return el("hr");
    const node = item.href
      ? el("a", { href: item.href, download: "", tabIndex: -1 }, icon(item.icon), el("span", { textContent: item.label }))
      : el("button", { type: "button", tabIndex: -1 }, icon(item.icon), el("span", { textContent: item.label }));
    node.setAttribute("role", "menuitem");
    if (item.danger) node.dataset.tone = "danger";
    node.addEventListener("click", () => { closeMenu(!item.href); if (item.run) attempt(item.run); });
    return node;
  }));
  popup.hidden = false;
  menuOpener = opener ?? null;
  opener?.setAttribute("aria-expanded", "true");
  const box = opener?.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = popup;
  const left = x ?? box.right - width;
  let top = y ?? box.bottom + 6;
  if (top + height > innerHeight - 8) top = Math.max(8, (y ?? box.top - 6) - height);
  popup.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
  popup.style.top = `${top}px`;
  popup.querySelector("[role]")?.focus();
};

$("popup").addEventListener("keydown", (event) => {
  const choices = [...$("popup").querySelectorAll("[role]")];
  const now = choices.indexOf(document.activeElement);
  const next = { ArrowDown: now + 1, ArrowUp: now - 1, Home: 0, End: -1 }[event.key];
  if (event.key === "Escape" || event.key === "Tab") {
    event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
  } else if (next !== undefined) {
    event.preventDefault();
    choices.at(next % choices.length).focus();
  }
});
document.addEventListener("pointerdown", (event) => { if (!$("popup").contains(event.target) && !menuOpener?.contains(event.target)) closeMenu(); });
window.addEventListener("resize", () => closeMenu());
document.addEventListener("scroll", () => closeMenu(), true);
