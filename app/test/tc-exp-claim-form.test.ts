import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, loginActors } from "./helpers.js";

test("提报销表单只剩发票和证明材料：其他信息取事前申请，只作摘要", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 摘要来自事前申请：单号、事由、金额、项次
    assert.match(html, /summary\.dataset\.expCreateSummary = pre\.id;/);
    assert.match(html, /bits\.push\("项次 " \+ items\.map/);
    assert.match(html, /其他信息取自事前申请，只作摘要。你只需要填发票（号码 \/ 金额 \/ 附件）和证明材料/);

    // 两个区：发票（号码 / 金额 / 附件）、证明材料
    assert.match(html, /invoiceTitle\.textContent = "发票";/);
    assert.match(html, /appendField\(block, "发票号码", input\);/);
    assert.match(html, /appendField\(block, "发票金额", amount\);/);
    assert.match(html, /heading\.textContent = "发票 " \+ \(index \+ 1\);/);
    assert.match(html, /"exp-proof:" \+ pre\.id[\s\S]{0,200}"证明材料"/);

    // 报销的新建和编辑都不再铺品名 / 品类 / 规格 / 贴图 / 链接 / 数量 / 单价
    assert.equal(
      /appendPurchaseFields\(block,\s*line,\s*\{\s*imageKey: "itemImages"/.test(html),
      false,
      "报销栏不应再渲染整张请购字段",
    );
    // 新建与编辑各有一行只读摘要（品名 · 规格），不再有可编辑的品名输入
    assert.equal(
      (html.match(/brief\.dataset\.expLineBrief = String\(index\);/g) || []).length,
      2,
      "报销新建与编辑都要有只读摘要行",
    );

    // 编辑报销：一行就是一张发票，数量固定 1，金额按发票总额
    assert.match(html, /qty: "1",\s*estUnitPrice: total,/);
  } finally {
    await app.close();
  }
});

test("报销只带发票和证明材料也能建单：金额按发票合计，详情能追回事前项次", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "垫付保险费",
      lines: [{
        itemName: "员工团体意外险",
        spec: "一年期",
        purchaseUrl: "",
        qty: 1,
        estUnitPrice: "600.00",
        category: "service",
      }],
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${pre.body.id}/dept-approve`)).status, 200);

    // 表单提交的就是一行：发票号 + 发票金额 + 附件
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "垫付保险费",
      employeeAccount: "62220001",
      lines: [{
        invoiceNo: "INS-2026-0001",
        itemName: "员工团体意外险",
        spec: "一年期",
        qty: 1,
        estUnitPrice: "600.00",
        category: "service",
      }],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.amount, "600.00");
    assert.equal(created.body.lines.length, 1);
    assert.equal(created.body.lines[0].invoiceNo, "INS-2026-0001");
    assert.equal(created.body.lines[0].estAmount, "600.00");
    assert.equal(created.body.preApprovalId, pre.body.id);
  } finally {
    await app.close();
  }
});
