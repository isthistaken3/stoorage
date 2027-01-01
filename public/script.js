/* Shared behavior for all Kivero Storage pages (loaded with defer). */
const menuButton = document.querySelector(".menu-toggle");

const setMenuOpen = (open) => menuButton.setAttribute("aria-expanded", String(open));

menuButton.addEventListener("click", () => {
  setMenuOpen(menuButton.getAttribute("aria-expanded") !== "true");
});

// Close the menu when a link is followed, so it isn't still open after pressing Back.
document.querySelector(".nav-links").addEventListener("click", (event) => {
  if (event.target.closest("a")) setMenuOpen(false);
});

document.querySelector("[data-year]").textContent = new Date().getFullYear();

// Theme picker. theme.js applies and stores the choice; this runs the menu.
const themePicker = document.querySelector(".theme-picker");
const themeToggle = themePicker.querySelector(".theme-toggle");
const themeMenu = themePicker.querySelector(".theme-menu");

const setThemeMenuOpen = (open) => {
  themeToggle.setAttribute("aria-expanded", String(open));
  themeMenu.hidden = !open;
};

const showThemeChoice = () => {
  const { themeChoice } = document.documentElement.dataset;
  themeToggle.setAttribute("aria-label", `Change theme (current: ${themeChoice})`);
  for (const option of themeMenu.querySelectorAll("[data-theme-option]")) {
    option.setAttribute("aria-pressed", String(option.dataset.themeOption === themeChoice));
  }
};

showThemeChoice();
document.addEventListener("themechange", showThemeChoice);

themeToggle.addEventListener("click", () => setThemeMenuOpen(themeMenu.hidden));

themeMenu.addEventListener("click", (event) => {
  const option = event.target.closest("[data-theme-option]");
  if (!option) return;
  saveTheme(option.dataset.themeOption);
  setThemeMenuOpen(false);
  themeToggle.focus();
});

document.addEventListener("click", (event) => {
  if (!themePicker.contains(event.target)) setThemeMenuOpen(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || themeMenu.hidden) return;
  setThemeMenuOpen(false);
  themeToggle.focus();
});

// Close the "Jump to" menu after choosing a section, clicking elsewhere, or pressing Escape.
const jumpMenu = document.querySelector(".jump");

if (jumpMenu) {
  document.addEventListener("click", (event) => {
    if (!jumpMenu.contains(event.target) || event.target.closest("a")) jumpMenu.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !jumpMenu.open) return;
    jumpMenu.open = false;
    jumpMenu.querySelector("summary").focus();
  });
}

// Scroll to sections with our own animation: browsers skip CSS smooth scrolling
// when the operating system's animation effects are turned off.
const SCROLL_DURATION = 800;
let scrollFrame = 0;

const stopScrolling = () => cancelAnimationFrame(scrollFrame);

const scrollToSection = (section) => {
  stopScrolling();
  const root = document.documentElement;
  const start = window.scrollY;
  const headerSpace = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
  const end = Math.max(0, Math.min(
    start + section.getBoundingClientRect().top - headerSpace,
    root.scrollHeight - window.innerHeight,
  ));
  const startTime = performance.now();

  const step = (now) => {
    const progress = Math.min(Math.max((now - startTime) / SCROLL_DURATION, 0), 1);
    const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (2 - 2 * progress) ** 3 / 2;
    window.scrollTo(0, start + (end - start) * eased);
    if (progress < 1) scrollFrame = requestAnimationFrame(step);
  };

  scrollFrame = requestAnimationFrame(step);
};

document.addEventListener("click", (event) => {
  const link = event.target.closest('a[href^="#"]');
  const section = link && document.getElementById(link.hash.slice(1));
  if (!section || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;

  event.preventDefault();
  if (location.hash !== link.hash) history.pushState(null, "", link.hash);
  // Move keyboard focus along with the view.
  section.tabIndex = -1;
  section.focus({ preventScroll: true });
  scrollToSection(section);
});

// Let visitors take over mid-animation.
for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) {
  window.addEventListener(type, stopScrolling, { passive: true });
}
