/*
 * The account indicator at the top right of every page: "Log in", or "Hi, <name>" with a small menu.
 * Also setUpMenu, which opens and closes the menus in the header. Loaded with defer, before script.js.
 *
 * Who is logged in always comes from the server. This browser only remembers that someone was, never who,
 * so that the next page doesn't show "Log in" for a moment first (see theme.js).
 */
const setUpMenu = (toggle, menu) => {
  const setOpen = (open) => {
    toggle.setAttribute("aria-expanded", String(open));
    menu.hidden = !open;
  };
  const close = () => {
    setOpen(false);
    toggle.focus();
  };
  toggle.addEventListener("click", () => setOpen(menu.hidden));
  document.addEventListener("click", (event) => {
    if (!toggle.contains(event.target) && !menu.contains(event.target)) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) close();
  });
  // Tabbing out of the menu closes it.
  menu.addEventListener("focusout", (event) => {
    if (event.relatedTarget && event.relatedTarget !== toggle && !menu.contains(event.relatedTarget)) setOpen(false);
  });
  return close;
};

/** "Sam Lee" -> "Sam". Empty if there's no usable name. */
const firstNameOf = (user) => {
  const name = typeof user?.name === "string" ? user.name.trim() : "";
  return name.includes("@") ? "" : name.split(/\s+/)[0];
};

const accountNav = (() => {
  const place = document.querySelector("[data-account-nav]");
  const root = document.documentElement;
  let latest = 0; // Goes up with each answer, so that a slow, older one is ignored.

  const remember = (loggedIn) => {
    try {
      if (loggedIn) localStorage.setItem(SESSION_KEY, "yes");
      else localStorage.removeItem(SESSION_KEY);
    } catch {
      // Storage is blocked: the indicator still works, one moment later.
    }
  };

  // Made once, the first time someone is logged in.
  let parts = null;
  const greeting = () => {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "account-toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", "account-menu");
    const label = document.createElement("span");
    toggle.append(label);

    const menu = document.createElement("div");
    menu.className = "theme-menu account-menu";
    menu.id = "account-menu";
    menu.hidden = true;
    const link = (text, href) => Object.assign(document.createElement("a"), { textContent: text, href });
    const logOut = Object.assign(document.createElement("button"), { type: "button" });
    logOut.addEventListener("click", () => leave(logOut));
    menu.append(link("My files", "/files/home"), link("Storage plan", "/billing"), link("Account settings", "/account"), logOut);
    const close = setUpMenu(toggle, menu);
    menu.addEventListener("click", (event) => { if (event.target.closest("a")) close(); });
    return { toggle, label, menu, logOut };
  };

  /** Shows the given user, or "Log in" for null. */
  const show = (user) => {
    latest++;
    remember(Boolean(user));
    root.toggleAttribute("data-logged-in", Boolean(user));
    if (!user) {
      parts?.toggle.remove();
      parts?.menu.remove();
      return;
    }
    parts ??= greeting();
    const name = firstNameOf(user);
    parts.label.textContent = name ? `Hi, ${name}` : "Your account";
    parts.logOut.textContent = "Log out";
    parts.logOut.disabled = false;
    if (!parts.toggle.isConnected) {
      parts.menu.hidden = true;
      parts.toggle.setAttribute("aria-expanded", "false");
      place.append(parts.toggle, parts.menu);
    }
  };

  /** Asks the server. If it can't be reached, "Log in" is shown, and the login page explains the problem. */
  const check = async () => {
    const mine = ++latest;
    try {
      const response = await fetch("/api/auth/get-session", { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`Status ${response.status}`);
      const session = await response.json();
      if (mine === latest) show(session?.user ?? null);
    } catch {
      if (mine === latest && !parts?.toggle.isConnected) root.removeAttribute("data-logged-in");
    }
  };

  const leave = async (button) => {
    button.disabled = true;
    try {
      const response = await fetch("/api/auth/sign-out", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`Status ${response.status}`);
      show(null);
      place.querySelector(".login-link").focus();
      document.dispatchEvent(new Event("loggedout")); // For pages that show more of the account.
    } catch {
      button.disabled = false;
      button.textContent = "Couldn't log out. Try again";
    }
  };

  // The account and file pages ask for themselves, then call accountNav.show.
  if (!("ownSession" in place.dataset)) check();
  // Pressing Back can bring back a page from before someone logged in or out.
  window.addEventListener("pageshow", (event) => { if (event.persisted) check(); });
  // Another tab logged in or out.
  window.addEventListener("storage", (event) => {
    if (event.key !== SESSION_KEY) return;
    check();
    document.dispatchEvent(new Event(event.newValue ? "loggedin" : "loggedout"));
  });
  // The public home page. Someone who logged in meanwhile has their own at the same address (home.ts).
  if (location.pathname === "/") {
    document.addEventListener("loggedin", () => location.reload());
    window.addEventListener("pageshow", (event) => {
      try {
        if (event.persisted && localStorage.getItem(SESSION_KEY)) location.reload();
      } catch {
        // Storage is blocked: reloading the page still works.
      }
    });
  }
  return { show };
})();
