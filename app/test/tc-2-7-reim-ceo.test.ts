import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ExpenseClaim, PreApproval } from "../src/domain/types.js";
import { FIXTURE_THRESHOLDS, approvePreFully, auditsOf, boot, call, clearPreRfq, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

/** 事前：建单 → 提交 → 部门通过 → 比价（达门槛时）→ 财务加签（达限额时）。 */
async function approvedPre(app: FastifyInstance, people: People, amount: string, currency = "CNY") {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: currency === "HKD" ? "HK" : "SZ",
    currency,
    deptId: "D-ADMIN",
    purpose: "报销总经理档夹具",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await approvePreFully(app, people, created.body.id as string);
  assert.equal(approved.status, "approved");
  return (await call(app, people.finance, "GET", `/api/pre/${created.body.id}`)).body as PreApproval;
}

/** 报销：建单 → 提交 → 部门通过 → 财务审票（报销没有财务加签这一关）。 */
async function checkedExpense(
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
    capexChoice: "expense",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
  assert.equal((await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`)).status, 200);
  const checked = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/ticket-check`);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  return checked.body as ExpenseClaim;
}

test("TC-②-2 事前达报销限额：部门通过后等财务加签，加签前不能提报销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "大额垫付",
      amount: "15000.00",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const dept = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
    assert.equal(dept.status, 200, JSON.stringify(dept.body));
    // 部门批完先过行政比价（申请环节核对市场价），比价登记完才轮到财务加签。
    assert.equal(dept.body.status, "rfq_pending");
    assert.equal(dept.body.rfqRequired, true);
    assert.equal(dept.body.financeGate, "required");
    assert.equal(dept.body.deptApproverId, people.dept.user.id);
    const rfqTodo = (await call(app, people.admin, "GET", "/api/todos")).body.todos.find(
      (row: { id: string }) => row.id === created.body.id,
    );
    assert.ok(rfqTodo, "行政待办里要有这张事前单的比价");
    assert.equal(rfqTodo.step, "行政专员比价");
    await clearPreRfq(app, people, created.body.id as string);
    const afterRfq = await call(app, people.finance, "GET", `/api/pre/${created.body.id}`);
    assert.equal(afterRfq.body.status, "dept_approved", "比价完才等财务加签");

    // 财务加签是部门批后的下一关：加签之前这张事前单不算已批准，不能提报销。
    const early = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: created.body.id,
      purpose: "加签前抢跑",
      amount: "100.00",
      invoiceNos: ["EXP-PRE-EARLY"],
      employeeAccount: "62220001",
    });
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "PRE_NOT_APPROVED");

    const financeTodo = (await call(app, people.finance, "GET", "/api/todos")).body.todos.find(
      (row: { id: string }) => row.id === created.body.id,
    );
    assert.ok(financeTodo, "财务待办里要有这张事前单的加签");
    assert.equal(financeTodo.entity, "PRE");
    assert.equal(financeTodo.queue, "finance");
    assert.equal(financeTodo.step, "财务加签");

    const cosigned = await call(app, people.finance, "POST", `/api/pre/${created.body.id}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
    assert.equal(cosigned.body.status, "approved");
    assert.equal(cosigned.body.financeGate, "approved");
    assert.equal(cosigned.body.financeCosignerId, people.finance.user.id);
    assert.equal(
      auditsOf(handle, "PRE", created.body.id).some((row) => row.toStatus === "approved" && row.comment.includes("财务加签")),
      true,
    );

    // 加签通过后先反馈申请人「审批通过，可以安排采购」，确认安排采购后才进入提报销。
    const feedbackTodo = (await call(app, people.applicant, "GET", "/api/todos")).body.todos.find(
      (row: { id: string }) => row.id === created.body.id,
    );
    assert.ok(feedbackTodo);
    assert.equal(feedbackTodo.queue, "applicant");
    assert.equal(feedbackTodo.step, "审批通过，可以安排采购");
    const arranged = await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/arrange-purchase`, {});
    assert.equal(arranged.status, 200, JSON.stringify(arranged.body));
    assert.ok(arranged.body.purchaseArrangedAt);
    const applicantTodo = (await call(app, people.applicant, "GET", "/api/todos")).body.todos.find(
      (row: { id: string }) => row.id === created.body.id,
    );
    assert.ok(applicantTodo);
    assert.equal(applicantTodo.queue, "applicant");
    assert.match(applicantTodo.step, /提报销/);
  } finally {
    await app.close();
  }
});

