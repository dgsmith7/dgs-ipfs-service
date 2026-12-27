document.getElementById("invitation-request").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = document.getElementById("request-result");
  const button = form.querySelector("button");
  button.disabled = true;
  result.textContent = "Sending request...";
  try {
    const response = await fetch("/invitation-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: document.getElementById("request-name").value,
        email: document.getElementById("request-email").value,
        context: document.getElementById("request-context").value,
        website: document.getElementById("request-website").value,
      }),
    });
    if (response.status === 201 && (await response.json()).status === "received") {
      form.reset();
      result.textContent = "Your request was saved for review. An email notification will be attempted; this does not guarantee an invitation.";
    } else if (response.status === 429) {
      result.textContent = "Too many requests. Please try again later.";
    } else if (response.status === 400 || response.status === 413) {
      result.textContent = "Please check your information and the stated length limits.";
    } else if (response.status === 503 && (await response.json()).code === "not_enabled") {
      result.textContent = "Invitation requests are not enabled yet.";
    } else {
      result.textContent = "We could not confirm your request was saved. Please contact the owner before submitting it again.";
    }
  } catch {
    result.textContent = "We could not confirm your request was saved. Please contact the owner before submitting it again.";
  } finally {
    button.disabled = false;
  }
});
