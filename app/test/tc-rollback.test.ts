import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, clearPreRfq, createSubmitted, issueTermsPo, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

/** 走到 ready_for_po（已比价/免比价，尚未下单）。 */
async function toReadyForPo(app: FastifyInstance, people: People, unitPrice = "100.00") {
  const pr = await createSubmitted(app, people.applicant, { qty: 1, estUnitPrice: unitPrice, purpose: "退回夹具" });
  let current = await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
  assert.equal(current.status, 200, JSON.stringify(current.body));
  if (current.body.status === "dept_approved") {
    current = await call(app, people.finance, "POST", `/api/pr/${pr.id}/finance-approve`);
    assert.equal(current.status, 200, JSON.stringify(current.body));
  }
  if (current.body.status === "finance_approved") {
    current = await call(app, people.ceo, "POST", `/api/pr/${pr.id}/ceo-approve`);
    assert.equal(current.status, 200, JSON.stringify(current.body));
  }
  assert.equal(current.body.status, "sourcing", JSON.stringify(current.body));
  if (current.body.rfqRequired) {
    const quoted = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", leadTimeDays: 3, selected: true, lines: [{ qty: 1, unitPrice }] },
        { vendorName: "供应商乙", leadTimeDays: 4, selected: false, lines: [{ qty: 1, unitPrice }] },
        { vendorName: "供应商丙", leadTimeDays: 5, selected: false, lines: [{ qty: 1, unitPrice }] },
      ],
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
  } else {
    const waived = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq-waive`, { reasonCode: "BELOW_RFQ" });
    assert.equal(waived.status, 200, JSON.stringify(waived.body));
  }
  return { id: pr.id as string, amount: pr.amount };
}

async function toMatched(app: FastifyInstance, people: People, invoiceNo: string) {
  const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "after_delivery" });
  assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);
  assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 200);
  const invoice = await call(app, people.finance, "POST", "/api/invoices", {
    poId: po.id,
    invoiceNo,
    invoiceType: "special",
    amount: po.amount,
    tax: "0.00",
  });
  assert.equal(invoice.status, 200, JSON.stringify(invoice.body));
  assert.equal((await call(app, people.finance, "POST", "/api/matches", { poId: po.id })).status, 200);
  return { po, invoice: invoice.body as { id: string; invoiceNo: string } };
}

test("①-7 验收不合格要填原因，并停在待处理，不进建卡/费用化", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "after_delivery" });
    assert.equal(po.status, "awaiting_receipt");

    const noReason = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "rejected" });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");

    const rejected = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, {
      result: "rejected",
      comment: "外壳划伤，整批退回供应商",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.result, "rejected");
    assert.equal(rejected.body.status, "rejected");
    assert.equal(handle.store.pos.get(po.id)?.status, "receipt_rejected");
    assert.equal(handle.store.pos.get(po.id)?.receiptIssueReason, "外壳划伤，整批退回供应商");
    assert.equal(handle.store.pos.get(po.id)?.dispositionDone, false);
    assert.equal(handle.store.pos.get(po.id)?.disposition, "unset");
  } finally {
    await app.close();
  }
});

test("①-6 尚未收货的采购单可退回后重新下单", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "after_delivery" });
    assert.equal(po.status, "awaiting_receipt");

    const returned = await call(app, people.admin, "POST", `/api/po/${po.id}/return`, {});
    assert.equal(returned.status, 400, JSON.stringify(returned.body));
    assert.equal(returned.body.error, "REJECT_REASON_REQUIRED");

    const ok = await call(app, people.admin, "POST", `/api/po/${po.id}/return`, {
      reason: "供应商交期来不及，换一家重新下单",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "cancelled");
    assert.equal(ok.body.rejectReason, "供应商交期来不及，换一家重新下单");

    const pr = handle.store.pos.get(po.id)?.prId;
    assert.ok(pr);
    assert.equal(handle.store.prs.get(pr)?.status, "ready_for_po");
    assert.equal(handle.store.prs.get(pr)?.reserveStatus, "soft");

    const reissued = await call(app, people.admin, "POST", `/api/pr/${pr}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "另一家供应商",
    });
    assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
    assert.equal(reissued.body.status, "awaiting_receipt");
  } finally {
    await app.close();
  }
});

