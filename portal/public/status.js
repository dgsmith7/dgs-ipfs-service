async function updateStatus() {
  const status = document.getElementById("status");
  try {
    const response = await fetch("/status", { cache: "no-store" });
    const data = await response.json();
    status.textContent = response.ok && data.status === "ready"
      ? "Pinning service is responding."
      : "Pinning service is currently unavailable.";
  } catch {
    status.textContent = "Unable to check service status.";
  }
}

updateStatus();
