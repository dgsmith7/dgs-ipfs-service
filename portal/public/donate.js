(() => {
  const element = (id) => document.getElementById(id);
  const status = element("donation-status");

  function showCopyable(method, value) {
    if (!value) return;
    element(`donation-${method}`).textContent = value;
    element(`donation-${method}-empty`).hidden = true;
    element(`donation-${method}-details`).hidden = false;
    if (method === "zelle") element("donation-zelle-copyable").hidden = false;
    if (["bitcoin", "ethereum", "arbitrum"].includes(method)) {
      const qr = element(`donation-${method}-qr`);
      qr.addEventListener("error", () => {
        qr.hidden = true;
        element(`donation-${method}-result`).textContent = "QR code unavailable. Copy the address above instead.";
      });
      qr.src = `/donation-qr/${method}`;
    }
    element(`donation-${method}-copy`).addEventListener("click", async () => {
      const result = element(`donation-${method}-result`);
      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(value);
        result.textContent = "Copied. Verify the details before sending.";
      } catch {
        result.textContent = "Copy unavailable. Select and copy the details above instead.";
      }
    });
  }

  async function load() {
    try {
      const response = await fetch("/donation-options", { cache: "no-store" });
      if (!response.ok) throw new Error("Donation details unavailable");
      const options = await response.json();
      if (options.paypal) {
        const link = element("donation-paypal");
        link.href = options.paypal;
        link.hidden = false;
        element("donation-paypal-empty").hidden = true;
      }
      for (const method of ["zelle", "bitcoin", "ethereum", "arbitrum"]) showCopyable(method, options[method]);
      if (options.zelleQr) {
        const qr = element("donation-zelle-qr");
        qr.addEventListener("error", () => {
          qr.hidden = true;
          element("donation-zelle-result").textContent = "Zelle QR code unavailable.";
        });
        qr.src = "/donation-qr/zelle";
        qr.hidden = false;
        element("donation-zelle-empty").hidden = true;
        element("donation-zelle-details").hidden = false;
      }
      status.textContent = Object.values(options).some(Boolean) ?
        "Choose a way to support the node below." : "Donation details are not available yet.";
    } catch {
      status.textContent = "Donation details are temporarily unavailable.";
    }
  }
  load();
})();
