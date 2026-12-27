async function updateNodeIdentity() {
  const nodeId = document.getElementById("node-id");
  try {
    const response = await fetch("/node-identity", { cache: "no-store" });
    const data = await response.json();
    nodeId.textContent = response.ok && typeof data.peerId === "string"
      ? `Peer ID: ${data.peerId}`
      : "Node identity is currently unavailable.";
  } catch {
    nodeId.textContent = "Unable to check node identity.";
  }
}

updateNodeIdentity();
