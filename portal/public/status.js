async function updateStatus() {
  const status = document.getElementById("status");
  try {
    const response = await fetch("/status", { cache: "no-store" });
    const data = await response.json();
    const ready = response.ok && data.status === "ready";
    status.dataset.state = ready ? "ready" : "unavailable";
    status.textContent = ready ? "Pinning service online" : "Pinning service unavailable";
  } catch {
    status.dataset.state = "unavailable";
    status.textContent = "Unable to check service status.";
  }
}

updateStatus();
