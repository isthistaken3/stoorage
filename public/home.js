/* Only on the home page of someone who is logged in (home.ts). Loaded with defer. */

// Logged out, here or in another tab: the same address now shows the public page.
document.addEventListener("loggedout", () => location.reload());
// Brought back by the Back button from the browser's memory, so it may be out of date or someone else's.
window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

// Links on other pages lead to sections of the public home page, which aren't on this one.
const moved = { "#pricing": "/billing", "#security": "/support#protection", "#features": "/support", "#about": "/support" }[location.hash];
if (moved) location.replace(moved);
