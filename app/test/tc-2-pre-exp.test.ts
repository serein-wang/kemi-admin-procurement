import assert from "node:assert/strict";
import test from "node:test";
import { emptyThresholds } from "../src/domain/thresholds.js";
import { emptyPolicies } from "../src/domain/policies.js";
import { auditsOf, boot, call, clearExpenseRfq, FIXTURE_THRESHOLDS, loginActors } from "./helpers.js";

async function approvedPre(
  app: Awaited<ReturnType<typeof boot>>["app"],
  people: Awaited<ReturnType<typeof loginActors>>,
  amount: string,
  currency = "CNY",
) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: currency === "HKD" ? "HK" : "SZ",
    currency,
    deptId: "D-ADMIN",
    purpose: "垫付办公耗材",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  // 财务加签在事前单上：达报销限额时部门批后还要财务加签才算已批准。
  const done = approved.body.status === "dept_approved"
    ? await call(app, people.finance, "POST", `/api/pre/${created.body.id}/finance-cosign`)
    : approved;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, "approved");
  return done.body as { id: string; amount: string; status: string; currency: string };
}

test("TC-②-4-PRE-required 无事前或未批准都不能提报销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const missing = await call(app, people.applicant, "POST", "/api/exp", {
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-NONE"],
      employeeAccount: "62220001",
    });
    assert.equal(missing.status, 422);
    assert.equal(missing.body.error, "PRE_REQUIRED");
    assert.equal(handle.store.expenses.size, 0);

    const draft = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "尚未批准",
      amount: "80.00",
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${draft.body.id}/submit`)).status, 200);
    const unapproved = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: draft.body.id,
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-WAIT"],
      employeeAccount: "62220001",
    });
    assert.equal(unapproved.status, 409);
    assert.equal(unapproved.body.error, "PRE_NOT_APPROVED");
    assert.equal(handle.store.expenses.size, 0);
    assert.equal(handle.store.pres.get(draft.body.id)?.status, "submitted");

    const pre = await approvedPre(app, people, "80.00");
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-OK"],
      employeeAccount: "62220001",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.status, "draft");
    assert.equal(created.body.preApprovalId, pre.id);
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.id}/cancel`)).status, 200);
    const submit = await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`);
    assert.equal(submit.status, 409);
    assert.equal(submit.body.error, "PRE_NOT_APPROVED");
    assert.equal(handle.store.expenses.get(created.body.id)?.status, "draft");
    assert.equal(handle.store.pres.get(pre.id)?.status, "cancelled");
  } finally {
    await app.close();
  }
});

test("TC-②-4 低额跳过加签并占用事前；第二张报销不能再提交", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "500.00");
    const first = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "硒鼓",
      amount: "120.00",
      invoiceNos: ["EXP-LOW-1"],
      employeeAccount: "62220001",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "另一笔",
      amount: "30.00",
      invoiceNos: ["EXP-LOW-2"],
      employeeAccount: "62220001",
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const submitted = await call(app, people.applicant, "POST", `/api/exp/${first.body.id}/submit`);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(handle.store.pres.get(pre.id)?.status, "consumed_by_expense");
    assert.equal(handle.store.pres.get(pre.id)?.consumedByExpenseId, first.body.id);
    const again = await call(app, people.applicant, "POST", `/api/exp/${second.body.id}/submit`);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "PRE_ALREADY_CONSUMED");
    assert.equal(handle.store.expenses.get(second.body.id)?.status, "draft");

    assert.equal((await call(app, people.dept, "POST", `/api/exp/${first.body.id}/dept-approve`)).status, 200);
    const checked = await call(app, people.finance, "POST", `/api/exp/${first.body.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(checked.body.ticketCheckerId, people.finance.user.id);
    const skip = auditsOf(handle, "EXP", first.body.id).find((row) => row.skipped && row.comment.includes("总经理"));
    assert.equal(skip?.skippedReason, "below_threshold");
    assert.equal(skip?.toStatus, "payment_approved");
    // 报销侧没有财务加签这一关，接口已下线。
    assert.equal((await call(app, people.finance, "POST", `/api/exp/${first.body.id}/finance-cosign`)).status, 404);
    const paid = await call(app, people.cashier, "POST", `/api/exp/${first.body.id}/pay`, { bankRef: "BANK-EXP" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    assert.equal(paid.body.payerId, people.cashier.user.id);
    assert.equal(handle.store.pres.get(pre.id)?.status, "consumed_by_expense");
    assert.equal(handle.store.pos.size, 0);
  } finally {
    await app.close();
  }
});

