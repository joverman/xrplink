import { Router, Request, Response, NextFunction } from "express";
import { requireApiKey, requireAuth, requireSameOrigin, requireSessionCookie } from "./middleware.js";
import { formatError } from "./mcp/errors.js";
import { LIMITS, WINDOW_MS, clientIp, rateLimit } from "./rate-limit.js";
import { isInvoicingEnabled } from "./invoice-config.js";
import {
  InvoiceServiceError,
  addReceivingAddress,
  attachPayment,
  attestInvoicePayment,
  createInvoice,
  getAccountPublic,
  getOwnedInvoice,
  getPublicInvoice,
  listOwnedInvoices,
  listReceivingAddresses,
  listUnmatched,
  listWebhookDeliveries,
  ownerFromApiKey,
  ownerFromUser,
  removeReceivingAddress,
  rotateWebhookSecret,
  setDisplayName,
  setWebhook,
  testWebhook,
  voidInvoice,
} from "./invoice-service.js";
import { exportInvoicesCsv } from "./invoice-csv.js";
import { invoiceStore } from "./invoice-store.js";
import { renderInvoiceReceipt, renderPayPage, renderPayStatus, renderQrSvg } from "./invoice-pages.js";

const router = Router();

function invoicingGuard(req: Request, res: Response, next: NextFunction) {
  if (!isInvoicingEnabled()) {
    return res.status(404).json(formatError("INVOICING_DISABLED"));
  }
  next();
}

function handleServiceError(err: unknown, res: Response): boolean {
  if (err instanceof InvoiceServiceError) {
    res.status(err.httpStatus).json(err.body);
    return true;
  }
  return false;
}

const invoiceApiLimit = rateLimit({
  name: "invoice-api",
  limit: LIMITS.invoiceIp,
  windowMs: WINDOW_MS.minute,
  key: (req) => `invoice-api:${clientIp(req)}`,
});

const payPageLimit = rateLimit({
  name: "pay-page",
  limit: LIMITS.payPageIp,
  windowMs: WINDOW_MS.minute,
  key: (req) => `pay-page:${clientIp(req)}`,
});

function ownerFromReq(req: Request) {
  const apiKey = (req as any).apiKey;
  if (apiKey) return ownerFromApiKey(apiKey);
  const user = (req as any).user;
  return ownerFromUser(user);
}

function noindex(res: Response) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
}

router.use("/api/v1/invoices", invoicingGuard);
router.use("/api/v1/dashboard/invoices", invoicingGuard);
router.use("/pay", invoicingGuard);

router.get("/pay/:publicId/status.json", payPageLimit, (req: Request, res: Response) => {
  const publicId = String(req.params.publicId || "");
  const invoice = getPublicInvoice(publicId);
  if (!invoice) return res.status(404).json(formatError("INVOICE_NOT_FOUND"));
  noindex(res);
  return res.json(renderPayStatus(invoice));
});

router.get("/pay/:publicId/qr.svg", payPageLimit, async (req: Request, res: Response) => {
  const publicId = String(req.params.publicId || "");
  const invoice = getPublicInvoice(publicId);
  if (!invoice) return res.status(404).json(formatError("INVOICE_NOT_FOUND"));
  noindex(res);
  const svg = await renderQrSvg(invoice.publicId);
  res.type("image/svg+xml").send(svg);
});

router.get("/pay/:publicId/receipt/print", payPageLimit, (req: Request, res: Response) => {
  const publicId = String(req.params.publicId || "");
  const invoice = getPublicInvoice(publicId);
  if (!invoice) return res.status(404).json(formatError("INVOICE_NOT_FOUND"));
  noindex(res);
  const account = invoiceStore.getAccount(invoice.ownerId);
  const payments = invoiceStore.listPaymentsForInvoice(invoice.id);
  res.type("html").send(renderInvoiceReceipt(invoice, payments, account, true));
});

router.get("/pay/:publicId/receipt", payPageLimit, (req: Request, res: Response) => {
  const publicId = String(req.params.publicId || "");
  const invoice = getPublicInvoice(publicId);
  if (!invoice) return res.status(404).json(formatError("INVOICE_NOT_FOUND"));
  noindex(res);
  const print = req.query.print === "1" || req.query.print === "true";
  const account = invoiceStore.getAccount(invoice.ownerId);
  const payments = invoiceStore.listPaymentsForInvoice(invoice.id);
  res.type("html").send(renderInvoiceReceipt(invoice, payments, account, print));
});

router.get("/pay/:publicId", payPageLimit, async (req: Request, res: Response) => {
  const publicId = String(req.params.publicId || "");
  const invoice = getPublicInvoice(publicId);
  if (!invoice) return res.status(404).json(formatError("INVOICE_NOT_FOUND"));
  noindex(res);
  const account = invoiceStore.getAccount(invoice.ownerId);
  res.type("html").send(await renderPayPage(invoice, account));
});

router.post("/api/v1/invoices/addresses", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    const result = await addReceivingAddress(ownerFromReq(req), req.body || {});
    return res.status(201).json(result);
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.get("/api/v1/invoices/addresses", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  return res.json({ addresses: listReceivingAddresses(ownerFromReq(req)) });
});

