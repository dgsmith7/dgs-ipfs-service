const inboxStatus = document.getElementById("invitation-status");
const inboxList = document.getElementById("invitation-list");
const refreshInbox = document.getElementById("refresh-invitations");
const unsavedDrafts = new Set();

function field(label, value) {
  const item = document.createElement("p");
  const title = document.createElement("strong");
  title.textContent = `${label}: `;
  item.append(title, document.createTextNode(value));
  return item;
}

async function loadInvitations() {
  inboxList.replaceChildren();
  unsavedDrafts.clear();
  refreshInbox.disabled = true;
  inboxStatus.textContent = "Checking invitation requests...";
  try {
    const response = await fetch("/admin/invitation-requests", { cache: "no-store" });
    if (response.status === 401) {
      inboxStatus.textContent = "Your session has expired. Sign in again to view requests.";
      return;
    }
    if (!response.ok) throw new Error("Invitation inbox unavailable");
    const data = await response.json();
    for (const request of data.requests) {
      const card = document.createElement("article");
      card.className = "invitation-card";
      card.append(
        field("Name", request.name),
        field("Email", request.email),
        field("Received", new Date(request.created).toLocaleString()),
        field("Message", request.context),
        field("Email alert", request.notification === "sent" ? "Accepted by mail server" :
          request.notification === "pending" ?
            (request.notificationFailedAt ? "Pending; the last attempt failed" : "Pending") : "Status unavailable"),
      );
      const label = document.createElement("label");
      label.textContent = "Personal invitation message draft";
      label.htmlFor = `draft-${request.id}`;
      const draft = document.createElement("textarea");
      draft.id = label.htmlFor;
      draft.maxLength = 2000;
      draft.rows = 4;
      draft.value = request.draftMessage;
      let savedMessage = draft.value;
      draft.addEventListener("input", () => {
        if (draft.value === savedMessage) unsavedDrafts.delete(draft);
        else unsavedDrafts.add(draft);
      });
      const save = document.createElement("button");
      save.type = "button";
      save.textContent = "Save draft";
      const draftStatus = document.createElement("p");
      draftStatus.setAttribute("role", "status");
      save.addEventListener("click", async () => {
        save.disabled = true;
        draft.disabled = true;
        draftStatus.textContent = "Saving draft...";
        try {
          const response = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}/draft`, {
            method: "PUT", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: draft.value }),
          });
          if (!response.ok) throw new Error("Save failed");
          savedMessage = draft.value;
          unsavedDrafts.delete(draft);
          draftStatus.textContent = "Draft saved. No invitation has been sent.";
        } catch {
          draftStatus.textContent = "Could not save the draft. Check your session and try again.";
        } finally {
          save.disabled = false;
          draft.disabled = false;
        }
      });
      card.append(label, draft, save, draftStatus);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Delete request";
      remove.addEventListener("click", async () => {
        if (!confirm("Permanently delete this invitation request and its draft?")) return;
        if ([...unsavedDrafts].some((item) => item !== draft) &&
            !confirm("Other drafts have unsaved changes. Discard them and refresh the inbox?")) return;
        remove.disabled = true;
        try {
          const deletion = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}`, { method: "DELETE" });
          if (!deletion.ok) throw new Error("Deletion failed");
          await loadInvitations();
        } catch {
          inboxStatus.textContent = "Could not delete the request. Refresh the inbox to check its current state.";
          remove.disabled = false;
        }
      });
      card.append(remove);
      inboxList.append(card);
    }
    inboxStatus.textContent = data.requests.length ? `${data.requests.length} request(s) in the inbox.` : "No invitation requests.";
  } catch {
    inboxStatus.textContent = "Invitation requests are unavailable or not configured.";
  } finally {
    refreshInbox.disabled = false;
  }
}

refreshInbox.addEventListener("click", () => {
  if (unsavedDrafts.size && !confirm("Discard unsaved invitation drafts and refresh the inbox?")) return;
  loadInvitations();
});
loadInvitations();
