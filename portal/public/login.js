document.getElementById("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const result = document.getElementById("login-result");
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  result.textContent = "Signing in...";
  try {
    const response = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        password: document.getElementById("password").value,
        factor: document.getElementById("factor").value.trim(),
      }),
    });
    if (response.ok) {
      location.assign("/admin");
      return;
    }
    result.textContent = response.status === 401 ? "Invalid credentials." : "Login is unavailable. Try again later.";
  } catch {
    result.textContent = "Unable to contact the service.";
  } finally {
    button.disabled = false;
  }
});
