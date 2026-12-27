const accountStatus = document.getElementById("guest-account-status");
fetch("/guest/me", { cache: "no-store" }).then(async (response) => {
  if (response.status === 401) {
    location.assign("/guest-login.html");
    return;
  }
  if (!response.ok) throw new Error("Account unavailable");
  const account = await response.json();
  accountStatus.textContent = `Signed in as ${account.email}.`;
}).catch(() => { accountStatus.textContent = "Account information is unavailable."; });

document.getElementById("guest-logout").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const result = document.getElementById("guest-logout-result");
  button.disabled = true;
  try {
    const response = await fetch("/guest/logout", { method: "POST" });
    if (!response.ok) throw new Error("Logout unavailable");
    location.assign("/guest-login.html");
  } catch {
    result.textContent = "Could not sign out. Please try again.";
    button.disabled = false;
  }
});
