document.getElementById("logout").addEventListener("click", async (event) => {
  event.currentTarget.disabled = true;
  try {
    const response = await fetch("/auth/logout", { method: "POST" });
    if (response.ok) {
      location.assign("/");
      return;
    }
    document.getElementById("logout-result").textContent = "Unable to sign out. Try again.";
  } catch {
    document.getElementById("logout-result").textContent = "Unable to contact the service.";
  }
  event.currentTarget.disabled = false;
});
