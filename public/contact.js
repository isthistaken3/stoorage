/*
 * "Contact via email" links. Each opens the contact page (contact.html) in a new tab, with the details of the
 * problem filled in. The visitor chooses where to write the email there, and nothing is sent until they send it.
 * Loaded with defer, before the other scripts.
 *
 * Plain mailto: links aren't used for this, because they do nothing, or open a blank tab, in a browser that
 * has no email program set.
 *
 * A link in the HTML has data-contact="<subject>", and can have data-message, data-code, data-status and
 * data-reference. One that isn't about a problem can have data-text instead, which is the whole message.
 */
/** The likely cause, from the kind of reply. Status 0 means there was none. */
const causeOf = (status) => {
  if (status === undefined) return "";
  if (status === 0) return "No usable reply came from the server. The connection may have been lost, blocked or timed out.";
  if (status >= 500 && status !== 507) return "The server had a problem, or a service it depends on did.";
  return {
    400: "The server didn't accept the request.", 401: "The login details weren't accepted, or the login has ended.",
    403: "The server refused the request.", 404: "Nothing was found at that address, or it isn't available to this account.",
    409: "It conflicts with something that's already there.", 429: "Too many requests were made in a short time.",
    507: "There isn't enough storage space.",
  }[status] ?? "The server didn't accept the request.";
};

/**
 * The browser and system in plain words, such as "Microsoft Edge 159 on Windows". Browsers also name other browsers
 * in navigator.userAgent, for compatibility (Edge's has Mozilla, Chrome and Safari in it), so the order matters.
 */
const browserName = ({ userAgent, maxTouchPoints, brave } = navigator) => {
  const first = (list) => list.find(([, pattern]) => pattern.test(userAgent));
  const browser = first([
    ["Microsoft Edge", /Edg(?:e|A|iOS)?\/(\d+)/], ["Opera", /(?:OPR|OPT)\/(\d+)/], ["Samsung Internet", /SamsungBrowser\/(\d+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/], [brave ? "Brave" : "Chrome", /(?:Chrome|CriOS)\/(\d+)/], ["Safari", /Version\/(\d+).*Safari/],
  ]);
  const system = first([
    ["Windows", /Windows/], ["Android", /Android/], ["iPhone", /iPhone/], ["iPad", /iPad/],
    // An iPad says it's a Mac, but Macs don't have touchscreens.
    [maxTouchPoints > 1 ? "iPad" : "macOS", /Macintosh/], ["ChromeOS", /CrOS/], ["Linux", /Linux/],
  ]);
  if (!browser && !system) return userAgent;
  return `${browser ? `${browser[0]} ${userAgent.match(browser[1])[1]}` : "Unknown browser"} on ${system?.[0] ?? "an unknown system"}`;
};

/** The subject and text of an email. `problem` can have message, code, status, detail and reference, or just text. */
const contactEmail = (subject, problem = {}) => {
  if (problem.text) return { subject: `Storage: ${subject}`, body: problem.text };
  const { message, code, status, detail, reference } = problem;
  const facts = [
    ["Error", message], ["Likely cause", causeOf(status)], ["Error code", code], ["Status", status || ""], ["Technical detail", detail],
    ["Reference", reference], ["Page", location.origin + location.pathname], ["Time", new Date().toISOString()], ["Browser", browserName()],
  ].filter(([, value]) => value).map(([name, value]) => `${name}: ${String(value).slice(0, 300)}`);
  return { subject: `Storage: ${subject}`, body: ["What were you trying to do?", "", "", "", "-- Details that help find the problem --", ...facts].join("\n") };
};

/** The details go after the #, which browsers never send to a server. */
const contactAddress = (subject, problem) => `/contact#${new URLSearchParams(contactEmail(subject, problem))}`;

/** A link about one particular error. */
const contactLink = (subject, problem, className = "inline-link") => Object.assign(document.createElement("a"),
  { className, textContent: "Contact via email", href: contactAddress(subject, problem), target: "_blank", rel: "noopener" });

// Filled in when it's used, so that the page and time are right. "pointerdown" comes before every kind of mouse click.
for (const type of ["pointerdown", "click"]) {
  document.addEventListener(type, (event) => {
    const link = event.target.closest?.("a[data-contact]");
    if (!link) return;
    const { contact, text, message, code, status, reference } = link.dataset;
    link.href = contactAddress(contact, { text, message, code, reference, status: status === undefined ? undefined : Number(status) });
  }, true);
}
