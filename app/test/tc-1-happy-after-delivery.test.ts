import assert from "node:assert/strict";
import test from "node:test";
import { auditsOf, boot, call, createSubmitted, login } from "./helpers.js";

test("TC-① happy after_delivery 请购到付款", async () => {
  const { app, handle, erp } = await boot();
  try {
    const applicant = await login(app, "uc-applicant");
    const dept = await login(app, "uc-dept");
    const admin = await login(app, "uc-admin");
    const finance = await login(app, "uc-finance");
    const cashier = await login(app, "uc-cashier");

    const pr = await createSubmitted(app, applicant);
    assert.equal(pr.amount, "3000.00");
    assert.equal(handle.store.prs.get(pr.id)?.reserveStatus, "soft");

    const approved = await call(app, dept, "POST", `/api/pr/${pr.id}/dept-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "sourcing");
    assert.equal(approved.body.financeGate, "skipped");
    assert.equal(approved.body.ceoGate, "skipped");
    assert.equal(approved.body.rfqRequired, true);
    const skips = auditsOf(handle, "PR", pr.id).filter((row) => row.skipped && row.skippedReason === "below_threshold");
    assert.equal(skips.length, 2);
    assert.ok(skips.some((row) => /(未达财务阈|系统设置关闭财务加签)/.test(row.comment)));
    assert.ok(skips.some((row) => /(未达总经理阈|系统设置关闭总经理审批)/.test(row.comment)));

    const quoted = await call(app, admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", leadTimeDays: 7, selected: false, lines: [{ qty: 2, unitPrice: "1450.00" }] },
        { vendorName: "供应商乙", leadTimeDays: 5, selected: true, lines: [{ qty: 2, unitPrice: "1500.00" }] },
        { vendorName: "供应商丙", leadTimeDays: 9, selected: false, lines: [{ qty: 2, unitPrice: "1550.00" }] },
      ],
      nonLowestReason: "供应商乙交期 5 天最短，售后更稳",
    });
    assert.equal(quoted.body.status, "ready_for_po");

    // 下采购单界面要能看到比价结果：工作区返回报价明细和供应商名字
    const workspace = await call(app, admin, "GET", "/api/workspace");
    const listedQuote = workspace.body.quotes.find((row: { prId: string }) => row.prId === pr.id);
    assert.equal(listedQuote.quotes.length, 3);
    assert.equal(listedQuote.quotes.filter((row: { selected: boolean }) => row.selected).length, 1);
    const picked = workspace.body.vendors.find((row: { id: string }) => row.id === listedQuote.selectedVendorId);
    assert.equal(picked.name, "供应商乙");
    assert.equal(listedQuote.nonLowestReason, "供应商乙交期 5 天最短，售后更稳");

    const po = await call(app, admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery" });
    assert.equal(po.body.status, "awaiting_receipt");
    assert.equal(po.body.paymentTerms, "after_delivery");
    assert.equal(handle.store.prs.get(pr.id)?.status, "closed_converted");
    assert.notEqual(po.body.issuerId, applicant.user.id);
    assert.equal(po.body.vendorId, listedQuote.selectedVendorId);

    const grn = await call(app, applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" });
    assert.equal(grn.body.status, "confirmed");
    assert.equal(grn.body.accepterId, applicant.user.id);
    assert.notEqual(grn.body.accepterId, po.body.issuerId);
    assert.equal(handle.store.pos.get(po.body.id)?.status, "fully_received");
    assert.equal(handle.store.pos.get(po.body.id)?.disposition, "expense");

    const expense = await call(app, admin, "POST", `/api/po/${po.body.id}/expense`, { recipientId: admin.user.id });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal(expense.body.dispositionDone, true);
    assert.equal(expense.body.dispositionMode, "expense");
    // 费用化不入库存，也不产生台账
    assert.equal(erp.calls.length, 0);
    assert.equal(handle.store.inventory.size, 0);

    const invoice = await call(app, finance, "POST", "/api/invoices", {
      poId: po.body.id,
      invoiceNo: "INV-HAPPY-1",
      invoiceType: "special",
      amount: "3000.00",
      tax: "390.00",
    });
    assert.equal(invoice.status, 200, JSON.stringify(invoice.body));
    const match = await call(app, finance, "POST", "/api/matches", { poId: po.body.id });
    assert.equal(match.body.matchResult, "matched");
    assert.equal(match.body.matchedBy, finance.user.id);

    const requested = await call(app, admin, "POST", "/api/payments", { poId: po.body.id });
    assert.equal(requested.body.status, "submitted");
    assert.equal(requested.body.voucherCreatorId, finance.user.id);
    const payApproved = await call(app, finance, "POST", `/api/payments/${requested.body.id}/finance-approve`);
    assert.equal(payApproved.body.status, "finance_approved");
    const paid = await call(app, cashier, "POST", `/api/payments/${requested.body.id}/pay`, { bankRef: "BANK-HAPPY-1" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    assert.equal(paid.body.payerId, cashier.user.id);
    assert.notEqual(paid.body.payerId, paid.body.voucherCreatorId);
    assert.equal(handle.store.pos.get(po.body.id)?.status, "paid");
  } finally {
    await app.close();
  }
});