test("①-5 请购可以退回比价，也可以退回申请人改需求", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);

    const first = await toReadyForPo(app, people);
    const noReason = await call(app, people.admin, "POST", `/api/pr/${first.id}/return-sourcing`, {});
    assert.equal(noReason.status, 400);
    const backSourcing = await call(app, people.admin, "POST", `/api/pr/${first.id}/return-sourcing`, {
      reason: "报价差距太大，重新询价",
    });
    assert.equal(backSourcing.status, 200, JSON.stringify(backSourcing.body));
    assert.equal(backSourcing.body.status, "sourcing");
    assert.equal((await call(app, people.admin, "POST", `/api/pr/${first.id}/issue-po`, { paymentTerms: "after_delivery", vendorName: "供应商" })).status, 409);

    const second = await toReadyForPo(app, people);
    const backApplicant = await call(app, people.admin, "POST", `/api/pr/${second.id}/return-applicant`, {
      reason: "数量填错，请改成一台",
    });
    assert.equal(backApplicant.status, 200, JSON.stringify(backApplicant.body));
    assert.equal(backApplicant.body.status, "rejected");
    assert.equal(backApplicant.body.rejectReason, "数量填错，请改成一台");
    assert.equal(handle.store.prs.get(second.id)?.reserveStatus, "released");

    const resubmitted = await call(app, people.applicant, "POST", `/api/pr/${second.id}/submit`);
    assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.body));
    assert.equal(resubmitted.body.status, "submitted");
  } finally {
    await app.close();
  }
});

test("①-9 发票可作废重登，①-10 三单匹配可撤销后重做", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const { po, invoice } = await toMatched(app, people, "INV-RB-1");

    const noReason = await call(app, people.finance, "POST", `/api/invoices/${invoice.id}/cancel`, {});
    assert.equal(noReason.status, 400);

    const blocked = await call(app, people.finance, "POST", `/api/invoices/${invoice.id}/cancel`, { reason: "已匹配，先撤匹配" });
    assert.equal(blocked.status, 409);

    const resetNoReason = await call(app, people.finance, "POST", `/api/po/${po.id}/match-reset`, {});
    assert.equal(resetNoReason.status, 400);

    const reset = await call(app, people.finance, "POST", `/api/po/${po.id}/match-reset`, { reason: "发票金额录错" });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.status, "reset");
    assert.equal(handle.store.pos.get(po.id)?.status, "fully_received");

    const cancelled = await call(app, people.finance, "POST", `/api/invoices/${invoice.id}/cancel`, { reason: "发票号码录错" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.status, "cancelled");

    const again = await call(app, people.finance, "POST", "/api/invoices", {
      poId: po.id,
      invoiceNo: "INV-RB-1",
      invoiceType: "special",
      amount: po.amount,
      tax: "0.00",
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, "registered");

    const rematched = await call(app, people.finance, "POST", "/api/matches", { poId: po.id });
    assert.equal(rematched.status, 200, JSON.stringify(rematched.body));
    assert.equal(rematched.body.status, "matched");
  } finally {
    await app.close();
  }
});