router.delete("/api/v1/invoices/addresses/:address", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    await removeReceivingAddress(ownerFromReq(req), String(req.params.address || ""));
    return res.json({ ok: true });
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.get("/api/v1/invoices/export.csv", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  const from = typeof req.query.from === "string" ? req.query.from : "";
  const to = typeof req.query.to === "string" ? req.query.to : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json(formatError("MISSING_PARAMS", undefined, "from and to are required as YYYY-MM-DD"));
  }
  const owner = ownerFromReq(req);
  const csv = exportInvoicesCsv(owner.ownerId, {
    from,
    to,
    status: typeof req.query.status === "string" ? req.query.status : undefined,
    includeUnmatched: req.query.includeUnmatched === "true" || req.query.includeUnmatched === "1",
  });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="invoices-${from}-${to}.csv"`);
  return res.send(csv);
});

router.get("/api/v1/invoices/unmatched", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  return res.json({ payments: listUnmatched(ownerFromReq(req)) });
});

router.put("/api/v1/invoices/webhook", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    const url = String(req.body?.url || "");
    if (!url) return res.status(400).json(formatError("MISSING_URL"));
    const result = await setWebhook(ownerFromReq(req), url);
    return res.json(result);
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.post("/api/v1/invoices/webhook/rotate-secret", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    return res.json(await rotateWebhookSecret(ownerFromReq(req)));
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.post("/api/v1/invoices/webhook/test", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    return res.json(await testWebhook(ownerFromReq(req)));
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.get("/api/v1/invoices/webhook/deliveries", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  return res.json({ deliveries: listWebhookDeliveries(ownerFromReq(req)) });
});

router.put("/api/v1/invoices/account", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  return res.json(setDisplayName(ownerFromReq(req), req.body?.displayName));
});

router.get("/api/v1/invoices/account", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  return res.json(getAccountPublic(ownerFromReq(req)));
});

router.post("/api/v1/invoices/payments/:txHash/attach", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    const invoiceId = String(req.body?.invoiceId || "");
    if (!invoiceId) return res.status(400).json(formatError("MISSING_PARAMS"));
    const result = await attachPayment(ownerFromReq(req), String(req.params.txHash || ""), invoiceId);
    return res.json(result);
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.post("/api/v1/invoices", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    const idempotencyKey = req.headers["idempotency-key"];
    const result = await createInvoice(ownerFromReq(req), req.body || {}, {
      createdVia: "api",
      idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : undefined,
    });
    return res.status(result.created ? 201 : 200).json(result.invoice);
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.get("/api/v1/invoices", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  const q = req.query;
  const limit = typeof q.limit === "string" ? parseInt(q.limit, 10) : undefined;
  return res.json(
    listOwnedInvoices(ownerFromReq(req), {
      status: typeof q.status === "string" ? q.status : undefined,
      currency: typeof q.currency === "string" ? q.currency : undefined,
      customerRef: typeof q.customerRef === "string" ? q.customerRef : undefined,
      from: typeof q.from === "string" ? q.from : undefined,
      to: typeof q.to === "string" ? q.to : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      cursor: typeof q.cursor === "string" ? q.cursor : undefined,
    })
  );
});

router.post("/api/v1/invoices/:id/void", requireApiKey, invoiceApiLimit, async (req: Request, res: Response) => {
  try {
    return res.json(await voidInvoice(ownerFromReq(req), String(req.params.id || "")));
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

router.post(
  "/api/v1/invoices/:id/payments/:txHash/attest",
  requireApiKey,
  invoiceApiLimit,
  async (req: Request, res: Response) => {
    try {
      const result = await attestInvoicePayment(
        ownerFromReq(req),
        String(req.params.id || ""),
        String(req.params.txHash || "")
      );
      if (result.kind === "ok") return res.status(result.httpStatus).json(result.body);
      if (result.kind === "payment_required") return res.status(result.httpStatus).json(result.body);
      return res.status(result.httpStatus).json(result.body);
    } catch (err) {
      if (handleServiceError(err, res)) return;
      throw err;
    }
  }
);

router.get("/api/v1/invoices/:id", requireApiKey, invoiceApiLimit, (req: Request, res: Response) => {
  try {
    return res.json(getOwnedInvoice(ownerFromReq(req), String(req.params.id || "")));
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

function dashGet(path: string, handler: (req: Request, res: Response) => void) {
  router.get(path, requireAuth, invoiceApiLimit, handler);
}

function dashPost(path: string, handler: (req: Request, res: Response) => Promise<void> | void) {
  router.post(path, requireSessionCookie, requireSameOrigin, invoiceApiLimit, handler);
}

dashGet("/api/v1/dashboard/invoices/addresses", (req, res) => {
  res.json({ addresses: listReceivingAddresses(ownerFromReq(req)) });
});

dashPost("/api/v1/dashboard/invoices/addresses", async (req, res) => {
  try {
    res.status(201).json(await addReceivingAddress(ownerFromReq(req), req.body || {}));
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

dashGet("/api/v1/dashboard/invoices/export.csv", (req, res) => {
  const from = typeof req.query.from === "string" ? req.query.from : "";
  const to = typeof req.query.to === "string" ? req.query.to : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json(formatError("MISSING_PARAMS", undefined, "from and to are required as YYYY-MM-DD"));
  }
  const csv = exportInvoicesCsv(ownerFromReq(req).ownerId, { from, to });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="invoices-${from}-${to}.csv"`);
  res.send(csv);
});

dashPost("/api/v1/dashboard/invoices", async (req, res) => {
  try {
    const result = await createInvoice(ownerFromReq(req), req.body || {}, { createdVia: "dashboard" });
    res.status(result.created ? 201 : 200).json(result.invoice);
  } catch (err) {
    if (handleServiceError(err, res)) return;
    throw err;
  }
});

dashGet("/api/v1/dashboard/invoices", (req, res) => {
  res.json(listOwnedInvoices(ownerFromReq(req), { limit: 50 }));
});

dashGet("/api/v1/dashboard/invoices/account", (req, res) => {
  res.json(getAccountPublic(ownerFromReq(req)));
});

dashPost("/api/v1/dashboard/invoices/account", (req, res) => {
  res.json(setDisplayName(ownerFromReq(req), req.body?.displayName));
});

export default router;
