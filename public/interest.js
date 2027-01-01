/* Early-access form. The Worker (index.ts) checks everything again before saving. */
const form = document.getElementById("interest-form");
const submitButton = form.querySelector('button[type="submit"]');
const submitLabel = submitButton.textContent;
const formStatus = document.getElementById("form-status");
const formDone = document.getElementById("form-done");
const fields = [...form.querySelectorAll("[data-field]")];

const REQUIRED_MESSAGES = {
  name: "Please enter your name.",
  email: "Please enter your email address.",
  intended_use: "Please choose what you'd mainly use Kivero Storage for.",
  storage_needed: "Please choose roughly how much storage you'd need.",
};

const setFieldError = (field, message = "") => {
  const error = field.querySelector(".field-error");
  error.textContent = message;
  error.hidden = !message;
  field.classList.toggle("has-error", Boolean(message));
  for (const input of field.querySelectorAll("input, select, textarea")) {
    input.setAttribute("aria-invalid", String(Boolean(message)));
  }
};

const showStatus = (message = "", tone = "error") => {
  formStatus.textContent = message;
  formStatus.dataset.tone = tone;
  formStatus.hidden = !message;
};

const checkForm = (data) => {
  const errors = {};
  for (const [name, message] of Object.entries(REQUIRED_MESSAGES)) {
    if (!data[name]?.trim()) errors[name] = message;
  }
  if (!errors.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email.trim())) {
    errors.email = "Please enter a valid email address, like name@example.com.";
  }
  return errors;
};

/** Shows each message beside its question and moves to the first one. */
const showErrors = (errors) => {
  for (const field of fields) setFieldError(field, errors[field.dataset.field]);
  form.querySelector(".has-error :is(input, select, textarea)")?.focus();
};

const setSending = (sending) => {
  submitButton.disabled = sending;
  submitButton.textContent = sending ? "Sending…" : submitLabel;
};

const sendForm = async (data) => {
  let response;
  let result;
  try {
    response = await fetch(form.action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(20000),
    });
    result = await response.json();
  } catch {
    // No connection, a timeout, or a reply that isn't from the sign-up endpoint.
    showStatus("We couldn't confirm that your answers were saved. Please check your connection and try again. It's safe to resubmit: the same email address can't be added twice.");
    return;
  }

  // Only the Worker's explicit confirmation of a saved row counts as success.
  if (response.status === 201 && result?.ok === true) {
    form.hidden = true;
    formDone.hidden = false;
    formDone.focus({ preventScroll: true });
    formDone.scrollIntoView({ block: "center" });
    return;
  }

  showStatus(
    result?.message || "Something went wrong and your answers weren't saved. Please try again.",
    result?.code === "already_registered" ? "info" : "error",
  );
  if (result?.errors) showErrors(result.errors);
};

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitButton.disabled) return; // Already sending.

  const data = Object.fromEntries(new FormData(form));
  const errors = checkForm(data);
  showStatus();
  showErrors(errors);
  if (Object.keys(errors).length) return;

  setSending(true);
  await sendForm(data);
  setSending(false);
});

// Clear a question's error as soon as it's being fixed.
form.addEventListener("input", (event) => {
  const field = event.target.closest(".has-error");
  if (field) setFieldError(field);
});

form.noValidate = true; // Use the messages above instead of the browser's pop-ups.
submitButton.disabled = false;
