import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { boot, call, issueTermsPo, loginActors, type Session } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function readAttachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: session.cookie } });
}

/** 走到「已验收 + 已费用化」，接着可以登记正式发票。 */
async function readyToInvoice(
  app: FastifyInstance,
  people: Awaited<ReturnType<typeof loginActors>>,
) {
  const po = await issueTermsPo(app, people, { unitPrice: "1200.00", paymentTerms: "after_delivery" });
  const grn = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" });
  assert.equal(grn.status, 200, JSON.stringify(grn.body));
  const expense = await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id });
  assert.equal(expense.status, 200, JSON.stringify(expense.body));
  return po;
}

test("登记正式发票可以上传发票附件：PDF 与扫描件都落库、能下载", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await readyToInvoice(app, people);

    const invoice = await call(app, people.finance, "POST", "/api/invoices", {
      poId: po.id,
      invoiceNo: "INV-DOC-1",
      invoiceType: "special",
      amount: "1200.00",
      tax: "156.00",
      files: [
        { name: "增值税专用发票.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) },
        { name: "发票扫描件.png", dataUrl: dataUrl("image/png", PNG_1X1) },
      ],
    });
    assert.equal(invoice.status, 200, JSON.stringify(invoice.body));
    assert.equal(invoice.body.files.length, 2);
    assert.equal(invoice.body.files[0].kind, "invoice");
    assert.equal(invoice.body.files[0].mime, "application/pdf");

    const pdf = await readAttachment(app, people.finance, invoice.body.files[0].id);
    assert.equal(pdf.statusCode, 200);
    assert.match(String(pdf.headers["content-type"]), /application\/pdf/);
    assert.equal(pdf.rawPayload.equals(PDF_BYTES), true);

    const png = await readAttachment(app, people.finance, invoice.body.files[1].id);
    assert.equal(png.statusCode, 200);
    assert.match(String(png.headers["content-type"]), /image\/png/);
    assert.equal(png.rawPayload.equals(PNG_1X1), true);

    const audit = [...handle.store.audits.values()].find(
      (row) => row.entity === "INV" && row.entityId === invoice.body.id,
    );
    assert.match(String(audit && audit.comment), /附发票附件 2 个/);
  } finally {
    await app.close();
  }
});

test("发票附件只认 PDF / PNG / JPEG，最多 3 个，内容不符会被拒", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await readyToInvoice(app, people);
    const base = {
      poId: po.id,
      invoiceNo: "INV-DOC-BAD",
      invoiceType: "special",
      amount: "1200.00",
      tax: "0.00",
    };

    const txt = await call(app, people.finance, "POST", "/api/invoices", {
      ...base,
      files: [{ name: "说明.txt", dataUrl: dataUrl("text/plain", Buffer.from("hello world")) }],
    });
    assert.equal(txt.status, 422, JSON.stringify(txt.body));
    assert.equal(txt.body.error, "INVALID_ATTACHMENT");

    const disguised = await call(app, people.finance, "POST", "/api/invoices", {
      ...base,
      files: [{
        name: "假的.pdf",
        dataUrl: dataUrl("application/pdf", Buffer.from("<html>not a pdf</html>")),
      }],
    });
    assert.equal(disguised.status, 422, JSON.stringify(disguised.body));
    assert.match(disguised.body.message, /内容与类型不符/);

    const tooMany = await call(app, people.finance, "POST", "/api/invoices", {
      ...base,
      files: [1, 2, 3, 4].map((i) => ({
        name: `发票${i}.pdf`,
        dataUrl: dataUrl("application/pdf", PDF_BYTES),
      })),
    });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.match(tooMany.body.message, /最多 3 个/);
  } finally {
    await app.close();
  }
});

