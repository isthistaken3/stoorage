/* The contact page: opens the email in the service the visitor chooses. See contact.js. */
const CONTACT_EMAIL = "director.camera.d@gmail.com"; // Also in contact.html and index.ts.
const given = new URLSearchParams(location.hash.slice(1));
const email = given.has("body") ? { subject: given.get("subject") ?? "", body: given.get("body") } : contactEmail("Question");

const query = (names, body) => [CONTACT_EMAIL, email.subject, body].map((value, index) => `${names[index]}=${encodeURIComponent(value)}`).join("&");
const SERVICES = {
  gmail: (body) => `https://mail.google.com/mail/?view=cm&fs=1&${query(["to", "su", "body"], body)}`,
  outlook: (body) => `https://outlook.live.com/mail/0/deeplink/compose?${query(["to", "subject", "body"], body)}`,
  yahoo: (body) => `https://compose.mail.yahoo.com/?${query(["to", "subject", "body"], body)}`,
  app: (body) => `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(email.subject)}&body=${encodeURIComponent(body.replace(/\n/g, "\r\n"))}`,
};

const message = document.getElementById("contact-message");
message.value = email.body;
const update = () => {
  for (const link of document.querySelectorAll("[data-service]")) link.href = SERVICES[link.dataset.service](message.value);
};
message.addEventListener("input", update);
update();

const copied = document.getElementById("contact-copied");
const copy = async (text, done) => {
  try {
    await navigator.clipboard.writeText(text);
    copied.textContent = done;
  } catch {
    copied.textContent = `Copying didn't work. The address is ${CONTACT_EMAIL}`;
  }
};
document.getElementById("copy-address").addEventListener("click", () => copy(CONTACT_EMAIL, "Address copied."));
document.getElementById("copy-message").addEventListener("click", () => copy(message.value, "Message copied."));