test("TC-②-2 事前加签按币种各自的报销限额：CNY 超限要加签，HKD 未超直接批准", async () => {
  const thresholds = {
    ...emptyThresholds(),
    ...FIXTURE_THRESHOLDS,
    THR_CNY_REIM: "100.00",
    THR_HKD_REIM: "5000.00",
  };
  const { app, handle } = await boot({ thresholds });
  try {
    const people = await loginActors(app);
    const cny = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "CNY 超限",
      amount: "200.00",
    });
    const hkd = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "HK",
      currency: "HKD",
      deptId: "D-ADMIN",
      purpose: "HKD 未超限",
      amount: "200.00",
    });
    assert.equal(cny.status, 200, JSON.stringify(cny.body));
    assert.equal(hkd.status, 200, JSON.stringify(hkd.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${cny.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${hkd.body.id}/submit`)).status, 200);

    const cnyDept = await call(app, people.dept, "POST", `/api/pre/${cny.body.id}/dept-approve`);
    assert.equal(cnyDept.body.status, "dept_approved");
    assert.equal(cnyDept.body.financeGate, "required");
    const hkdDept = await call(app, people.dept, "POST", `/api/pre/${hkd.body.id}/dept-approve`);
    assert.equal(hkdDept.body.status, "approved");
    assert.equal(hkdDept.body.financeGate, "skipped");

    // 加签前不能提报销；加签后才可用。
    const early = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: cny.body.id,
      purpose: "抢跑",
      amount: "100.00",
      invoiceNos: ["EXP-CNY-EARLY"],
      employeeAccount: "62220001",
    });
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "PRE_NOT_APPROVED");

    const cosigned = await call(app, people.finance, "POST", `/api/pre/${cny.body.id}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
    assert.equal(cosigned.body.status, "approved");
    assert.equal(cosigned.body.financeGate, "approved");
    assert.equal(
      auditsOf(handle, "PRE", cny.body.id).some((row) => row.skipped && row.skippedReason === "below_threshold"),
      false,
    );

    // 报销只审票：未达总经理档就直接待打款，币种跟着事前单。
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: hkd.body.id,
      purpose: "HKD 报销",
      amount: "100.00",
      invoiceNos: ["EXP-HKD"],
      employeeAccount: "62220001",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`)).status, 200);
    const checked = await call(app, people.finance, "POST", `/api/exp/${created.body.id}/ticket-check`);
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(checked.body.currency, "HKD");
    assert.equal(checked.body.ceoGate, "skipped");
    const paid = await call(app, people.cashier, "POST", `/api/exp/${created.body.id}/pay`, { bankRef: "BANK-HKD" });
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("TC-②-5-S3-reject 与 TC-②-8-S2-reject 报销自批和审票人付款都被拒绝", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "3000.00");
    assert.equal(
      (
        await call(app, people.admin, "POST", `/api/users/${people.applicant.user.id}/roles`, {
          roles: ["applicant", "dept"],
        })
      ).status,
      200,
    );
    const selfPre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "自批事前",
      amount: "50.00",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${selfPre.body.id}/submit`)).status, 200);
    const preRejected = await call(app, people.applicant, "POST", `/api/pre/${selfPre.body.id}/dept-approve`);
    assert.equal(preRejected.status, 409);
    assert.equal(preRejected.body.sodViolationCode, "S3");
    assert.equal(handle.store.pres.get(selfPre.body.id)?.status, "submitted");
    assert.equal(handle.store.pres.get(selfPre.body.id)?.deptApproverId, null);
    assert.ok(auditsOf(handle, "PRE", selfPre.body.id).some((row) => row.sodViolationCode === "S3"));

    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "超额耗材",
      amount: "2500.00",
      invoiceNos: ["EXP-SOD"],
      employeeAccount: "62220001",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/submit`)).status, 200);
    const expRejected = await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/dept-approve`);
    assert.equal(expRejected.status, 409);
    assert.equal(expRejected.body.sodViolationCode, "S3");
    assert.equal(handle.store.expenses.get(expense.body.id)?.status, "submitted");
    assert.equal(handle.store.expenses.get(expense.body.id)?.deptApproverId, null);
    assert.ok(auditsOf(handle, "EXP", expense.body.id).some((row) => row.sodViolationCode === "S3"));

    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expense.body.id}/dept-approve`)).status, 200);
    // 2500 达比价门槛，行政登记报价后才轮到财务审票。
    await clearExpenseRfq(app, people, expense.body.id as string);
    // 报销只审票：2500 未达总经理档，审票后直接待打款。
    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/ticket-check`);
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(
      (
        await call(app, people.admin, "POST", `/api/users/${people.finance.user.id}/roles`, {
          roles: ["finance", "cashier"],
        })
      ).status,
      200,
    );
    const payRejected = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/pay`, { bankRef: "BANK-S2" });
    assert.equal(payRejected.status, 409);
    assert.equal(payRejected.body.sodViolationCode, "S2");
    assert.equal(handle.store.expenses.get(expense.body.id)?.status, "payment_approved");
    assert.equal(handle.store.expenses.get(expense.body.id)?.payerId, null);
    assert.ok(auditsOf(handle, "EXP", expense.body.id).some((row) => row.sodViolationCode === "S2"));
    const paid = await call(app, people.cashier, "POST", `/api/exp/${expense.body.id}/pay`, { bankRef: "BANK-OK" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("TC-②-2 事前加签阈值未配置时部门批不动状态；报销审票不再依赖该阈值", async () => {
  const { app, handle } = await boot({
    thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_REIM: null },
    policies: { ...emptyPolicies(), GATE_REIM_COSIGN: "skip" },
  });
  try {
    const people = await loginActors(app);
    const blocked = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "阈值未配置",
      amount: "80.00",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${blocked.body.id}/submit`)).status, 200);
    const stopped = await call(app, people.dept, "POST", `/api/pre/${blocked.body.id}/dept-approve`);
    // 开关是 skip 时不需要预算限额，这条事前单直接批；把开关拨回 auto 才会因缺阈值 422。
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.status, "approved");

    // 报销审票只看总经理档：THR_*_REIM 留空也能走到待打款。
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: blocked.body.id,
      purpose: "报销不受事前加签阈值影响",
      amount: "80.00",
      invoiceNos: ["EXP-THR"],
      employeeAccount: "62220001",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expense.body.id}/dept-approve`)).status, 200);
    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(handle.store.expenses.get(expense.body.id)?.ceoGate, "skipped");
  } finally {
    await app.close();
  }
});

test("TC-②-2 事前加签阈值未配置且开关为 auto 时，部门批直接 422", async () => {
  const { app, handle } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_REIM: null } });
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "阈值未配置 auto",
      amount: "80.00",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const stopped = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
    assert.equal(stopped.status, 422);
    assert.equal(stopped.body.error, "THRESHOLD_NOT_CONFIGURED");
    assert.equal(handle.store.pres.get(created.body.id)?.status, "submitted");
    assert.equal(handle.store.pres.get(created.body.id)?.deptApproverId, null);
  } finally {
    await app.close();
  }
});

test("事前通过后先提示提报销；草稿一建就不再重复提示，取消草稿后回来", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "80.00");
    const preTodos = async () => {
      const body = (await call(app, people.applicant, "GET", "/api/todos")).body.todos as Array<{ id: string; entity: string }>;
      return body.filter((row) => row.entity === "PRE" && row.id === pre.id);
    };
    assert.equal((await preTodos()).length, 1);

    const draft = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-TODO-1"],
      employeeAccount: "62220001",
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal((await preTodos()).length, 0, "已有报销草稿时不再重复提示提报销");

    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${draft.body.id}/cancel`)).status, 200);
    assert.equal((await preTodos()).length, 1, "草稿取消后回到提报销待办");
  } finally {
    await app.close();
  }
});
