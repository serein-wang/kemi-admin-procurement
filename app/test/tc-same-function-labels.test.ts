import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, clearPreRfq, createSubmitted, loginActors } from "./helpers.js";

test("公司采购与员工垫付：相同功能的按钮文案对齐（部门 / 财务 / 总经理 / 出纳 / 固资去向）", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;

    // 部门审批：两条路径同一个「部门通过 / 驳回」
    for (const act of ["dept-approve", "prepay-dept", "pre-dept", "exp-dept"]) {
      assert.ok(html.includes(`button("部门通过", "${act}"`), "缺少或未对齐：部门通过 " + act);
    }
    for (const act of ["dept-reject", "prepay-dept-reject", "pre-dept-reject", "exp-dept-reject"]) {
      assert.ok(html.includes(`button("驳回", "${act}"`), "缺少或未对齐：驳回 " + act);
    }
    assert.equal(html.includes('button("事前通过"'), false, "事前的部门审批按钮应统一叫部门通过");

    // 财务：公司采购 / 预付 / 事前都叫「财务加签」，报销叫「财务审票」；退回统一「财务驳回」
    for (const act of ["finance-approve", "prepay-fin", "pre-cosign"]) {
      assert.ok(html.includes(`button("财务加签", "${act}"`), "缺少或未对齐：财务加签 " + act);
    }
    assert.ok(html.includes('button("财务审票", "exp-ticket"'), "报销财务按钮应为财务审票");
    for (const act of ["finance-reject", "prepay-finance-reject", "pre-cosign-reject", "exp-ticket-reject"]) {
      assert.ok(html.includes(`button("财务驳回", "${act}"`), "缺少或未对齐：财务驳回 " + act);
    }
    assert.equal(html.includes('button("加签退回"'), false);
    assert.equal(html.includes('button("审票",'), false);
    assert.equal(html.includes('button("审票退回"'), false);

    // 总经理：批准与驳回两条路径同名
    for (const act of ["ceo-approve", "prepay-ceo", "exp-ceo"]) {
      assert.ok(html.includes(`button("总经理批准", "${act}"`), "缺少或未对齐：总经理批准 " + act);
    }
    for (const act of ["ceo-reject", "prepay-ceo-reject", "exp-ceo-reject"]) {
      assert.ok(html.includes(`button("总经理驳回", "${act}"`), "缺少或未对齐：总经理驳回 " + act);
    }
    assert.equal(html.includes('button("总经理加签"'), false);

    // 出纳：付款与退回两条路径同名
    assert.ok(html.includes('button(isTail ? "出纳付尾款" : "出纳付款", "pay"'));
    assert.ok(html.includes('button("出纳付预付款", "prepay-pay"'));
    assert.ok(html.includes('button("出纳付款", "exp-pay"'));
    for (const act of ["pay-cashier-reject", "prepay-pay-reject", "exp-pay-reject"]) {
      assert.ok(html.includes(`button("出纳退回", "${act}"`), "缺少或未对齐：出纳退回 " + act);
    }
    assert.equal(html.includes('button("打款给员工"'), false);
    assert.equal(html.includes('button("付预付款"'), false);

    // 收货后处理：两条路径同一套按钮
    assert.ok(html.includes('button("确认去向", "disposition"'));
    assert.ok(html.includes('button("确认去向", "exp-disposition"'));
    assert.ok(html.includes('button("固定资产建卡", "asset"'));
    assert.ok(html.includes('button("固定资产建卡", "exp-asset"'));
    assert.ok(html.includes('button("撤销去向", "po-undo-disposition"'));
    assert.ok(html.includes('button("撤销去向", "exp-undo-disposition"'));

    // 弹窗两条流程说明用同一个词：出纳付款、财务审票
    const reimburse = html.match(/data-create="reimburse"[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.ok(reimburse, "缺少员工垫付卡片");
    assert.match(reimburse, /出纳付款/);
    assert.equal(reimburse.includes("出纳打款"), false);
    assert.match(reimburse, /财务审票/);
  } finally {
    await app.close();
  }
});

test("待办按钮与环节名在公司采购 / 员工垫付两条路径同口径", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const todosOf = async (who: Awaited<ReturnType<typeof loginActors>>["finance"]) => {
      const res = await call(app, who, "GET", "/api/todos");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.todos as Array<{ id: string; step?: string; action?: string; actionLabel?: string }>;
    };
    const find = async (who: Parameters<typeof todosOf>[0], id: string) =>
      (await todosOf(who)).find((row) => row.id === id);

    // 公司采购：60000 达财务加签与总经理档
    const pr = await createSubmitted(app, people.applicant, {
      qty: 1,
      estUnitPrice: "60000.00",
      purpose: "待办标签对齐请购",
      capexChoice: "expense",
    });
    assert.equal((await find(people.dept, pr.id))?.actionLabel, "部门通过");
    assert.equal((await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`)).status, 200);
    const prFinance = await find(people.finance, pr.id);
    assert.equal(prFinance?.step, "财务加签");
    assert.equal(prFinance?.actionLabel, "财务加签");
    assert.equal((await call(app, people.finance, "POST", `/api/pr/${pr.id}/finance-approve`)).status, 200);
    const prCeo = await find(people.ceo, pr.id);
    assert.equal(prCeo?.step, "总经理批准");
    assert.equal(prCeo?.actionLabel, "总经理批准");

    // 员工垫付：事前 15000 达比价与财务加签档；报销 15000 达总经理档
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "待办标签对齐事前",
      amount: "15000.00",
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    const preId = pre.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${preId}/submit`)).status, 200);
    assert.equal((await find(people.dept, preId))?.actionLabel, "部门通过");
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${preId}/dept-approve`)).status, 200);
    await clearPreRfq(app, people, preId);
    const preFinance = await find(people.finance, preId);
    assert.equal(preFinance?.step, "财务加签");
    assert.equal(preFinance?.actionLabel, "财务加签");
    const cosigned = await call(app, people.finance, "POST", `/api/pre/${preId}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));

    const exp = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: preId,
      purpose: "待办标签对齐报销",
      amount: "15000.00",
      invoiceNos: ["INV-LABEL-ALIGN-1"],
      employeeAccount: "62220001",
      capexChoice: "expense",
    });
    assert.equal(exp.status, 200, JSON.stringify(exp.body));
    const expId = exp.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expId}/submit`)).status, 200);
    assert.equal((await find(people.dept, expId))?.actionLabel, "部门通过");
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expId}/dept-approve`)).status, 200);
    const expFinance = await find(people.finance, expId);
    assert.equal(expFinance?.step, "财务审票");
    assert.equal(expFinance?.actionLabel, "财务审票");
    const checked = await call(app, people.finance, "POST", `/api/exp/${expId}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "ticket_checked");
    const expCeo = await find(people.ceo, expId);
    assert.equal(expCeo?.step, "总经理批准");
    assert.equal(expCeo?.actionLabel, "总经理批准");
    assert.equal((await call(app, people.ceo, "POST", `/api/exp/${expId}/ceo-approve`)).status, 200);
    const expCashier = await find(people.cashier, expId);
    assert.equal(expCashier?.step, "出纳付款");
  } finally {
    await app.close();
  }
});
