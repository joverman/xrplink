import QRCode from "qrcode";
import { escapeHtml } from "./receipt-page.js";
import { invoicePayBaseUrl } from "./invoice-config.js";
import { remainingAmount } from "./invoice-matching.js";
import { Invoice, InvoiceAccount, InvoicePayment } from "./invoice-types.js";
import { xrplLedgerExplorerTxUrl } from "./xrpl-tx.js";

const PAGE_CSS = `
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html,body{background:#0f172a}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#e2e8f0;line-height:1.6;padding:2rem 1rem}
.wrap{max-width:640px;margin:0 auto}
.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:2rem}
.banner{background:#1e3a5f;color:#93c5fd;border-radius:8px;padding:0.6rem 0.85rem;font-size:0.85rem;margin-bottom:1rem;text-align:center}
h1{font-size:1.25rem;margin-bottom:0.25rem;color:#f1f5f9}
.subtitle{color:#94a3b8;font-size:0.9rem;margin-bottom:1.25rem}
.amount{font-size:2rem;font-weight:700;color:#f1f5f9;margin:0.5rem 0 1.25rem}
.row{display:flex;justify-content:space-between;gap:1rem;padding:0.7rem 0;border-bottom:1px solid #334155;font-size:0.88rem;align-items:center}
.row .key{color:#94a3b8;flex-shrink:0}
.row .value{color:#e2e8f0;font-family:"SF Mono","Fira Code",monospace;font-size:0.8rem;text-align:right;word-break:break-all}
.status{display:inline-block;padding:0.2rem 0.6rem;border-radius:6px;font-size:0.75rem;font-weight:700;text-transform:uppercase}
.status.open,.status.partially_paid{background:#1e3a5f;color:#93c5fd}
.status.paid{background:#065f46;color:#6ee7b7}
.status.overpaid{background:#5b3a1e;color:#fcd34d}
.status.expired,.status.void{background:#7f1d1d;color:#fca5a5}
.qr{display:flex;justify-content:center;margin:1.25rem 0;background:#fff;padding:0.75rem;border-radius:8px}
.qr img{width:180px;height:180px}
.copy{background:#334155;border:none;color:#94a3b8;cursor:pointer;padding:0.25rem 0.5rem;border-radius:4px;font-size:0.75rem}
.footer{text-align:center;margin-top:1.5rem;font-size:0.8rem;color:#64748b}
.footer a{color:#818cf8;text-decoration:none}
html.print-mode,html.print-mode body{background:#fff !important;color:#1e293b !important}
html.print-mode .card{background:#fff;border:none;color:#1e293b}
html.print-mode h1,html.print-mode .amount{color:#0f172a}
html.print-mode .copy,.print-hide{display:none !important}
`;

function robotsMeta(): string {
  return `<meta name="robots" content="noindex,nofollow">`;
}

function statusLabel(status: string): string {
  return status.replace(/_/g, " ");
}