test("①-11 付款申请可撤回，①-13 出纳可退回，之后都能重发", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const { po } = await toMatched(app, people, "INV-RB-2");

    const requested = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(requested.status, 200, JSON.stringify(requested.body));
    const paymentId = requested.body.id as string;

    const wrongActor = await call(app, people.finance, "POST", `/api/payments/${paymentId}/withdraw`, {});
    assert.equal(wrongActor.status, 403);

    const withdrawn = await call(app, people.admin, "POST", `/api/payments/${paymentId}/withdraw`, { comment: "账号填错，重发" });
    assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
    assert.equal(withdrawn.body.status, "rejected");
    assert.equal(handle.store.pos.get(po.id)?.status, "matched");

    const second = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal((await call(app, people.finance, "POST", `/api/payments/${second.body.id}/finance-approve`)).status, 200);

    const cashierNoReason = await call(app, people.cashier, "POST", `/api/payments/${second.body.id}/cashier-reject`, {});
    assert.equal(cashierNoReason.status, 400);

    const cashierReject = await call(app, people.cashier, "POST", `/api/payments/${second.body.id}/cashier-reject`, {
      reason: "收款账号与合同不一致",
    });
    assert.equal(cashierReject.status, 200, JSON.stringify(cashierReject.body));
    assert.equal(cashierReject.body.status, "rejected");
    assert.equal(handle.store.pos.get(po.id)?.status, "matched");

    const third = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(third.status, 200, JSON.stringify(third.body));
    assert.equal((await call(app, people.finance, "POST", `/api/payments/${third.body.id}/finance-approve`)).status, 200);
    const paid = await call(app, people.cashier, "POST", `/api/payments/${third.body.id}/pay`, { bankRef: "BANK-RB" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    assert.equal(handle.store.pos.get(po.id)?.status, "paid");
  } finally {
    await app.close();
  }
});

test("①-8 建卡后未登记发票可以撤销去向，资产卡停用留档", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "40000.00", paymentTerms: "after_delivery", capexChoice: "asset" });
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);

    const card = await call(app, people.admin, "POST", `/api/po/${po.id}/asset-card`, {
      name: "显示器",
      location: "前台",
      custodianId: handle.store.pos.get(po.id)?.applicantId,
    });
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(handle.store.pos.get(po.id)?.dispositionDone, true);

    const noReason = await call(app, people.admin, "POST", `/api/po/${po.id}/undo-disposition`, {});
    assert.equal(noReason.status, 400);

    const undone = await call(app, people.admin, "POST", `/api/po/${po.id}/undo-disposition`, {
      reason: "保管人写错，重做建卡",
    });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.dispositionDone, false);
    assert.equal(handle.store.assets.get(card.body.id)?.status, "retired");

    const recarded = await call(app, people.admin, "POST", `/api/po/${po.id}/asset-card`, {
      name: "显示器",
      location: "仓库",
      custodianId: handle.store.pos.get(po.id)?.applicantId,
    });
    assert.equal(recarded.status, 200, JSON.stringify(recarded.body));
    assert.equal(handle.store.pos.get(po.id)?.dispositionDone, true);

    assert.equal((await call(app, people.finance, "POST", `/api/po/${po.id}/undo-disposition`, { reason: "越权" })).status, 403);
  } finally {
    await app.close();
  }
});

