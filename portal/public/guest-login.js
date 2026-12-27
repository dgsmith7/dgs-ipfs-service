document.getElementById("guest-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const result = document.getElementById("guest-login-result");
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  result.textContent = "Signing in...";
  try {
    const response = await fetch("/guest/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: document.getElementById("guest-email").value.trim(),
        password: document.getElementById("guest-password").value,
      }),
    });
    if (response.ok) {
      location.assign("/guest");
      return;
    }
    result.textContent = response.status === 401 ? "Invalid credentials or login unavailable." : "Login is unavailable. Try again later.";
  } catch {
    result.textContent = "Unable to contact the service.";
  } finally {
    button.disabled = false;
  }
});