export async function renderPayPage(invoice: Invoice, account?: InvoiceAccount): Promise<string> {
  const payUrl = `${invoicePayBaseUrl()}/pay/${invoice.publicId}`;
  const name = account?.displayName ? escapeHtml(account.displayName) : "Merchant";
  const testnet = invoice.network === "testnet";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Pay ${escapeHtml(invoice.amount)} ${invoice.currency} — XRPLink</title>
${robotsMeta()}
<style>${PAGE_CSS}</style></head>
<body>
<div class="wrap">
${testnet ? `<div class="banner">Testnet invoice — send ${invoice.currency} on XRPL testnet only. Do not send mainnet funds.</div>` : ""}
<div class="card">
  <h1>Pay ${name}</h1>
  <p class="subtitle">${invoice.description ? escapeHtml(invoice.description) : "XRPL invoice"} ${invoice.customerRef ? " · " + escapeHtml(invoice.customerRef) : ""}</p>
  <div class="amount">${escapeHtml(invoice.amount)} ${invoice.currency}</div>
  <div class="qr"><img src="/pay/${escapeHtml(invoice.publicId)}/qr.svg" alt="Payment page QR"></div>
  ${row("Address", invoice.receivingAddress)}
  ${row("Destination tag", String(invoice.destinationTag))}
  ${row("Amount", `${invoice.amount} ${invoice.currency}`)}
  ${row("Network", invoice.network)}
  ${invoice.issuer ? row("Issuer", invoice.issuer) : ""}
  ${row("Expires", invoice.expiresAt)}
  <div class="row"><span class="key">Status</span><span class="value"><span class="status ${escapeHtml(invoice.status)}" id="status">${escapeHtml(statusLabel(invoice.status))}</span></span></div>
  <p class="footer">Non-custodial: send from your own wallet to the address and tag above. XRPLink never holds funds.</p>
  <p class="footer"><a href="${escapeHtml(payUrl)}/receipt">Receipt</a></p>
</div>
</div>
<script>
function copy(t){navigator.clipboard.writeText(t).catch(function(){})}
const publicId=${JSON.stringify(invoice.publicId)};
const final={paid:1,overpaid:1,expired:1,void:1};
async function poll(){
  try{
    const r=await fetch('/pay/'+publicId+'/status.json');
    const d=await r.json();
    const el=document.getElementById('status');
    if(el&&d.status){el.textContent=d.status.replace(/_/g,' ');el.className='status '+d.status}
    if(d.status&&final[d.status]) return;
  }catch(e){}
  setTimeout(poll,10000);
}
if(!final[${JSON.stringify(invoice.status)}]) setTimeout(poll,10000);
</script>
</body></html>`;
}

function row(key: string, value: string): string {
  return `<div class="row"><span class="key">${escapeHtml(key)}</span><span class="value">${escapeHtml(value)} <button type="button" class="copy print-hide" onclick="copy(${JSON.stringify(value)})">Copy</button></span></div>`;
}

export function renderPayStatus(invoice: Invoice) {
  return {
    status: invoice.status,
    receivedAmount: invoice.receivedAmount,
    amount: invoice.amount,
    currency: invoice.currency,
    expiresAt: invoice.expiresAt,
  };
}

export async function renderQrSvg(publicId: string): Promise<string> {
  const url = `${invoicePayBaseUrl()}/pay/${publicId}`;
  return QRCode.toString(url, { type: "svg", margin: 1, width: 180 });
}

export function renderInvoiceReceipt(
  invoice: Invoice,
  payments: InvoicePayment[],
  account: InvoiceAccount | undefined,
  print: boolean
): string {
  const name = account?.displayName ? escapeHtml(account.displayName) : "Merchant";
  const matched = payments.filter((p) => p.invoiceId === invoice.id && p.matchType !== "unmatched");
  const paymentRows = matched
    .map((p) => {
      const url = xrplLedgerExplorerTxUrl(p.txHash, invoice.network);
      const attest = p.attestationId
        ? `<div class="row"><span class="key">Attestation</span><span class="value"><a href="/receipt/${escapeHtml(p.txHash)}">/receipt/${escapeHtml(p.txHash)}</a></span></div>`
        : "";
      return `<div class="section">
        <div class="row"><span class="key">Tx</span><span class="value"><a href="${escapeHtml(url)}">${escapeHtml(p.txHash)}</a></span></div>
        <div class="row"><span class="key">Ledger</span><span class="value">${p.ledgerIndex}</span></div>
        <div class="row"><span class="key">Close time (UTC)</span><span class="value">${escapeHtml(p.closeTime)}</span></div>
        <div class="row"><span class="key">From</span><span class="value">${escapeHtml(p.fromAddress)}</span></div>
        <div class="row"><span class="key">Delivered</span><span class="value">${escapeHtml(p.deliveredAmount)} ${escapeHtml(p.currency)}</span></div>
        ${p.issuer ? `<div class="row"><span class="key">Issuer</span><span class="value">${escapeHtml(p.issuer)}</span></div>` : ""}
        <div class="row"><span class="key">Destination tag</span><span class="value">${p.destinationTag ?? ""}</span></div>
        <div class="row"><span class="key">Late</span><span class="value">${p.late ? "yes" : "no"}</span></div>
        ${attest}
      </div>`;
    })
    .join("");
  return `<!DOCTYPE html>
<html lang="en"${print ? ' class="print-mode"' : ""}>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Receipt ${escapeHtml(invoice.id)} — XRPLink</title>
${robotsMeta()}
<style>${PAGE_CSS}
.section{margin:1rem 0;padding-top:0.5rem;border-top:1px solid #334155}
.actions{margin-top:1.5rem}
.btn{display:inline-block;padding:0.55rem 1.1rem;border-radius:8px;font-weight:600;font-size:0.85rem;text-decoration:none;background:#818cf8;color:#0f172a}
</style></head>
<body>
<div class="wrap"><div class="card">
  <h1>Invoice receipt</h1>
  <p class="subtitle">${name}${invoice.description ? " · " + escapeHtml(invoice.description) : ""}</p>
  <div class="amount">${escapeHtml(invoice.amount)} ${invoice.currency}</div>
  <div class="row"><span class="key">Status</span><span class="value"><span class="status ${escapeHtml(invoice.status)}">${escapeHtml(statusLabel(invoice.status))}</span></span></div>
  <div class="row"><span class="key">Invoice</span><span class="value">${escapeHtml(invoice.id)}</span></div>
  ${invoice.customerRef ? `<div class="row"><span class="key">Reference</span><span class="value">${escapeHtml(invoice.customerRef)}</span></div>` : ""}
  <div class="row"><span class="key">Address</span><span class="value">${escapeHtml(invoice.receivingAddress)}</span></div>
  <div class="row"><span class="key">Destination tag</span><span class="value">${invoice.destinationTag}</span></div>
  <div class="row"><span class="key">Received</span><span class="value">${escapeHtml(invoice.receivedAmount)} ${invoice.currency}</span></div>
  <div class="row"><span class="key">Remaining</span><span class="value">${escapeHtml(remainingAmount(invoice))} ${invoice.currency}</span></div>
  <div class="row"><span class="key">Overpaid</span><span class="value">${escapeHtml(invoice.overpaidAmount)}</span></div>
  <div class="row"><span class="key">Created</span><span class="value">${escapeHtml(invoice.createdAt)}</span></div>
  <div class="row"><span class="key">Expires</span><span class="value">${escapeHtml(invoice.expiresAt)}</span></div>
  ${invoice.paidAt ? `<div class="row"><span class="key">Paid at</span><span class="value">${escapeHtml(invoice.paidAt)}</span></div>` : ""}
  <p class="subtitle" style="margin-top:1.25rem">Matched payments</p>
  ${paymentRows || `<p class="subtitle">No matched payments yet.</p>`}
  <div class="actions print-hide"><a class="btn" href="/pay/${escapeHtml(invoice.publicId)}/receipt/print">Download PDF</a></div>
  <p class="footer">Ledger-verified${invoice.currency === "XRP" ? "; Flare attestation is optional for native XRP" : " (RLUSD receipts are ledger-verified only)"}. XRPLink never holds funds.</p>
</div></div>
${print ? `<script>window.addEventListener("load",function(){window.print()});</script>` : ""}
</body></html>`;
}
