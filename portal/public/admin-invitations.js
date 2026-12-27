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
      if (request.approval) {
        draft.disabled = true;
        save.disabled = true;
      }
      const approvalStatus = document.createElement("p");
      approvalStatus.setAttribute("role", "status");
      const statuses = {
        ready: "Approved. The invitation has not been sent.",
        sending: "Sending or interrupted; the invitation may have been sent. Do not retry.",
        accepted: "Invitation accepted by the mail server; delivery is not guaranteed.",
        uncertain: "Delivery could not be confirmed; the invitation may have been sent. Do not retry.",
        issue_failed: "No invitation was sent; issuance could not be completed.",
        cancelling: "Cancellation is incomplete. Retry cancellation before taking other action.",
        cancelled: "Invitation cancelled. The artist must submit a new request.",
      };
      approvalStatus.textContent = request.approval ?
        (statuses[request.approval.deliveryStatus] ?? "Approval status unavailable.") :
        (data.deliveryEnabled ? "Not approved." : "Invitation approval and sending are not enabled.");
      if (request.approval?.deliveryStatus === "issue_failed" && request.approval.deliveryError === "email_in_use") {
        approvalStatus.textContent = "No invitation was sent; this email already has an account or invitation.";
      }
      card.append(approvalStatus);
      if (data.deliveryEnabled && !request.approval) {
        const approve = document.createElement("button");
        approve.type = "button";
        approve.textContent = "Approve request";
        approve.addEventListener("click", async () => {
          if (draft.value !== savedMessage) {
            draftStatus.textContent = "Save your message before approving.";
            return;
          }
          if (!confirm(`Approve the request from ${request.email} with the saved message? No invitation will be sent yet.`)) return;
          approve.disabled = true;
          try {
            const response = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}/approve`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ email: request.email, message: savedMessage }),
            });
            if (!response.ok) throw new Error("Approval not confirmed");
            approvalStatus.textContent = statuses.ready;
            draft.disabled = true;
            save.disabled = true;
            approve.hidden = true;
            send.hidden = false;
          } catch {
            approvalStatus.textContent = "Approval could not be confirmed. Refresh the inbox before taking action.";
          }
        });
        card.append(approve);
      }
      const send = document.createElement("button");
      send.type = "button";
      send.textContent = "Send invitation";
      send.hidden = !data.deliveryEnabled || (request.approval?.deliveryStatus !== "ready");
      send.addEventListener("click", async () => {
        if (!confirm(`Send the approved invitation to ${request.email}?`)) return;
        send.disabled = true;
        approvalStatus.textContent = "Sending invitation...";
        try {
          const response = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}/send`, { method: "POST" });
          if (!response.ok) {
            const result = await response.json();
            approvalStatus.textContent = result.error || "Delivery could not be confirmed. Refresh the inbox.";
            return;
          }
          approvalStatus.textContent = statuses.accepted;
        } catch {
          approvalStatus.textContent = "Delivery could not be confirmed. Refresh the inbox before taking action.";
        }
      });
      card.append(send);
      if (data.deliveryEnabled && request.approval && request.approval.deliveryStatus !== "cancelled") {
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.textContent = request.approval.deliveryStatus === "cancelling" ? "Retry cancellation" : "Cancel invitation";
        cancel.addEventListener("click", async () => {
          if (!confirm("Cancel this unused invitation? The artist will need a new request and approval. Active accounts and pins will not be removed.")) return;
          cancel.disabled = true;
          approvalStatus.textContent = "Cancelling invitation...";
          try {
            const response = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}/cancel`, { method: "POST" });
            if (!response.ok) {
              const result = await response.json();
              approvalStatus.textContent = result.error || "Cancellation could not be confirmed. Refresh and retry.";
              return;
            }
            approvalStatus.textContent = statuses.cancelled;
            send.hidden = true;
            cancel.hidden = true;
          } catch {
            approvalStatus.textContent = "Cancellation could not be confirmed. Refresh and retry.";
          } finally {
            cancel.disabled = false;
          }
        });
        card.append(cancel);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Delete request";
      remove.addEventListener("click", async () => {
        if (!confirm("Permanently delete this request and its draft? This does not revoke an invitation or account.")) return;
        if ([...unsavedDrafts].some((item) => item !== draft) &&
            !confirm("Other drafts have unsaved changes. Discard them and refresh the inbox?")) return;
        remove.disabled = true;
        try {
          const deletion = await fetch(`/admin/invitation-requests/${encodeURIComponent(request.id)}`, { method: "DELETE" });
          if (!deletion.ok) {
            const result = await deletion.json();
            inboxStatus.textContent = result.error || "Could not delete the request.";
            remove.disabled = false;
            return;
          }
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
