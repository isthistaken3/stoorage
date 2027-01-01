/* Applies the saved theme. Loaded in <head> without defer so the page never flashes the wrong colors. */
const SESSION_KEY = "kivero-logged-in"; // Used by header.js. Only says that someone was logged in, never who.
const THEMES = ["light", "dark", "system"];
const DEFAULT_THEME = "dark";
const THEME_KEY = "kivero-theme";
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

const applyTheme = (saved) => {
  const root = document.documentElement;
  const choice = THEMES.includes(saved) ? saved : DEFAULT_THEME;
  const theme = choice === "system" ? (systemDark.matches ? "dark" : "light") : choice;
  const update = () => setTheme(root, choice, theme);

  // Fade only when the colors really change, never on page load. Older browsers switch instantly.
  if (!root.dataset.theme || root.dataset.theme === theme || !document.startViewTransition) {
    update();
    return;
  }
  // A skipped fade (hidden tab, quick second click) still updates the theme.
  document.startViewTransition(update).ready.catch(() => {});
};

const setTheme = (root, choice, theme) => {
  root.dataset.themeChoice = choice; // What the visitor picked.
  root.dataset.theme = theme; // The colors in use: always light or dark.
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#0f1113" : "#ffffff";
  document.dispatchEvent(new Event("themechange"));
};

const saveTheme = (choice) => {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Storage is blocked: the choice still applies to this page.
  }
  applyTheme(choice);
};

let savedTheme = null;
try {
  savedTheme = localStorage.getItem(THEME_KEY);
  // A first guess, which header.js checks with the server.
  document.documentElement.toggleAttribute("data-logged-in", localStorage.getItem(SESSION_KEY) !== null);
} catch {
  // Storage is blocked: use the default.
}
applyTheme(savedTheme);

// Follow the operating system live, and keep other open tabs in step.
systemDark.addEventListener("change", () => applyTheme(document.documentElement.dataset.themeChoice));
window.addEventListener("storage", (event) => {
  if (event.key === THEME_KEY) applyTheme(event.newValue);
});
