import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ExpenseClaim } from "../src/domain/types.js";
import { emptyPolicies } from "../src/domain/policies.js";
import { FIXTURE_THRESHOLDS, auditsOf, boot, call, loginActors } from "./helpers.js";

/**
 * 报销侧的行政比价（②-5a）：员工已经垫付，行政按市场报价核对价格是否合理。
 * 只有报销金额达 THR_*_RFQ 才有这一关，未达门槛在部门批完直接跳过。
 */

type People = Awaited<ReturnType<typeof loginActors>>;

const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/** 事前：建单 → 提交 → 部门通过；超报销限额时再走财务加签。 */
async function approvedPre(app: FastifyInstance, people: People, amount: string, currency = "CNY") {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: currency === "HKD" ? "HK" : "SZ",
    currency,
    deptId: "D-ADMIN",
    purpose: "报销比价夹具",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  if (approved.body.status === "dept_approved") {
    const cosigned = await call(app, people.finance, "POST", `/api/pre/${created.body.id}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
    assert.equal(cosigned.body.status, "approved");
  }
  assert.equal(approved.body.status === "approved" || approved.body.status === "dept_approved", true);
  return approved.body as { id: string; status: string };
}

/** 报销：建单 → 提交 → 部门通过，停在部门批完（比价判定就在这一步）。 */
async function submittedExpense(
  app: FastifyInstance,
  people: People,
  preId: string,
  amount: string,
  invoiceNo: string,
) {
  const created = await call(app, people.applicant, "POST", "/api/exp", {
    preApprovalId: preId,
    purpose: "垫付耗材",
    amount,
    invoiceNos: [invoiceNo],
    employeeAccount: "62220001",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/exp/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body as ExpenseClaim;
}

async function adminTodoOf(app: FastifyInstance, people: People, expenseId: string) {
  const res = await call(app, people.admin, "GET", "/api/todos");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.todos as Array<Record<string, string>>).find((row) => row.id === expenseId);
}

test("TC-②-5a 未达比价门槛：部门批完直接跳到财务审票，行政没有这一单的待办", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "500.00");
    const expense = await submittedExpense(app, people, pre.id, "120.00", "EXP-RFQ-LOW");

    assert.equal(expense.status, "dept_approved");
    assert.equal(expense.rfqRequired, false);
    assert.equal(expense.rfqGate, "skipped");
    assert.equal(expense.rfqDone, false);

    const skip = auditsOf(handle, "EXP", expense.id).find(
      (row) => row.skipped && row.skippedReason === "below_threshold",
    );
    assert.ok(skip, "未达门槛要留一条跳过审计");
    assert.match(String(skip.comment), /比价/);
    assert.equal(skip.toStatus, "dept_approved");

    assert.equal(await adminTodoOf(app, people, expense.id), undefined, "跳过比价时行政不该收到待办");

    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
  } finally {
    await app.close();
  }
});

test("TC-②-5a 达比价门槛：财务审票要先等行政比价，登记后记清家数与最低价", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "5000.00");
    const expense = await submittedExpense(app, people, pre.id, "1500.00", "EXP-RFQ-HIGH");

    assert.equal(expense.status, "rfq_pending");
    assert.equal(expense.rfqRequired, true);
    assert.equal(expense.rfqGate, "required");
    assert.equal(expense.rfqCheckedById, null);

    // 比价没登记之前，财务不能抢跑审票。
    const early = await call(app, people.finance, "POST", `/api/exp/${expense.id}/ticket-check`);
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "RFQ_REQUIRED");

    const todo = await adminTodoOf(app, people, expense.id);
    assert.ok(todo, "行政待办里要有这单的比价");
    assert.equal(todo.entity, "EXP");
    assert.equal(todo.queue, "admin");
    assert.equal(todo.step, "行政专员比价");
    // 比价要填报价表：不给一键动作，待办卡片直接换成报销单据卡片（表单与按钮都在待办里）。
    assert.equal(todo.action, undefined);
    assert.equal(todo.actionLabel, undefined);

    // 不足 3 家必须写原因。
    const noReason = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", amount: "1400.00" },
        { vendorName: "供应商乙", amount: "1450.00" },
      ],
    });
    assert.equal(noReason.status, 422);
    assert.equal(noReason.body.error, "RFQ_SHORT_REASON_REQUIRED");

    const quoted = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", amount: "1400.00" },
        { vendorName: "供应商乙", amount: "1450.00" },
      ],
      shortQuoteReason: "办公耗材只有这两家能开专票",
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    assert.equal(quoted.body.status, "rfq_approved");
    assert.equal(quoted.body.rfqDone, true);
    assert.equal(quoted.body.rfqGate, "approved");
    assert.equal(quoted.body.rfqQuotes.length, 2);
    assert.equal(quoted.body.rfqCheckedById, people.admin.user.id);
    assert.equal(quoted.body.rfqShortReason, "办公耗材只有这两家能开专票");

    const audit = auditsOf(handle, "EXP", expense.id).at(-1);
    assert.match(String(audit?.comment), /2 家比价（不足 3 家：办公耗材只有这两家能开专票）/);
    assert.match(String(audit?.comment), /最低报价 1400\.00/);

    // 比价登记完，财务才轮得到审票；审票逻辑不变。
    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(checked.body.ceoGate, "skipped");
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价登记校验：1–10 家、金额大于 0、名称不重复、报价单附件最多 3 个", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "5000.00");

    const cases: Array<{ id: string; quotes: Array<Record<string, unknown>>; error: string; shortQuoteReason?: string }> = [];
    const expense = await submittedExpense(app, people, pre.id, "1500.00", "EXP-RFQ-VALID");
    cases.push({ id: expense.id, quotes: [], error: "RFQ_QUOTES" });
    cases.push({
      id: expense.id,
      quotes: Array.from({ length: 11 }, (_, i) => ({ vendorName: "供应商" + i, amount: "100.00" })),
      error: "RFQ_QUOTES",
    });
    cases.push({
      id: expense.id,
      quotes: [{ vendorName: "供应商甲", amount: "0.00" }],
      shortQuoteReason: "只有一家",
      error: "RFQ_QUOTES",
    });
    cases.push({
      id: expense.id,
      quotes: [
        { vendorName: "供应商甲", amount: "100.00" },
        { vendorName: "供应商甲", amount: "120.00" },
      ],
      shortQuoteReason: "只有一家",
      error: "RFQ_QUOTES",
    });
    for (const item of cases) {
      const res = await call(app, people.admin, "POST", `/api/exp/${item.id}/rfq`, {
        quotes: item.quotes,
        shortQuoteReason: item.shortQuoteReason,
      });
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.equal(res.body.error, item.error);
    }

    // 4 个附件超过单家上限。
    const tooMany = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq`, {
      quotes: [{
        vendorName: "供应商甲",
        amount: "100.00",
        files: Array.from({ length: 4 }, () => ({
          name: "报价单.pdf",
          dataUrl: dataUrl("application/pdf", PDF_BYTES),
        })),
      }],
      shortQuoteReason: "唯一供应商",
    });
    assert.equal(tooMany.status, 422);
    assert.equal(tooMany.body.error, "INVALID_ATTACHMENT");

    // 一家带报价单附件也能登记，附件落到这家报价上。
    const quoted = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq`, {
      quotes: [{
        vendorName: "唯一供应商",
        amount: "1300.00",
        note: "含运费",
        files: [{ name: "报价单.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
      }],
      shortQuoteReason: "市场只有这一家能供货",
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    assert.equal(quoted.body.rfqQuotes.length, 1);
    assert.equal(quoted.body.rfqQuotes[0].files.length, 1);
    assert.equal(quoted.body.rfqQuotes[0].files[0].kind, "quote");
    assert.equal(quoted.body.rfqQuotes[0].note, "含运费");

    const again = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq`, {
      quotes: [{ vendorName: "供应商乙", amount: "1200.00" }],
      shortQuoteReason: "重复登记",
    });
    assert.equal(again.status, 409);
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价退回要写理由：退回后报销回申请人、事前申请恢复，重新提交重新判门槛", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "5000.00");
    const expense = await submittedExpense(app, people, pre.id, "1500.00", "EXP-RFQ-REJ");
    assert.equal(handle.store.pres.get(pre.id)?.status, "consumed_by_expense");

    const noReason = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq-reject`, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");

    const rejected = await call(app, people.admin, "POST", `/api/exp/${expense.id}/rfq-reject`, {
      reason: "报价明显高于市场价",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.rejectReason, "报价明显高于市场价");
    assert.equal(handle.store.pres.get(pre.id)?.status, "approved");

    // 改完再交：比价判定从零开始，回到部门审批。
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.id}/update`, {
      purpose: "换了一家供应商后的报销",
      amount: "900.00",
      invoiceNos: ["EXP-RFQ-REJ-2"],
      employeeAccount: "62220001",
    })).status, 200);
    const resubmitted = await call(app, people.applicant, "POST", `/api/exp/${expense.id}/submit`);
    assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.body));
    assert.equal(resubmitted.body.status, "submitted");
    assert.equal(resubmitted.body.rfqGate, "pending");
    assert.equal(resubmitted.body.rfqRequired, null);
    assert.equal(resubmitted.body.rfqDone, false);
    assert.deepEqual(resubmitted.body.rfqQuotes, []);

    // 金额降到门槛以下：这次部门批完就不再要行政比价。
    const approved = await call(app, people.dept, "POST", `/api/exp/${expense.id}/dept-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "dept_approved");
    assert.equal(approved.body.rfqRequired, false);
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价开关：always 一律比价，skip 一律跳过，不看金额", async () => {
  {
    const { app } = await boot({ policies: { ...emptyPolicies(), GATE_RFQ: "always" } });
    try {
      const people = await loginActors(app);
      const pre = await approvedPre(app, people, "500.00");
      const expense = await submittedExpense(app, people, pre.id, "120.00", "EXP-RFQ-ALWAYS");
      assert.equal(expense.status, "rfq_pending");
      assert.equal(expense.rfqRequired, true);
    } finally {
      await app.close();
    }
  }
  {
    const { app } = await boot({
      thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_RFQ: null },
      policies: { ...emptyPolicies(), GATE_RFQ: "skip" },
    });
    try {
      const people = await loginActors(app);
      const pre = await approvedPre(app, people, "5000.00");
      const expense = await submittedExpense(app, people, pre.id, "1500.00", "EXP-RFQ-SKIP");
      assert.equal(expense.status, "dept_approved");
      assert.equal(expense.rfqRequired, false);
      assert.equal(expense.rfqGate, "skipped");
      const checked = await call(app, people.finance, "POST", `/api/exp/${expense.id}/ticket-check`);
      assert.equal(checked.status, 200, JSON.stringify(checked.body));
    } finally {
      await app.close();
    }
  }
});

test("TC-②-5a 页面上有比价表单与退回入口，退回也走必填理由", async () => {
  const web = await readFile(new URL("../src/web/index.html", import.meta.url), "utf8");
  assert.match(web, /function expenseRfqForm\(/);
  assert.match(web, /button\("登记比价", "exp-rfq", expense\.id\)/);
  assert.match(web, /"exp-rfq-reject": \(id\) => "\/api\/exp\/" \+ id \+ "\/rfq-reject"/);
  assert.match(web, /fieldInput\("exp-rfq-name-" \+ index/);
  assert.match(web, /fieldInput\("exp-rfq-reason"/);
  assert.match(web, /renderAttach\(expRfqFileKey\(expense\.id, vendor\.uid\)/);
  assert.match(web, /rfq_pending: "待行政比价"/);
  assert.match(web, /rfq_approved: "比价已登记"/);

  // 待办里的行政比价按钮要能直接办：待办卡片和单据卡片共用 renderExpenseDoc。
  assert.match(web, /if \(expense\.status === "rfq_pending" && hasRole\("admin"\)\)/);
});
