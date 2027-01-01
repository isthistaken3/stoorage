/* Account page: signing in, signing up and passkeys. The Worker (auth.ts) checks everything again. */
const views = [...document.querySelectorAll("[data-view]")];
const statusBox = document.getElementById("account-status");
const passkeyList = document.getElementById("passkeys");
const canUsePasskeys = Boolean(window.PublicKeyCredential?.parseCreationOptionsFromJSON);

let methods = {};
let signedInUser = null;
// Kept only in this page's memory while a code is being entered.
let pending = { email: "", password: "" };

const MESSAGES = {
  INVALID_PASSWORD: "Your current password isn't right.",
  INVALID_EMAIL_OR_PASSWORD: "That email and password don't match.",
  FAILED_TO_CREATE_SESSION: "This account can't sign in right now.",
  INVALID_OTP: "That code isn't right. Please check it and try again.",
  OTP_EXPIRED: "That code has expired. Please ask for a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Please ask for a new one.",
  SIGN_UP_MISMATCH: "Those details don't match a new account. If you've signed up before, try signing in or resetting your password.",
  SESSION_NOT_FRESH: "For your security, please sign out and in again before doing that.",
  account_not_linked: "That email already has an account. Sign in the way you did before, then connect the other account from this page.",
  access_denied: "Sign-in was canceled.",
  state_mismatch: "That sign-in took too long or was started in another browser. Please try again.",
  email_not_verified: "That account's email address isn't confirmed. Please confirm it with the provider first.",
  email_not_found: "That account doesn't have an email address, so it can't be used here.",
  account_already_linked_to_different_user: "That account is already connected to a different Kivero Storage account.",
  unable_to_create_session: "This account can't sign in right now.",
};

const showMessage = (message = "", tone = "error") => {
  statusBox.textContent = message;
  statusBox.dataset.tone = tone;
  statusBox.hidden = !message;
  if (message) statusBox.scrollIntoView({ block: "nearest" });
};

const show = (name) => {
  for (const view of views) view.hidden = view.dataset.view !== name;
  for (const place of document.querySelectorAll("[data-email]")) place.textContent = pending.email;
  document.querySelector(`[data-view="${name}"] input`)?.focus();
};

/** Calls the sign-in service. Throws an Error whose message can be shown to the visitor. */
const api = async (path, body) => {
  let response;
  let result;
  try {
    response = await fetch(`/api/auth${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    result = await response.json();
  } catch {
    throw new Error("We couldn't reach Kivero Storage. Please check your connection and try again.");
  }
  if (response.ok) return result;
  const message = response.status === 429 && !result?.code
    ? "Too many attempts. Please wait a minute and try again."
    : MESSAGES[result?.code] || result?.message || "Something went wrong. Please try again.";
  throw Object.assign(new Error(message), { code: result?.code });
};

const formatBytes = (bytes) => `${Number((bytes / 1e9).toFixed(2))} GB`;

const showPasskeys = async () => {
  const passkeys = await api("/passkey/list-user-passkeys");
  passkeyList.replaceChildren(...passkeys.map((passkey) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    const added = passkey.createdAt ? `, added ${new Date(passkey.createdAt).toLocaleDateString()}` : "";
    label.textContent = `${passkey.name || "Passkey"}${added}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.dataset.action = "remove-passkey";
    remove.dataset.id = passkey.id;
    item.append(label, remove);
    return item;
  }));
  return passkeys.length;
};

/** Shows the account if someone is signed in, or the sign-in form if not. */
const refresh = async () => {
  const session = await api("/get-session");
  signedInUser = session?.user ?? null;
  if (!signedInUser) {
    show(methods.email || methods.google || methods.microsoft ? "sign-in" : "closed");
    return;
  }
  const user = signedInUser;
  document.querySelector('[data-user="name"]').textContent = user.name;
  document.querySelector('[data-user="email"]').textContent = user.email;
  document.querySelector('[data-user="storage"]').textContent = formatBytes(user.storageLimitBytes);
  show("account");
  const [accounts, passkeyCount] = await Promise.all([api("/list-accounts"), showPasskeys()]);
  document.getElementById("one-way-in").hidden = accounts.length + Math.min(passkeyCount, 1) > 1;

  // Passwords and confirming an email both need email to be set up.
  const hasPassword = accounts.some((account) => account.providerId === "credential");
  document.getElementById("confirm-email").hidden = !methods.email || user.emailVerified;
  document.getElementById("password-section").hidden = !methods.email || !(hasPassword || user.emailVerified);
  document.getElementById("change-password").hidden = !hasPassword;
  document.getElementById("set-password").hidden = hasPassword;
  for (const provider of ["google", "microsoft"]) {
    const button = document.querySelector(`[data-action="link-${provider}"]`);
    const connected = accounts.some((account) => account.providerId === provider);
    button.hidden = !methods[provider] && !connected;
    button.disabled = connected;
    const name = provider === "google" ? "Google" : "Microsoft";
    button.querySelector("span").textContent = connected ? `${name} is connected` : `Connect ${name}`;
  }
};

const goToProvider = async (path, provider) => {
  const { url } = await api(path, { provider, callbackURL: "/account", errorCallbackURL: "/account" });
  location.assign(url);
};

