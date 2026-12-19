import assert from "node:assert/strict";
import test from "node:test";
import { auditsOf, boot, call, loginActors } from "./helpers.js";

test("事前审批通过后先反馈申请人审批通过、可以安排采购；确认安排采购后才进入提报销", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const draft = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "垫付办公耗材",
      lines: [{ itemName: "打印纸", qty: 2, estUnitPrice: "40.00", category: "consumable" }],
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal(draft.body.purchaseArrangedAt, null);
    const preId = draft.body.id as string;

    // 还没审批通过时不能确认安排采购。
    const early = await call(app, people.applicant, "POST", `/api/pre/${preId}/arrange-purchase`, {});
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "INVALID_STATE");

    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${preId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${preId}/dept-approve`)).status, 200);

    const todoOf = async () => ((await call(app, people.applicant, "GET", "/api/todos")).body.todos as Array<{ id: string; entity: string; step: string; queue: string }>)
      .find((row) => row.entity === "PRE" && row.id === preId);
    const feedback = await todoOf();
    assert.ok(feedback);
    assert.equal(feedback.queue, "applicant");
    assert.equal(feedback.step, "审批通过，可以安排采购");

    // 非申请人本人不能代确认安排采购。
    const notOwner = await call(app, people.admin, "POST", `/api/pre/${preId}/arrange-purchase`, {});
    assert.equal(notOwner.status, 403);
    assert.equal(notOwner.body.error, "FORBIDDEN_ROLE");

    const arranged = await call(app, people.applicant, "POST", `/api/pre/${preId}/arrange-purchase`, {});
    assert.equal(arranged.status, 200, JSON.stringify(arranged.body));
    assert.equal(arranged.body.status, "approved");
    assert.ok(arranged.body.purchaseArrangedAt);
    const audits = auditsOf(handle, "PRE", preId);
    const last = audits.at(-1);
    assert.match(String(last?.comment), /审批通过，可以安排采购/);
    assert.match(String(last?.comment), /已安排采购/);
    const auditCount = audits.length;

    // 重复确认幂等：不改时间、不重复记审计。
    const again = await call(app, people.applicant, "POST", `/api/pre/${preId}/arrange-purchase`, {});
    assert.equal(again.status, 200);
    assert.equal(again.body.purchaseArrangedAt, arranged.body.purchaseArrangedAt);
    assert.equal(auditsOf(handle, "PRE", preId).length, auditCount);

    const reimburse = await todoOf();
    assert.ok(reimburse);
    assert.equal(reimburse.step, "提报销（事前已批准）");

    // 已安排采购后可以提报销。
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: preId,
      purpose: "垫付办公耗材",
      amount: "80.00",
      invoiceNos: ["EXP-STAGE-1"],
      employeeAccount: "62220001",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
  } finally {
    await app.close();
  }
});

test("页面在事前审批通过后先出「审批通过，可以安排采购」反馈与确认按钮，确认后才给提报销入口", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;
    assert.match(html, /审批通过，可以安排采购/);
    assert.match(html, /已安排采购，去提报销/);
    assert.match(html, /pre-arrange-purchase/);
    assert.match(html, /\/api\/pre\/" \+ id \+ "\/arrange-purchase/);
    assert.match(html, /pre\.purchaseArrangedAt/);
    assert.match(html, /dataset\.purchaseFeedback = pre\.id/);
    assert.match(html, /pre\.purchaseArrangedAt \? "审批通过，已安排采购，可以提报销" : "审批通过，可以安排采购"/);
    // 手快双击不会重复发请求；状态已被推进时自动刷新，不把人卡在旧卡片上。
    assert.match(html, /const inFlightActs = new Set\(\)/);
    assert.match(html, /if \(inFlightActs\.has\(actKey\)\) return;/);
    assert.match(html, /error\.code === "INVALID_STATE"/);
    assert.match(html, /await refresh\(\);/);
  } finally {
    await app.close();
  }
});

test("发起申请弹窗：员工垫付没有三单匹配环节，出纳付款后直接办固资建卡 / 费用化 / 低值入库", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;
    const company = html.match(/data-create="company"[\s\S]*?<\/button>/)?.[0] ?? "";
    const reimburse = html.match(/data-create="reimburse"[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.ok(company, "缺少公司采购卡片");
    assert.ok(reimburse, "缺少员工垫付卡片");
    assert.match(company, /三单匹配/);
    const reimburseDesc = reimburse.match(/class="path-desc">([\s\S]*?)<\/span>/)?.[1] ?? "";
    assert.equal(reimburseDesc.includes("三单匹配"), false, "员工垫付主流程不经过三单匹配");
    assert.match(reimburse, /无采购单、收货单与三单匹配/);
    assert.match(reimburse, /出纳付款后直接按报销金额办去向/);
    assert.match(reimburse, /固资建卡 \/ 费用化 \/ 低值入库/);
  } finally {
    await app.close();
  }
});
