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
    assert.match(html, /其他信息取自事前申请，只作摘要。你只需要上传发票（号码 \/ 金额 \/ 附件）和其它凭据/);

    // 两个区：发票（号码 / 金额 / 附件）、证明材料
    assert.match(html, /invoiceTitle\.textContent = "发票";/);
    assert.match(html, /appendField\(block, "发票号码", input\);/);
    assert.match(html, /appendField\(block, "发票金额", amount\);/);
    assert.match(html, /heading\.textContent = "发票 " \+ \(index \+ 1\);/);
    assert.match(html, /"exp-proof:" \+ pre\.id[\s\S]{0,200}"其它凭据与证明材料"/);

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

    // 提报销必须传发票附件，不传不让建草稿
    assert.match(html, /提报销要上传发票附件：每张发票的 PDF 或照片都要传上来/);
    // 其它凭据与证明材料同区上传
    assert.match(html, /"其它凭据与证明材料"/);
    // 待办卡片上说明这一步要传什么
    assert.match(html, /在这里上传发票（号码 \/ 金额 \/ 附件）和其它凭据/);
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

test("提报销校验失败只提示、不刷新：表单、发票号码、已传附件都留着", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 校验/参数失败只弹右上角提示，不再整页 refresh 把正在填的表和附件清空；
    // 只有「状态已经变了」（INVALID_STATE）才刷新对齐，避免人卡在旧卡片上。
    assert.match(html, /其它失败只提示，不刷新/);
    assert.match(html, /if \(error\.code === "INVALID_STATE"\)/);
    // 缺发票附件时留在表单里说，不抛到外层
    assert.match(html, /refuse\("提报销要上传发票附件：每张发票的 PDF 或照片都要传上来"\);/);
    assert.match(html, /refuse\("每张发票都要填发票号码"\);/);
    assert.match(html, /function showExpCreateError\(/);
    assert.match(html, /box\.dataset\.expCreateError = "1";/);
    // 发票附件有明确的按钮，不靠「点一下这片灰字」
    assert.match(html, /pick\.textContent = "＋ 上传发票附件";/);
    assert.match(html, /还没有发票附件/);
    assert.match(html, /empty\.dataset\.invoiceEmpty = "1";/);
  } finally {
    await app.close();
  }
});

test("提报销的三个按钮排在表格最下面：收起 / 取消申请 / 创建报销草稿", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 收起态只有「提报销 / 取消申请」，按钮在卡片里
    assert.match(html, /actions\.append\(button\("提报销", "exp-create-toggle", preId\)\);/);
    assert.match(html, /actions\.append\(button\("取消申请", "pre-cancel", preId, "danger"\)\);/);
    // 展开后三个按钮按「收起报销表格 / 取消申请 / 创建报销草稿」排在一起
    const footer = html.match(/if \(expanded\) \{[\s\S]{0,400}?\}\s*else\s*\{/);
    assert.ok(footer, "缺少展开态的按钮组");
    const block = footer![0];
    assert.match(block, /button\("收起报销表格", "exp-create-toggle", preId, "ghost"\)/);
    assert.match(block, /button\("取消申请", "pre-cancel", preId, "danger"\)/);
    assert.match(block, /button\("创建报销草稿", "exp-create", preId\)\);/);
    assert.ok(
      block.indexOf("收起报销表格") < block.indexOf("取消申请")
        && block.indexOf("取消申请") < block.indexOf("创建报销草稿"),
      "按钮顺序应为 收起报销表格 → 取消申请 → 创建报销草稿",
    );
    // 表单先挂、按钮后挂；展开后按钮追加到表格末尾，顶部那一行收掉
    assert.match(html, /block\.append\(form, preExpenseActions\(pre\.id, false\)\);/);
    assert.match(html, /host\.append\(preExpenseActions\(id, true\)\);/);
    assert.match(html, /const top = host\.parentElement && host\.parentElement\.querySelector\(/);
    // 员工收款账户变成表单里的字段，不再和按钮挤在一行
    assert.match(html, /appendField\(accountField, "员工收款账户", account\);/);
  } finally {
    await app.close();
  }
});