test("三单匹配面板列出进项发票的附件，页面有发票上传入口", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await readyToInvoice(app, people);
    const invoice = await call(app, people.finance, "POST", "/api/invoices", {
      poId: po.id,
      invoiceNo: "INV-DOC-UI",
      invoiceType: "special",
      amount: "1200.00",
      tax: "0.00",
      files: [{ name: "电子发票.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
    });
    assert.equal(invoice.status, 200, JSON.stringify(invoice.body));

    const workspace = await call(app, people.finance, "GET", "/api/workspace");
    const listed = workspace.body.invoices.find((row: { id: string }) => row.id === invoice.body.id);
    assert.equal(listed.files.length, 1);

    const page = await String((await app.inject({ method: "GET", url: "/" })).body);
    assert.match(page, /renderAttach\(\s*"invoice:" \+ po\.id/);
    assert.match(page, /电子发票 PDF 或发票扫描件/);
    assert.match(page, /appendDocFiles\(list, invoice\.files, "发票附件", "invoice-files"\)/);
  } finally {
    await app.close();
  }
});

test("付款单出纳付款可以上传银行回单，详情与下载都对", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await readyToInvoice(app, people);
    await call(app, people.finance, "POST", "/api/invoices", {
      poId: po.id,
      invoiceNo: "INV-DOC-PAY",
      invoiceType: "special",
      amount: "1200.00",
      tax: "0.00",
    });
    const match = await call(app, people.finance, "POST", "/api/matches", { poId: po.id });
    assert.equal(match.status, 200, JSON.stringify(match.body));
    const requested = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(requested.status, 200, JSON.stringify(requested.body));
    await call(app, people.finance, "POST", `/api/payments/${requested.body.id}/finance-approve`);

    const paid = await call(app, people.cashier, "POST", `/api/payments/${requested.body.id}/pay`, {
      bankRef: "BANK-DOC-1",
      files: [{ name: "银行回单.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.files.length, 1);
    assert.equal(paid.body.files[0].kind, "receipt");

    const receipt = await readAttachment(app, people.cashier, paid.body.files[0].id);
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.rawPayload.equals(PDF_BYTES), true);

    const page = await String((await app.inject({ method: "GET", url: "/" })).body);
    assert.match(page, /appendDocFiles\(parent, doc\.files, "银行回单", "pay-files"\)/);
    assert.match(page, /renderAttach\(\s*"pay:" \+ pay\.id/);
  } finally {
    await app.close();
  }
});

test("报销打款可以上传转账回单", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "报销回单夹具",
      amount: "500.00",
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${pre.body.id}/dept-approve`)).status, 200);

    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "打车费",
      amount: "500.00",
      invoiceNos: ["EXP-DOC-1"],
      employeeAccount: "62220001",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expense.body.id}/dept-approve`)).status, 200);
    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    // 金额未达财务加签档时审票后直接待付款；达到了才补一道加签。
    const ready = checked.body.status === "payment_approved"
      ? checked
      : await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/finance-cosign`);
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    assert.equal(ready.body.status, "payment_approved");

    const paid = await call(app, people.cashier, "POST", `/api/exp/${expense.body.id}/pay`, {
      bankRef: "EXP-DOC-BANK",
      files: [{ name: "转账回单.png", dataUrl: dataUrl("image/png", PNG_1X1) }],
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    assert.equal(paid.body.files.length, 1);
    assert.equal(paid.body.files[0].kind, "receipt");

    const receipt = await readAttachment(app, people.cashier, paid.body.files[0].id);
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.rawPayload.equals(PNG_1X1), true);
  } finally {
    await app.close();
  }
});

test("形式发票附件随预付一起保存，能下载", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });
    const created = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      proforma: {
        invoiceNo: "PF-DOC-1",
        amount: "400.00",
        tax: "0.00",
        files: [{ name: "形式发票.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const workspace = await call(app, people.admin, "GET", "/api/workspace");
    const proforma = workspace.body.invoices.find(
      (row: { id: string }) => row.id === created.body.proformaInvoiceId,
    );
    assert.equal(proforma.kind, "proforma");
    assert.equal(proforma.files.length, 1);
    assert.equal(proforma.files[0].kind, "proforma");

    const download = await readAttachment(app, people.admin, proforma.files[0].id);
    assert.equal(download.statusCode, 200);
    assert.equal(download.rawPayload.equals(PDF_BYTES), true);
  } finally {
    await app.close();
  }
});

test("报销行的发票附件也收 PDF，能下载", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "报销 PDF 附件",
      amount: "200.00",
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${pre.body.id}/dept-approve`)).status, 200);

    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "打车费",
      amount: "200.00",
      employeeAccount: "62220001",
      lines: [{
        invoiceNo: "EXP-DOC-PDF",
        images: [{ name: "电子发票.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
      }],
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    const image = expense.body.lines[0].images[0];
    assert.equal(image.mime, "application/pdf");

    const download = await readAttachment(app, people.applicant, image.id);
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers["content-type"]), /application\/pdf/);
    assert.equal(download.rawPayload.equals(PDF_BYTES), true);

    const page = await String((await app.inject({ method: "GET", url: "/" })).body);
    assert.match(page, /发票 PDF 或扫描件，最多 4 个，每个 5MB/);
  } finally {
    await app.close();
  }
});
