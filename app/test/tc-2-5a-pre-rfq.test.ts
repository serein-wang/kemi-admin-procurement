import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { PreApproval } from "../src/domain/types.js";
import { emptyPolicies } from "../src/domain/policies.js";
import { FIXTURE_THRESHOLDS, auditsOf, boot, call, loginActors } from "./helpers.js";

/**
 * 事前的行政比价（②-2a）：员工垫付之前，行政先按市场报价核对申请金额，
 * 报价再回给申请人选定按哪家买；选定后才到财务加签或直接批准。
 * 只有申请金额达 THR_*_RFQ 才有这一关，未达门槛在部门批完直接批准。
 */

type People = Awaited<ReturnType<typeof loginActors>>;

const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/** 事前：建单 → 提交 → 部门通过，停在部门批完（比价判定就在这一步）。 */
async function submittedPre(
  app: FastifyInstance,
  people: People,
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
  return approved.body as PreApproval;
}

async function adminTodoOf(app: FastifyInstance, people: People, preId: string) {
  const res = await call(app, people.admin, "GET", "/api/todos");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.todos as Array<Record<string, string>>).find((row) => row.id === preId);
}

async function readPre(app: FastifyInstance, people: People, preId: string) {
  const res = await call(app, people.finance, "GET", `/api/pre/${preId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as PreApproval;
}

test("TC-②-5a 未达比价门槛：部门批完直接批准，行政没有这一单的待办", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "500.00");

    assert.equal(pre.status, "approved");
    assert.equal(pre.rfqRequired, false);
    assert.equal(pre.rfqDone, false);
    assert.equal(pre.financeGate, "skipped");

    const skip = auditsOf(handle, "PRE", pre.id).find(
      (row) => row.skipped && row.skippedReason === "below_threshold",
    );
    assert.ok(skip, "未达门槛也要留跳过审计（比价与财务加签都跳过）");
    assert.equal(skip.toStatus, "approved");

    assert.equal(await adminTodoOf(app, people, pre.id), undefined, "跳过比价时行政不该收到待办");

    // 批准了就能提报销。
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "垫付一个硒鼓",
      amount: "120.00",
      invoiceNos: ["EXP-PRE-RFQ-LOW"],
      employeeAccount: "62220001",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
  } finally {
    await app.close();
  }
});

test("TC-②-5a 达比价门槛：先行政比价，比价完才轮到财务加签，批准后才能提报销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "15000.00");

    assert.equal(pre.status, "rfq_pending");
    assert.equal(pre.rfqRequired, true);
    assert.equal(pre.financeGate, "required");
    assert.equal(pre.rfqCheckedById, null);

    // 比价没登记之前，财务加签不能抢跑。
    const earlyCosign = await call(app, people.finance, "POST", `/api/pre/${pre.id}/finance-cosign`);
    assert.equal(earlyCosign.status, 409);

    const todo = await adminTodoOf(app, people, pre.id);
    assert.ok(todo, "行政待办里要有这单的比价");
    assert.equal(todo.entity, "PRE");
    assert.equal(todo.queue, "admin");
    assert.equal(todo.step, "行政专员比价");
    // 比价要填报价表：不给一键动作，待办卡片直接换成事前申请卡片（表单与按钮都在待办里）。
    assert.equal(todo.action, undefined);

    // 不足 3 家必须写原因。
    const noReason = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", amount: "14000.00" },
        { vendorName: "供应商乙", amount: "14500.00" },
      ],
    });
    assert.equal(noReason.status, 422);
    assert.equal(noReason.body.error, "RFQ_SHORT_REASON_REQUIRED");

    const quoted = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", amount: "14000.00" },
        { vendorName: "供应商乙", amount: "14500.00" },
      ],
      shortQuoteReason: "这类耗材只有这两家能开专票",
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    // 登记完先回给申请人选定，不直接进财务加签。
    assert.equal(quoted.body.status, "rfq_done");
    assert.equal(quoted.body.rfqDone, true);
    assert.equal(quoted.body.rfqQuotes.length, 2);
    assert.equal(quoted.body.rfqCheckedById, people.admin.user.id);
    assert.equal(quoted.body.rfqShortReason, "这类耗材只有这两家能开专票");
    assert.equal(quoted.body.rfqSelectedQuoteId, null);

    const audit = auditsOf(handle, "PRE", pre.id).at(-1);
    assert.match(String(audit?.comment), /2 家比价（不足 3 家：这类耗材只有这两家能开专票）/);
    assert.match(String(audit?.comment), /最低报价 14000\.00/);
    assert.match(String(audit?.comment), /差额 1000\.00/);
    assert.match(String(audit?.comment), /待申请人确认/);

    // 轮到申请人：待办里就是这个环节，且不带一键动作（选单在卡片里）。
    const applicantTodo = await (await call(app, people.applicant, "GET", "/api/todos")).body.todos.find(
      (row: { id: string }) => row.id === pre.id,
    );
    assert.ok(applicantTodo, "申请人待办里要有报价待选定");
    assert.equal(applicantTodo.step, "看报价，选定按哪家买");
    assert.equal(applicantTodo.action, undefined);
    assert.equal(await adminTodoOf(app, people, pre.id), undefined, "登记完行政不该还挂着这单");

    // 只有申请人本人能选定；选完才到财务加签。
    const byAdmin = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[0].id,
    });
    assert.equal(byAdmin.status, 403);
    const wrongQuote = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: "QUOTE-NOT-MINE",
    });
    assert.equal(wrongQuote.status, 422);
    assert.equal(wrongQuote.body.error, "RFQ_QUOTE_NOT_FOUND");

    // 选的不是最低价（最低 14000）→ 没写原因拒绝，单据还停在待选定。
    const confirmNoReason = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[1].id,
    });
    assert.equal(confirmNoReason.status, 422, JSON.stringify(confirmNoReason.body));
    assert.equal(confirmNoReason.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");
    assert.match(confirmNoReason.body.message, /不是最低价（最低 14000\.00）/);
    const stillDone = await call(app, people.applicant, "GET", `/api/pre/${pre.id}`);
    assert.equal(stillDone.body.status, "rfq_done");
    assert.equal(stillDone.body.rfqSelectedQuoteId, null);

    // 空白原因同样不算写了。
    const blankReason = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[1].id,
      nonLowestReason: "   ",
    });
    assert.equal(blankReason.status, 422);
    assert.equal(blankReason.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");

    const confirmed = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[1].id,
      nonLowestReason: "供应商乙交期更短，含安装调试",
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, "dept_approved", "选定后等财务加签");
    assert.equal(confirmed.body.rfqSelectedQuoteId, quoted.body.rfqQuotes[1].id);
    assert.equal(confirmed.body.rfqSelectedById, people.applicant.user.id);
    assert.equal(confirmed.body.rfqNonLowestReason, "供应商乙交期更短，含安装调试");
    const confirmAudit = auditsOf(handle, "PRE", pre.id).at(-1);
    assert.match(String(confirmAudit?.comment), /选定 供应商乙 14500\.00/);
    assert.match(String(confirmAudit?.comment), /差额 500\.00/);
    assert.match(String(confirmAudit?.comment), /非最低价 14000\.00，原因：供应商乙交期更短/);

    // 加签通过才算已批准。
    const cosigned = await call(app, people.finance, "POST", `/api/pre/${pre.id}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
    assert.equal(cosigned.body.status, "approved");

    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "垫付显示器",
      amount: "15000.00",
      invoiceNos: ["EXP-PRE-RFQ-HIGH"],
      employeeAccount: "62220001",
      capexChoice: "expense",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价登记校验：1–10 家、金额大于 0、名称不重复、报价单附件最多 3 个", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "1500.00");
    assert.equal(pre.status, "rfq_pending");

    const cases: Array<{ quotes: Array<Record<string, unknown>>; error: string; shortQuoteReason?: string }> = [
      { quotes: [], error: "RFQ_QUOTES" },
      { quotes: Array.from({ length: 11 }, (_, i) => ({ vendorName: "供应商" + i, amount: "100.00" })), error: "RFQ_QUOTES" },
      { quotes: [{ vendorName: "供应商甲", amount: "0.00" }], shortQuoteReason: "只有一家", error: "RFQ_QUOTES" },
      {
        quotes: [
          { vendorName: "供应商甲", amount: "100.00" },
          { vendorName: "供应商甲", amount: "120.00" },
        ],
        shortQuoteReason: "只有一家",
        error: "RFQ_QUOTES",
      },
    ];
    for (const item of cases) {
      const res = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
        quotes: item.quotes,
        shortQuoteReason: item.shortQuoteReason,
      });
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.equal(res.body.error, item.error);
    }

    // 4 个附件超过单家上限。
    const tooMany = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
      quotes: [{
        vendorName: "供应商甲",
        amount: "1200.00",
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
    const quoted = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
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
    // 登记完等申请人选定；重复登记已被状态挡住。
    assert.equal(quoted.body.status, "rfq_done");

    const again = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
      quotes: [{ vendorName: "供应商乙", amount: "1200.00" }],
      shortQuoteReason: "重复登记",
    });
    assert.equal(again.status, 409);

    // 1500 未达报销限额，申请人选定后直接批准。
    const confirmed = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[0].id,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, "approved");
    const skip = auditsOf(handle, "PRE", pre.id).at(-1);
    assert.match(String(skip?.comment), /跳过财务加签/);
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价退回要写理由：退回后回到申请人，改完重交重新判门槛", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "5000.00");
    assert.equal(pre.status, "rfq_pending");

    const noReason = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq-reject`, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");

    const rejected = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq-reject`, {
      reason: "申请金额明显高于市场价",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.rejectReason, "申请金额明显高于市场价");
    assert.equal(rejected.body.deptApproverId, null);
    assert.equal(rejected.body.financeGate, "pending");
    assert.equal(rejected.body.rfqDone, false);
    assert.equal(rejected.body.rfqSelectedQuoteId, null);

    // 改完重交：比价判定从零开始，回到部门审批。
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.id}/update`, {
      deptId: "D-ADMIN",
      purpose: "按市场价改小的垫付",
      amount: "800.00",
    })).status, 200);
    const resubmitted = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/submit`);
    assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.body));
    assert.equal(resubmitted.body.status, "submitted");
    assert.equal(resubmitted.body.rfqRequired, null);
    assert.equal(resubmitted.body.rfqDone, false);
    assert.deepEqual(resubmitted.body.rfqQuotes, []);
    assert.equal(resubmitted.body.rfqSelectedQuoteId, null);

    // 金额降到门槛以下：这次部门批完直接批准，不再要行政比价。
    const approved = await call(app, people.dept, "POST", `/api/pre/${pre.id}/dept-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "approved");
    assert.equal(approved.body.rfqRequired, false);
    assert.equal(handle.store.pres.get(pre.id)?.status, "approved");
  } finally {
    await app.close();
  }
});

test("TC-②-5a 比价开关：always 一律比价，skip 一律跳过，不看金额", async () => {
  {
    const { app } = await boot({ policies: { ...emptyPolicies(), GATE_RFQ: "always" } });
    try {
      const people = await loginActors(app);
      const pre = await submittedPre(app, people, "200.00");
      assert.equal(pre.status, "rfq_pending");
      assert.equal(pre.rfqRequired, true);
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
      // 5000 达报销限额但不是开关管比价：跳过比价，只等财务加签。
      const pre = await submittedPre(app, people, "5000.00");
      assert.equal(pre.status, "dept_approved");
      assert.equal(pre.rfqRequired, false);
      assert.equal(pre.financeGate, "required");
      const cosigned = await call(app, people.finance, "POST", `/api/pre/${pre.id}/finance-cosign`);
      assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
      assert.equal(cosigned.body.status, "approved");
    } finally {
      await app.close();
    }
  }
});

test("TC-②-5a 比价只在事前申请上：报销侧不再有比价环节", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "300.00");
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "垫付硒鼓",
      amount: "120.00",
      invoiceNos: ["EXP-NO-RFQ"],
      employeeAccount: "62220001",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal(Object.prototype.hasOwnProperty.call(expense.body, "rfqRequired"), false);
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/submit`)).status, 200);
    const approvedExp = await call(app, people.dept, "POST", `/api/exp/${expense.body.id}/dept-approve`);
    assert.equal(approvedExp.body.status, "dept_approved");
    // 报销侧的比价接口已下线。
    assert.equal((await call(app, people.admin, "POST", `/api/exp/${expense.body.id}/rfq`, { quotes: [] })).status, 404);
    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
  } finally {
    await app.close();
  }
});