test("TC-②-2 事前未达报销限额：部门通过即已批准，跳过财务加签", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "小额垫付",
      amount: "500.00",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const dept = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
    assert.equal(dept.body.status, "approved");
    assert.equal(dept.body.financeGate, "skipped");
    const skip = auditsOf(handle, "PRE", created.body.id).find((row) => row.skipped);
    assert.equal(skip?.skippedReason, "below_threshold");
    assert.equal(skip?.toStatus, "approved");

    // 不需要加签的单子，财务那边也没有待办。
    const financeTodos = (await call(app, people.finance, "GET", "/api/todos")).body.todos.filter(
      (row: { id: string }) => row.id === created.body.id,
    );
    assert.equal(financeTodos.length, 0);
  } finally {
    await app.close();
  }
});

test("TC-②-2 财务加签退回必须写理由，退回后回到申请人并可重走部门加签", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "加签退回",
      amount: "12000.00",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`)).status, 200);
    await clearPreRfq(app, people, created.body.id as string);

    const noReason = await call(app, people.finance, "POST", `/api/pre/${created.body.id}/cosign-reject`, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");

    const rejected = await call(app, people.finance, "POST", `/api/pre/${created.body.id}/cosign-reject`, {
      reason: "预算科目不对",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.financeGate, "pending");
    assert.equal(rejected.body.deptApproverId, null);
    assert.equal(rejected.body.rejectReason, "预算科目不对");
    assert.equal(handle.store.pres.get(created.body.id)?.status, "rejected");

    // 改完重新提交，部门与财务依次再过一遍。
    const updated = await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/update`, {
      deptId: "D-ADMIN",
      purpose: "加签退回后改单",
      amount: "9000.00",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const again = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
    // 比价判定跟着新金额重走一遍：9000 仍达门槛，先比价再等加签。
    assert.equal(again.body.status, "rfq_pending");
    assert.equal(again.body.rfqRequired, true);
    await clearPreRfq(app, people, created.body.id as string);
    assert.equal(
      (await call(app, people.finance, "POST", `/api/pre/${created.body.id}/finance-cosign`)).body.status,
      "approved",
    );
  } finally {
    await app.close();
  }
});

test("TC-②-7 报销达总经理档：审票后直接上总经理，出纳不能抢跑", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "15000.00");
    const expense = await checkedExpense(app, people, pre.id, "12000.00", "EXP-CEO-1");
    assert.equal(expense.status, "ticket_checked");
    assert.equal(expense.ceoGate, "required");
    assert.equal(expense.ceoApproverId, null);
    // 报销单上没有财务加签状态，审票后就看总经理档。
    assert.equal(Object.prototype.hasOwnProperty.call(expense, "financeGate"), false);

    const tooEarly = await call(app, people.cashier, "POST", `/api/exp/${expense.id}/pay`, { bankRef: "EXP-CEO-EARLY" });
    assert.equal(tooEarly.status, 409);
    assert.equal(handle.store.expenses.get(expense.id)?.status, "ticket_checked");
    assert.equal(handle.store.expenses.get(expense.id)?.payerId, null);

    // 旧接口已下线：报销侧不再有财务加签。
    assert.equal((await call(app, people.finance, "POST", `/api/exp/${expense.id}/finance-cosign`)).status, 404);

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

test("TC-②-7 报销未达总经理档：审票后直接待打款", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "6000.00");
    const expense = await checkedExpense(app, people, pre.id, "5000.00", "EXP-CEO-LOW");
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
    const expense = await checkedExpense(app, people, pre.id, "12000.00", "EXP-CEO-REJ");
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

test("TC-②-7 报销总经理档未配置时审票不改状态", async () => {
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
      capexChoice: "expense",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`)).status, 200);

    const checked = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/ticket-check`);
    assert.equal(checked.status, 422);
    assert.equal(checked.body.error, "THRESHOLD_NOT_CONFIGURED");
    assert.equal(handle.store.expenses.get(created.body.id)?.status, "dept_approved");
    assert.equal(handle.store.expenses.get(created.body.id)?.ticketCheckerId, null);
  } finally {
    await app.close();
  }
});