const checkConfirmation = ({ password, confirm }) => {
  if (password !== confirm) throw new Error("The two passwords don't match. Please type them again.");
};

const requestReset = async (email) => {
  await api("/email-otp/request-password-reset", { email });
  pending = { email, password: "" };
  show("reset");
};

const SUBMIT = {
  "sign-in": async ({ email, password }) => {
    try {
      await api("/sign-in/email", { email, password });
    } catch (error) {
      if (error.code !== "EMAIL_NOT_VERIFIED") throw error;
      pending = { email, password };
      await api("/email-otp/send-verification-otp", { email, type: "email-verification" });
      show("verify");
      return;
    }
    await refresh();
  },
  "sign-up": async ({ name, email, password, confirm }) => {
    checkConfirmation({ password, confirm });
    await api("/sign-up/email", { name, email, password });
    pending = { email, password };
    show("verify");
  },
  verify: async ({ otp }) => {
    await api("/email-otp/verify-email", { ...pending, otp });
    pending = { email: "", password: "" };
    await refresh();
  },
  forgot: ({ email }) => requestReset(email),
  "change-password": async ({ currentPassword, password, confirm }) => {
    checkConfirmation({ password, confirm });
    await api("/change-password", { currentPassword, newPassword: password, revokeOtherSessions: true });
    document.getElementById("change-password").open = false;
    showMessage("Your password has been changed, and your other devices have been signed out.", "info");
  },
  reset: async ({ otp, password, confirm }) => {
    checkConfirmation({ password, confirm });
    await api("/email-otp/reset-password", { email: pending.email, otp, password });
    pending = { email: "", password: "" };
    signedInUser = null;
    show("sign-in");
    showMessage("Your password has been changed. You can sign in with it now.", "info");
  },
};

const ACTIONS = {
  google: () => goToProvider("/sign-in/social", "google"),
  microsoft: () => goToProvider("/sign-in/social", "microsoft"),
  "link-google": () => goToProvider("/link-social", "google"),
  "link-microsoft": () => goToProvider("/link-social", "microsoft"),
  passkey: async () => {
    const options = await api("/passkey/generate-authenticate-options");
    const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
    await api("/passkey/verify-authentication", { response: credential.toJSON() });
    await refresh();
  },
  "add-passkey": async () => {
    const options = await api("/passkey/generate-register-options");
    const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
    await api("/passkey/verify-registration", { response: credential.toJSON() });
    await refresh();
    showMessage("Passkey added. You can use it next time you sign in.", "info");
  },
  "set-password": () => requestReset(signedInUser.email),
  "confirm-email": async () => {
    pending = { email: signedInUser.email, password: "" };
    await api("/email-otp/send-verification-otp", { email: pending.email, type: "email-verification" });
    show("verify");
  },
  "remove-passkey": async ({ id }) => {
    if (!confirm("Remove this passkey? You won't be able to sign in with it anymore.")) return;
    await api("/passkey/delete-passkey", { id });
    await refresh();
  },
  resend: async () => {
    await api("/email-otp/send-verification-otp", { email: pending.email, type: "email-verification" });
    showMessage("If that address is waiting to be confirmed, a new code is on its way.", "info");
  },
  "sign-out": async () => {
    await api("/sign-out", {});
    await refresh();
  },
  "sign-out-others": async () => {
    await api("/revoke-other-sessions", {});
    showMessage("Your other devices have been signed out.", "info");
  },
};

/** Runs one task with its button turned off, and shows anything that goes wrong. */
const run = async (button, task) => {
  if (button?.disabled) return;
  showMessage();
  if (button) button.disabled = true;
  try {
    await task();
  } catch (error) {
    // Browsers report NotAllowedError when someone closes the passkey window.
    showMessage(
      error.name === "NotAllowedError" ? "The passkey request was canceled or timed out."
        : error.name === "InvalidStateError" ? "This device already has a passkey for your account."
          : error.message,
    );
  } finally {
    if (button) button.disabled = false;
  }
};

for (const form of document.querySelectorAll("form[data-view], form[data-form]")) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    run(form.querySelector('[type="submit"]'), async () => {
      await SUBMIT[form.dataset.view ?? form.dataset.form](data);
      form.reset();
    });
  });
}

document.querySelector(".account-layout").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button?.dataset.show) {
    showMessage();
    show(button.dataset.show === "sign-in" && signedInUser ? "account" : button.dataset.show);
  } else if (button?.dataset.action) {
    run(button, () => ACTIONS[button.dataset.action](button.dataset));
  }
});

run(null, async () => {
  try {
    methods = await (await fetch("/api/auth-methods")).json();
  } catch {
    throw new Error("Sign-in isn't available right now. Please try again in a few minutes.");
  }
  for (const element of document.querySelectorAll("[data-needs]")) {
    element.hidden = !(element.dataset.needs === "passkey" ? canUsePasskeys : methods[element.dataset.needs]);
  }
  await refresh();

  // Google and Microsoft send people back here with ?error= if something went wrong.
  const problem = new URLSearchParams(location.search).get("error");
  if (problem) {
    showMessage(MESSAGES[problem] || "That sign-in didn't work. Please try again.");
    history.replaceState(null, "", "/account");
  }
});
