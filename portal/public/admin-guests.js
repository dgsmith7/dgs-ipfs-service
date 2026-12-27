(() => {
  const status = document.getElementById("admin-guests-status");
  const list = document.getElementById("admin-guests");
  const more = document.getElementById("admin-guests-more");
  const refresh = document.getElementById("admin-guests-refresh");
  let cursor = null;

  function line(label, value) {
    const item = document.createElement("p");
    const heading = document.createElement("strong");
    heading.textContent = `${label}: `;
    item.append(heading, document.createTextNode(value));
    return item;
  }

  function megabytes(bytes) {
    const whole = Math.floor(bytes / 1000000);
    const fraction = String(bytes % 1000000).padStart(6, "0").replace(/0+$/, "");
    return `${whole}${fraction ? `.${fraction}` : ""}`;
  }

  function quotaBytes(value) {
    const match = /^(\d{1,10})(?:\.(\d{1,6}))?$/.exec(value.trim());
    if (!match) return null;
    const bytes = BigInt(match[1]) * 1000000n + BigInt((match[2] ?? "").padEnd(6, "0"));
    return bytes > 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
  }

  async function change(path, body) {
    const response = await fetch(path, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      let message = "The change could not be confirmed. Refresh and retry.";
      try {
        const result = await response.json();
        if (typeof result.error === "string") message = result.error;
      } catch {
        // A proxy can return a non-JSON error.
      }
      throw new Error(message);
    }
  }

  function card(guest) {
    const item = document.createElement("article");
    item.className = "guest-item";
    const states = {
      active: "Active", held: "Held",
      holding: "Hold pending — API access may still be active. Retry the hold.",
      reactivating: "Restoration pending — API access may already be active. Retry restoration.",
    };
    item.append(line("Email", guest.email), line("Account", states[guest.status] ?? "Unavailable"));
    if (guest.api) {
      item.append(line("API access", guest.api.status === "active" ? "Active" : "Suspended"));
      item.append(line("Storage", `${megabytes(guest.api.usedBytes)} MB used of ${megabytes(guest.api.capacityBytes)} MB`));
      if ((guest.status === "active" && guest.api.status !== "active") ||
          (guest.status === "held" && guest.api.status !== "disabled") ||
          (["active", "held"].includes(guest.status) && guest.api.accessRevision !== guest.accessRevision)) {
        item.append(line("Warning", "Portal and API access states differ. Resolve the inconsistency before making further changes."));
      }
    } else {
      item.append(line("API", "Unavailable. Access and quota cannot be confirmed."));
    }
    const result = document.createElement("p");
    result.setAttribute("role", "status");
    const pending = ["holding", "reactivating"].includes(guest.status);
    const consistent = guest.api && guest.api.accessRevision === guest.accessRevision &&
      ((guest.status === "active" && guest.api.status === "active") ||
       (guest.status === "held" && guest.api.status === "disabled"));
    if (pending || consistent || (guest.status === "active" && !guest.api)) {
      const action = ["active", "holding"].includes(guest.status) ? "hold" : "restore";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = pending ? (action === "hold" ? "Retry hold" : "Retry restoration") :
        (action === "hold" ? "Hold access" : "Restore access");
      button.addEventListener("click", async () => {
        const explanation = action === "hold" ?
          "Suspend this artist's portal and API access? Their pins will remain." :
          "Restore this artist's access? Their existing API tokens will work again.";
        if (!confirm(explanation)) return;
        button.disabled = true;
        result.textContent = "Updating access...";
        try {
          await change(`/admin/guests/${encodeURIComponent(guest.ownerId)}/access`, { action });
          await load(true);
        } catch (error) {
          result.textContent = `${error.message} Refresh to see whether the change is pending.`;
          button.disabled = false;
        }
      });
      item.append(button);
    }
    if (consistent) {
      const label = document.createElement("label");
      label.textContent = "Guest quota in MB";
      const input = document.createElement("input");
      input.type = "text";
      input.inputMode = "decimal";
      input.value = megabytes(guest.api.capacityBytes);
      label.append(input);
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Update quota";
      button.addEventListener("click", async () => {
        const capacityBytes = quotaBytes(input.value);
        if (capacityBytes === null) {
          result.textContent = "Enter a positive MB amount with up to six decimal places.";
          return;
        }
        if (!confirm(`Set this artist's quota to ${megabytes(capacityBytes)} MB? Existing pins will not be removed.`)) return;
        button.disabled = true;
        try {
          await change(`/admin/guests/${encodeURIComponent(guest.ownerId)}/quota`, {
            expectedBytes: guest.api.capacityBytes, capacityBytes,
          });
          await load(true);
        } catch (error) {
          result.textContent = error.message;
          button.disabled = false;
        }
      });
      item.append(label, button);
    }
    item.append(result);
    return item;
  }

  async function load(reset = false) {
    more.disabled = true;
    refresh.disabled = true;
    status.textContent = "Checking artist accounts...";
    try {
      const query = !reset && cursor ? `?before=${encodeURIComponent(cursor)}` : "";
      const response = await fetch(`/admin/guests${query}`, { cache: "no-store" });
      if (response.status === 401) throw new Error("Your session has expired. Sign in again.");
      if (!response.ok) throw new Error("Artist accounts are unavailable or not configured.");
      const data = await response.json();
      if (reset) list.replaceChildren();
      for (const guest of data.results) list.append(card(guest));
      cursor = data.next;
      more.hidden = !cursor;
      status.textContent = list.children.length ? `${list.children.length} artist account(s) shown.` : "No registered artists yet.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      more.disabled = false;
      refresh.disabled = false;
    }
  }
  more.addEventListener("click", () => load());
  refresh.addEventListener("click", () => load(true));
  load(true);
})();
