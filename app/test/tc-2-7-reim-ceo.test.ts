import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ExpenseClaim } from "../src/domain/types.js";
import {
  FIXTURE_THRESHOLDS,
  auditsOf,
  boot,
  call,
  loginActors,
} from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function approvedPre(app: FastifyInstance, people: People, amount: string) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "报销总经理档夹具",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body as { id: string };
}

async function toFinanceCosigned(
  app: FastifyInstance,
  people: People,
  preId: string,
  amount: string,
  invoiceNo: string,
) {
  const created = await call(app, people.applicant, "POST", "/api/exp", {
    preApprovalId: preId,
    purpose: "报销总经理档",
    amount,
    invoiceNos: [invoiceNo],
    employeeAccount: "62220001",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
  assert.equal((await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`)).status, 200);
  const checked = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/ticket-check`);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.status, "ticket_checked");
  assert.equal(checked.body.financeGate, "required");
  const cosigned = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/finance-cosign`);
  assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
  return cosigned.body as ExpenseClaim;
}

test("TC-②-7 报销达总经理档时财务加签后须总经理批准", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "15000.00");
    const expense = await toFinanceCosigned(app, people, pre.id, "12000.00", "EXP-CEO-1");
    assert.equal(expense.status, "finance_cosigned");
    assert.equal(expense.financeGate, "approved");
    assert.equal(expense.ceoGate, "required");
    assert.equal(expense.ceoApproverId, null);

    const tooEarly = await call(app, people.cashier, "POST", `/api/exp/${expense.id}/pay`, { bankRef: "EXP-CEO-EARLY" });
    assert.equal(tooEarly.status, 409);
    assert.equal(handle.store.expenses.get(expense.id)?.status, "finance_cosigned");
    assert.equal(handle.store.expenses.get(expense.id)?.payerId, null);

    const ceoApproved = await call(app, people.ceo, "POST", `/api/exp/${expense.id}/ceo-approve`);
    assert.equal(ceoApproved.status, 200, JSON.stringify(ceoApproved.body));
    assert.equal(ceoApproved.body.status, "payment_approved");
    assert.equal(ceoApproved.body.ceoGate, "approved");
    assert.equal(ceoApproved.body.ceoApproverId, people.ceo.user.id);

    const paid = await call(app, people.cashier, "POST", `/api/exp/${expense.id}/pay`, { bankRef: "EXP-CEO-BANK" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("TC-②-7 超额但未达总经理档时加签后直接待付款", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "6000.00");
    const expense = await toFinanceCosigned(app, people, pre.id, "5000.00", "EXP-CEO-LOW");
    assert.equal(expense.status, "payment_approved");
    assert.equal(expense.ceoGate, "skipped");
    const skip = auditsOf(handle, "EXP", expense.id).find(
      (row) => row.skipped && row.skippedReason === "below_threshold" && row.comment.includes("总经理"),
    );
    assert.ok(skip);

    const paid = await call(app, people.cashier, "POST", `/api/exp/${expense.id}/pay`, { bankRef: "EXP-CEO-LOW-BANK" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
  } finally {
    await app.close();
  }
});

test("TC-②-7 总经理驳回报销后回到申请人，事前申请恢复", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "15000.00");
    const expense = await toFinanceCosigned(app, people, pre.id, "12000.00", "EXP-CEO-REJ");
    assert.equal(handle.store.pres.get(pre.id)?.status, "consumed_by_expense");

    const noReason = await call(app, people.ceo, "POST", `/api/exp/${expense.id}/ceo-reject`, {});
    assert.equal(noReason.status, 400);

    const rejected = await call(app, people.ceo, "POST", `/api/exp/${expense.id}/ceo-reject`, {
      reason: "预算超支，暂缓",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.rejectReason, "预算超支，暂缓");
    assert.equal(handle.store.pres.get(pre.id)?.status, "approved");
    assert.equal(handle.store.pres.get(pre.id)?.consumedByExpenseId, null);
  } finally {
    await app.close();
  }
});

test("TC-②-7 报销总经理档未配置时财务加签不改状态", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_REIM_CEO: null } });
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "15000.00");
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "阈值未配置",
      amount: "12000.00",
      invoiceNos: ["EXP-CEO-NOTH"],
      employeeAccount: "62220001",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/exp/${created.body.id}/ticket-check`)).status, 200);

    const cosigned = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/finance-cosign`);
    assert.equal(cosigned.status, 422);
    assert.equal(cosigned.body.error, "THRESHOLD_NOT_CONFIGURED");
    assert.equal(handle.store.expenses.get(created.body.id)?.status, "ticket_checked");
    assert.equal(handle.store.expenses.get(created.body.id)?.financeCosignerId, null);
    assert.equal(handle.store.expenses.get(created.body.id)?.financeGate, "required");
  } finally {
    await app.close();
  }
});