test("TC-②-5a 选定报价的状态与参数校验：没登记不能选、别人不能选、选完不能再选", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await submittedPre(app, people, "5000.00");
    assert.equal(pre.status, "rfq_pending");

    // 还没登记报价就不能选。
    const tooEarly = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: "QUOTE-ANY",
    });
    assert.equal(tooEarly.status, 409);

    const quoted = await call(app, people.admin, "POST", `/api/pre/${pre.id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", amount: "4800.00" },
        { vendorName: "供应商乙", amount: "4900.00" },
        { vendorName: "供应商丙", amount: "5100.00" },
      ],
    });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body));
    assert.equal(quoted.body.status, "rfq_done");

    // 空 quoteId 与部门角色都不放行。
    const empty = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {});
    assert.equal(empty.status, 422);
    assert.equal(empty.body.error, "RFQ_QUOTE_NOT_FOUND");
    const byDept = await call(app, people.dept, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[0].id,
    });
    assert.equal(byDept.status, 403);

    const confirmed = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[0].id,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, "dept_approved");

    // 选完不能再改选另一家。
    const twice = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[1].id,
    });
    assert.equal(twice.status, 409);

    // 手快双击 / 网络重试：同一家报价再确认一次幂等，不报「状态是 dept_approved」。
    const sameAgain = await call(app, people.applicant, "POST", `/api/pre/${pre.id}/rfq-confirm`, {
      quoteId: quoted.body.rfqQuotes[0].id,
    });
    assert.equal(sameAgain.status, 200, JSON.stringify(sameAgain.body));
    assert.equal(sameAgain.body.status, "dept_approved");
    assert.equal(sameAgain.body.rfqSelectedQuoteId, quoted.body.rfqQuotes[0].id);
  } finally {
    await app.close();
  }
});

test("TC-②-5a 页面上有比价表单与退回入口，退回也走必填理由", async () => {
  const pre = await readFile(new URL("../src/web/index.html", import.meta.url), "utf8");
  assert.match(pre, /function preRfqForm\(/);
  assert.match(pre, /button\("登记比价", "pre-rfq", pre\.id\)/);
  assert.match(pre, /"pre-rfq-reject": \(id\) => "\/api\/pre\/" \+ id \+ "\/rfq-reject"/);
  assert.match(pre, /fieldInput\("pre-rfq-name-" \+ index/);
  assert.match(pre, /fieldInput\("pre-rfq-reason"/);
  assert.match(pre, /renderAttach\(preRfqFileKey\(pre\.id, vendor\.uid\)/);
  assert.match(pre, /rfq_pending: "待行政比价"/);
  // 报价回给申请人：选单 + 「选定并继续」，状态文案与提交地址都在。
  assert.match(pre, /function preRfqConfirmForm\(/);
  assert.match(pre, /button\("选定并继续", "pre-rfq-confirm", pre\.id\)/);
  assert.match(pre, /"\/api\/pre\/" \+ id \+ "\/rfq-confirm"/);
  assert.match(pre, /rfq_done: "待申请人确认比价"/);
  // 事前卡片写明申请人，行政比价与选定报价时看得出这是谁的申请。
  assert.match(pre, /"申请人 " \+ userName\(pre\.applicantId\)/);
  assert.match(pre, /if \(pre\.status === "rfq_done" && me && me\.id === pre\.applicantId\)/);
  // 比价入口挂在事前卡片上，待办卡片共用同一份渲染。
  assert.match(pre, /if \(pre\.status === "rfq_pending" && hasRole\("admin"\)\)/);
});