test("②-2 财务可以退回事前加签，改完重走部门与加签后再提报销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "加签退回夹具",
      amount: "5000.00",
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    const preId = pre.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${preId}/submit`)).status, 200);
    const dept = await call(app, people.dept, "POST", `/api/pre/${preId}/dept-approve`);
    assert.equal(dept.status, 200, JSON.stringify(dept.body));
    // 部门批完先由行政比价，比价登记完才轮到财务加签。
    assert.equal(dept.body.status, "rfq_pending");
    assert.equal(dept.body.financeGate, "required");
    await clearPreRfq(app, people, preId);

    // 加签前不能提报销。
    const early = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: preId,
      purpose: "抢跑",
      amount: "100.00",
      invoiceNos: ["EXP-RB-EARLY"],
      employeeAccount: "62220001",
    });
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "PRE_NOT_APPROVED");

    const noReason = await call(app, people.finance, "POST", `/api/pre/${preId}/cosign-reject`, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");

    const rejected = await call(app, people.finance, "POST", `/api/pre/${preId}/cosign-reject`, {
      reason: "金额超过额度",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.financeGate, "pending");
    assert.equal(handle.store.pres.get(preId)?.status, "rejected");

    // 改小金额后重新提交：部门批完还要财务加签，加签通过才能提报销。
    const edited = await call(app, people.applicant, "POST", `/api/pre/${preId}/update`, {
      deptId: "D-ADMIN",
      purpose: "加签退回后改单",
      amount: "3000.00",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.rejectReason, "金额超过额度");
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${preId}/submit`)).status, 200);
    const again = await call(app, people.dept, "POST", `/api/pre/${preId}/dept-approve`);
    assert.equal(again.body.status, "rfq_pending");
    await clearPreRfq(app, people, preId);
    const cosigned = await call(app, people.finance, "POST", `/api/pre/${preId}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
    assert.equal(cosigned.body.status, "approved");

    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: preId,
      purpose: "加签通过后提报销",
      amount: "3000.00",
      invoiceNos: ["EXP-RB-1"],
      employeeAccount: "62220001",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
    assert.equal(handle.store.pres.get(preId)?.consumedByExpenseId, created.body.id);
  } finally {
    await app.close();
  }
});

test("①-P5 / ①-P6 预付可退回，①-P8 核销可撤销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "prepay" });
    const created = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "40.00",
      proforma: { invoiceNo: "PF-RB", amount: "40.00", tax: "0.00" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const prepayId = created.body.id as string;

    assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/prepay/${prepayId}/dept-approve`)).status, 200);

    const p5NoReason = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-reject`, {});
    assert.equal(p5NoReason.status, 400);
    const p5 = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-reject`, { reason: "预付比例不对" });
    assert.equal(p5.status, 200, JSON.stringify(p5.body));
    assert.equal(p5.body.status, "rejected");

    assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/prepay/${prepayId}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-approve`)).status, 200);

    const p6 = await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/pay-reject`, { reason: "收款户名不符" });
    assert.equal(p6.status, 200, JSON.stringify(p6.body));
    assert.equal(p6.body.status, "rejected");

    assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/prepay/${prepayId}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-approve`)).status, 200);
    assert.equal((await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/pay`, { bankRef: "BANK-RB" })).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue`, { voucherRef: "VCH-RB" })).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue-undo`, {})).status, 400);
    const accrueUndone = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue-undo`, { reason: "凭证号写错" });
    assert.equal(accrueUndone.status, 200, JSON.stringify(accrueUndone.body));
    assert.equal(accrueUndone.body.status, "paid");
    assert.equal(handle.store.pos.get(po.id)?.status, "awaiting_prepay");
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue`, { voucherRef: "VCH-RB" })).status, 200);
    assert.equal(handle.store.pos.get(po.id)?.status, "awaiting_receipt");
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 200);
    assert.equal(
      (
        await call(app, people.finance, "POST", "/api/invoices", {
          poId: po.id,
          invoiceNo: "INV-RB-3",
          invoiceType: "special",
          amount: "40.00",
          tax: "0.00",
        })
      ).status,
      200,
    );
    assert.equal((await call(app, people.finance, "POST", "/api/matches", { poId: po.id })).status, 200);
    const settled = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle`);
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.status, "settled_equal");
    assert.equal(handle.store.pos.get(po.id)?.status, "closed");

    const noReason = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle-undo`, {});
    assert.equal(noReason.status, 400);

    const undone = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle-undo`, { reason: "发票号码重开" });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.status, "awaiting_delivery");
    assert.equal(handle.store.pos.get(po.id)?.status, "matched");
    assert.equal(handle.store.pos.get(po.id)?.reserveStatus, "hard");
    const live = [...handle.store.settles.values()].filter((row) => row.prepayId === prepayId && row.status !== "reset");
    assert.equal(live.length, 0);

    const resettled = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle`);
    assert.equal(resettled.status, 200, JSON.stringify(resettled.body));
    assert.equal(resettled.body.status, "settled_equal");
  } finally {
    await app.close();
  }
});
