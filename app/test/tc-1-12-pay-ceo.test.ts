import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { FIXTURE_THRESHOLDS, auditsOf, boot, call, issueTermsPo, loginActors } from "./helpers.js";

async function readyPayment(
  app: FastifyInstance,
  people: Awaited<ReturnType<typeof loginActors>>,
  unitPrice: string,
  invoiceNo: string,
) {
  const po = await issueTermsPo(app, people, {
    unitPrice,
    paymentTerms: "after_delivery",
    purpose: "付款矩阵夹具",
  });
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
  const requested = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  return { po, payment: requested.body as { id: string; amount: string } };
}

test("TC-①-12 付款达总经理档须总经理批准后才能出纳付款", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_CAPEX: "100000.00" } });
  try {
    const people = await loginActors(app);
    const { po, payment } = await readyPayment(app, people, "40000.00", "INV-PAY-CEO");
    assert.equal(payment.amount, "40000.00");

    const financeApproved = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-approve`);
    assert.equal(financeApproved.status, 200, JSON.stringify(financeApproved.body));
    assert.equal(financeApproved.body.status, "finance_approved");
    assert.equal(financeApproved.body.ceoGate, "required");
    assert.equal(financeApproved.body.ceoApproverId, null);

    const tooEarly = await call(app, people.cashier, "POST", `/api/payments/${payment.id}/pay`, { bankRef: "BANK-CEO-EARLY" });
    assert.equal(tooEarly.status, 409);
    assert.equal(tooEarly.body.error, "INVALID_STATE");
    assert.equal(handle.store.payments.get(payment.id)?.status, "finance_approved");
    assert.equal(handle.store.payments.get(payment.id)?.payerId, null);

    const ceoApproved = await call(app, people.ceo, "POST", `/api/payments/${payment.id}/ceo-approve`);
    assert.equal(ceoApproved.status, 200, JSON.stringify(ceoApproved.body));
    assert.equal(ceoApproved.body.status, "ceo_approved");
    assert.equal(ceoApproved.body.ceoGate, "approved");
    assert.equal(ceoApproved.body.ceoApproverId, people.ceo.user.id);

    const paid = await call(app, people.cashier, "POST", `/api/payments/${payment.id}/pay`, { bankRef: "BANK-PAY-CEO" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    assert.equal(handle.store.pos.get(po.id)?.status, "paid");
    assert.ok(auditsOf(handle, "PAY", payment.id).some((row) => row.comment.includes("总经理批准付款")));
  } finally {
    await app.close();
  }
});

test("TC-①-12 未达总经理档时跳过并留审计，出纳可直接付款", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_CAPEX: "100000.00" } });
  try {
    const people = await loginActors(app);
    const { payment } = await readyPayment(app, people, "5000.00", "INV-PAY-LOW");

    const financeApproved = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-approve`);
    assert.equal(financeApproved.status, 200, JSON.stringify(financeApproved.body));
    assert.equal(financeApproved.body.status, "finance_approved");
    assert.equal(financeApproved.body.ceoGate, "skipped");
    const skip = auditsOf(handle, "PAY", payment.id).find(
      (row) => row.skipped && row.skippedReason === "below_threshold",
    );
    assert.ok(skip);
    assert.match(skip.comment, /未达付款总经理档/);

    const ceoRejected = await call(app, people.ceo, "POST", `/api/payments/${payment.id}/ceo-approve`);
    assert.equal(ceoRejected.status, 409);

    const paid = await call(app, people.cashier, "POST", `/api/payments/${payment.id}/pay`, { bankRef: "BANK-PAY-LOW" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("TC-①-12 财务或总经理驳回后采购单回到已匹配，可重新发起", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_CAPEX: "100000.00" } });
  try {
    const people = await loginActors(app);
    const { po, payment } = await readyPayment(app, people, "40000.00", "INV-PAY-REJECT");

    const noReason = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-reject`, {});
    assert.equal(noReason.status, 400);

    const financeRejected = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-reject`, {
      reason: "预算科目待确认",
    });
    assert.equal(financeRejected.status, 200, JSON.stringify(financeRejected.body));
    assert.equal(financeRejected.body.status, "rejected");
    assert.equal(financeRejected.body.rejectReason, "预算科目待确认");
    assert.equal(handle.store.pos.get(po.id)?.status, "matched");

    const again = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.notEqual(again.body.id, payment.id);
    assert.equal((await call(app, people.finance, "POST", `/api/payments/${again.body.id}/finance-approve`)).status, 200);

    const ceoRejected = await call(app, people.ceo, "POST", `/api/payments/${again.body.id}/ceo-reject`, {
      reason: "付款计划推迟",
    });
    assert.equal(ceoRejected.status, 200, JSON.stringify(ceoRejected.body));
    assert.equal(ceoRejected.body.status, "rejected");
    assert.equal(ceoRejected.body.rejectReason, "付款计划推迟");
    assert.equal(handle.store.pos.get(po.id)?.status, "matched");

    const third = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(third.status, 200, JSON.stringify(third.body));
  } finally {
    await app.close();
  }
});

test("TC-①-12 付款总经理档未配置时财务批准不改状态", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_CAPEX: "100000.00", THR_CNY_PAY: null } });
  try {
    const people = await loginActors(app);
    const { payment } = await readyPayment(app, people, "40000.00", "INV-PAY-NOTH");
    const approved = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-approve`);
    assert.equal(approved.status, 422);
    assert.equal(approved.body.error, "THRESHOLD_NOT_CONFIGURED");
    assert.equal(handle.store.payments.get(payment.id)?.status, "submitted");
    assert.equal(handle.store.payments.get(payment.id)?.financeApproverId, null);
  } finally {
    await app.close();
  }
});
