import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, issueTermsPo, loginActors } from "./helpers.js";

test("①-P1 提预付必须带合同号、形式发票号或合同附件，只填金额被拒", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });
    assert.equal(po.status, "awaiting_prepay");

    const onlyAmount = await call(app, people.admin, "POST", "/api/prepay", { poId: po.id, amount: "400.00" });
    assert.equal(onlyAmount.status, 422, JSON.stringify(onlyAmount.body));
    assert.equal(onlyAmount.body.error, "ATTACHMENT_REQUIRED");
    assert.match(onlyAmount.body.message, /合同或形式发票/);
    assert.equal(handle.store.prepays.size, 0);

    const withContract = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      contractNo: "HT-2026-0009",
    });
    assert.equal(withContract.status, 200, JSON.stringify(withContract.body));
    assert.equal(withContract.body.status, "draft");
    assert.equal(withContract.body.contractNo, "HT-2026-0009");
    assert.equal(withContract.body.amount, "400.00");
  } finally {
    await app.close();
  }
});

test("①-P1 提预付表单带标题与提示，提交前前端先拦缺项", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 三个字段都有标题，说明二选一与金额上限
    assert.match(html, /labeled\("预付金额", amount\)/);
    assert.match(html, /labeled\("合同号（与形式发票二选一）", contract\)/);
    assert.match(html, /labeled\("形式发票号（与合同二选一）", proforma\)/);
    assert.match(html, /提预付：合同号、形式发票号、合同附件至少给一个，预付金额要小于采购单金额/);

    // 前端拦截三类缺项，不发请求
    assert.match(html, /notice\("error", "先填预付金额"\)/);
    assert.match(html, /notice\("error", "预付金额要大于 0"\)/);
    assert.match(html, /notice\("error", "预付要填合同号、形式发票号，或上传合同附件，至少一个"\)/);
    assert.match(html, /预付金额要小于采购单金额 " \+ moneyText\(sourcePo\.amount, sourcePo\.currency\)/);

    // 提示浮层固定在右上角，滚到页面下方点按钮也能看见
    assert.match(html, /#notice \{\s*\n\s*position: fixed;/);
    assert.match(html, /\.prepay-form/);
  } finally {
    await app.close();
  }
});
