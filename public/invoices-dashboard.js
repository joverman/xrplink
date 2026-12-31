async function initInvoicesDashboard() {
  const root = document.getElementById("invoicesSection");
  if (!root) return;
  const headers = typeof sessionHeaders === "function" ? sessionHeaders() : { "Content-Type": "application/json" };
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  async function load() {
    try {
      const [inv, addr, acct] = await Promise.all([
        fetch("/api/v1/dashboard/invoices", { credentials: "include", headers }).then((r) => r.json()),
        fetch("/api/v1/dashboard/invoices/addresses", { credentials: "include", headers }).then((r) => r.json()),
        fetch("/api/v1/dashboard/invoices/account", { credentials: "include", headers }).then((r) => r.json()),
      ]);
      const invoices = inv.invoices || [];
      const addresses = addr.addresses || [];
      const rows = invoices
        .slice(0, 20)
        .map(
          (i) =>
            `<tr><td>${esc(i.currency)} ${esc(i.amount)}</td><td><span class="status ${esc(i.status)}">${esc(i.status)}</span></td><td><a href="${esc(i.paymentUrl)}" style="color:#818cf8">Pay link</a></td></tr>`
        )
        .join("");
      const addrOpts = addresses.map((a) => `<option value="${esc(a.address)}">${esc(a.address)}</option>`).join("");
      root.innerHTML = `
        <h2>Invoices</h2>
        <p style="color:#94a3b8;font-size:0.8rem;margin-bottom:0.75rem">Non-custodial: payers send XRP or RLUSD to your address with a destination tag. XRPLink never holds funds.</p>
        <form class="inv-form" onsubmit="return saveInvoiceDisplayName(event)">
          <input id="invDisplayName" maxlength="80" placeholder="Display name on payment pages (optional)" value="${esc(acct.displayName || "")}">
          <button type="submit">Save name</button>
        </form>
        <form class="inv-form" onsubmit="return addInvoiceAddress(event)">
          <input id="invAddress" placeholder="Classic r-address" required>
          <input id="invLabel" placeholder="Label (optional)" maxlength="80">
          <button type="submit">Add address</button>
        </form>
        <form class="inv-form" onsubmit="return createDashboardInvoice(event)">
          <select id="invAddrSelect">${addrOpts || '<option value="">Add an address first</option>'}</select>
          <select id="invCurrency"><option>XRP</option><option>RLUSD</option></select>
          <input id="invAmount" placeholder="Amount" required>
          <input id="invDesc" placeholder="Description (optional)" maxlength="280">
          <button type="submit">Create invoice</button>
        </form>
        <p style="margin:0.5rem 0"><button type="button" class="btn btn-outline btn-sm" onclick="exportInvoicesCsv()">Export CSV</button></p>
        <table class="receipts-table"><thead><tr><th>Amount</th><th>Status</th><th>Link</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="3" class="empty">No invoices yet.</td></tr>'}</tbody></table>
        <div class="msg" id="invMsg" style="display:none"></div>
      `;
    } catch (e) {
      root.innerHTML = '<h2>Invoices</h2><p class="empty">Could not load invoices.</p>';
    }
  }
  window.saveInvoiceDisplayName = async function (e) {
    e.preventDefault();
    await fetch("/api/v1/dashboard/invoices/account", {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ displayName: document.getElementById("invDisplayName").value }),
    });
    load();
    return false;
  };
  window.addInvoiceAddress = async function (e) {
    e.preventDefault();
    const r = await fetch("/api/v1/dashboard/invoices/addresses", {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({
        address: document.getElementById("invAddress").value,
        label: document.getElementById("invLabel").value,
      }),
    });
    const d = await r.json();
    const msg = document.getElementById("invMsg");
    if (!r.ok) {
      if (msg) {
        msg.className = "msg error";
        msg.style.display = "block";
        msg.textContent = d.message || "Could not add address";
      }
      return false;
    }
    load();
    return false;
  };
  window.createDashboardInvoice = async function (e) {
    e.preventDefault();
    const r = await fetch("/api/v1/dashboard/invoices", {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({
        receivingAddress: document.getElementById("invAddrSelect").value,
        currency: document.getElementById("invCurrency").value,
        amount: document.getElementById("invAmount").value,
        description: document.getElementById("invDesc").value,
      }),
    });
    const d = await r.json();
    const msg = document.getElementById("invMsg");
    if (!r.ok) {
      if (msg) {
        msg.className = "msg error";
        msg.style.display = "block";
        msg.textContent = d.message || "Could not create invoice";
      }
      return false;
    }
    load();
    return false;
  };
  window.exportInvoicesCsv = function () {
    const now = new Date();
    const to = now.toISOString().slice(0, 10);
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
    window.location.href = "/api/v1/dashboard/invoices/export.csv?from=" + from + "&to=" + to;
  };
  await load();
}
