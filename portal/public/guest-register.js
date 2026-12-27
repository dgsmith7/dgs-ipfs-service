const invitation = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const form = document.getElementById("guest-register-form");
const result = document.getElementById("guest-register-result");
if (!/^[A-Za-z0-9_-]{43}$/.test(invitation)) {
  form.hidden = true;
  result.textContent = "This invitation link is invalid. Open the link from your invitation email.";
}
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = document.getElementById("guest-password").value;
  if (password !== document.getElementById("guest-confirm").value) {
    result.textContent = "Passwords do not match.";
    return;
  }
  const button = form.querySelector("button");
  button.disabled = true;
  result.textContent = "Creating your account...";
  try {
    const response = await fetch("/guest/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invitation, password }),
    });
    if (response.status === 201) {
      location.assign("/guest-login.html?registered=1");
      return;
    }
    if (response.status === 400) {
      result.textContent = "The invitation or password was not accepted. If you already registered, try signing in; otherwise contact Smitty.";
    } else if (response.status === 409) {
      result.textContent = "An account already uses this email. Contact Smitty for help.";
    } else {
      result.textContent = "Registration is unavailable. Please retry on this page with the same password.";
    }
  } catch {
    result.textContent = "Unable to contact the service. Please retry on this page with the same password.";
  } finally {
    button.disabled = false;
  }
});
