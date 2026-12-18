import assert from "node:assert/strict";
import test from "node:test";
import { approvePreFully, auditsOf, boot, call, loginActors } from "./helpers.js";

test("请购品类与限额不一致：无确认 422 带 details，确认后落库并在同极性修改时沿用", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const conflict = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "超档耗材",
      lines: [{ itemName: "打印纸", qty: 1, estUnitPrice: "9000.00", category: "consumable" }],
    });
    assert.equal(conflict.status, 422, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error, "CAPEX_CONFLICT");
    assert.equal(conflict.body.details.currency, "CNY");
    assert.equal(conflict.body.details.threshold, "8000.00");
    assert.equal(conflict.body.details.amount, "9000.00");
    assert.equal(conflict.body.details.categoryAsset, false);
    assert.equal(conflict.body.details.amountAsset, true);
    assert.deepEqual(conflict.body.details.categories, ["consumable"]);
    assert.equal(handle.store.prs.size, 0, "未确认不应建档");

    const created = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "超档耗材按费用化",
      lines: [{ itemName: "打印纸", qty: 1, estUnitPrice: "9000.00", category: "consumable" }],
      capexChoice: "expense",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.capexConflict.choice, "expense");
    assert.deepEqual(created.body.capexConflict.categories, ["consumable"]);
    assert.equal(created.body.capexConflict.confirmedById, people.applicant.user.id);
    assert.equal(typeof created.body.capexConflict.confirmedAt, "string");
    const id = created.body.id as string;

    // 同极性（仍是耗材 9000）改事由不带确认：沿用原确认。
    const samePolarity = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "改个事由",
      lines: [{ itemName: "打印纸", qty: 1, estUnitPrice: "9500.00", category: "consumable" }],
    });
    assert.equal(samePolarity.status, 200, JSON.stringify(samePolarity.body));
    assert.equal(samePolarity.body.capexConflict.choice, "expense");
    assert.equal(samePolarity.body.capexConflict.confirmedById, people.applicant.user.id);
    assert.equal(samePolarity.body.status, "draft");

    // 极性翻转（耗材 9500 → 固资 100）：旧确认不能沿用，必须重新确认。
    const flipped = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "改成固资低价",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
    });
    assert.equal(flipped.status, 422, JSON.stringify(flipped.body));
    assert.equal(flipped.body.error, "CAPEX_CONFLICT");
    assert.equal(flipped.body.details.categoryAsset, true);
    assert.equal(flipped.body.details.amountAsset, false);

    const reconfirmed = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "改成固资低价",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "expense",
    });
    assert.equal(reconfirmed.status, 200, JSON.stringify(reconfirmed.body));
    assert.equal(reconfirmed.body.capexConflict.choice, "expense");

    // 不再冲突（耗材 100）：清掉确认快照。
    const cleared = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "普通耗材",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "consumable" }],
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.capexConflict, null);

    const submitted = await call(app, people.applicant, "POST", `/api/pr/${id}/submit`);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  } finally {
    await app.close();
  }
});

test("请购提交遇冲突要求确认，确认固资后品类改为固资、不再带冲突，PO 按固资建卡", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const draft = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "先存小耗材",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "consumable" }],
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const id = draft.body.id as string;
    // 改成超档耗材要确认，选了按固资建卡。
    const updated = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "超档耗材按固资",
      lines: [{ itemName: "机房设备", qty: 1, estUnitPrice: "9000.00", category: "consumable" }],
      capexChoice: "asset",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    // 确认按固资建卡：品类同步改成固资，品类与限额不再不一致，也不再有冲突快照。
    assert.equal(updated.body.capexConflict, null);
    assert.equal(updated.body.lines[0].category, "fixed_asset");
    assert.match(String(auditsOf(handle, "PR", id).at(-1)?.comment), /申请人确认按固资建卡，品类改为固资/);
    assert.equal((await call(app, people.applicant, "POST", `/api/pr/${id}/submit`)).status, 200);
    const dept = await call(app, people.dept, "POST", `/api/pr/${id}/dept-approve`);
    assert.equal(dept.status, 200, JSON.stringify(dept.body));
    // 9000 未达财务档（10000）：部门批完直接到寻源，达比价门槛。
    assert.equal(dept.body.status, "sourcing");
    assert.equal(dept.body.financeGate, "skipped");
    assert.equal(dept.body.ceoGate, "skipped");
    const rfq = await call(app, people.admin, "POST", `/api/pr/${id}/rfq`, {
      quotes: [
        { vendorName: "供应商甲", leadTimeDays: 3, selected: true, lines: [{ qty: 1, unitPrice: "9000.00" }] },
        { vendorName: "供应商乙", leadTimeDays: 4, selected: false, lines: [{ qty: 1, unitPrice: "9100.00" }] },
        { vendorName: "供应商丙", leadTimeDays: 5, selected: false, lines: [{ qty: 1, unitPrice: "9200.00" }] },
      ],
    });
    assert.equal(rfq.status, 200, JSON.stringify(rfq.body));
    const po = await call(app, people.admin, "POST", `/api/pr/${id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "供应商甲",
    });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.capexConflict, null);
    assert.equal(po.body.lines[0].category, "fixed_asset");
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" })).status, 200);
    const reloaded = await call(app, people.admin, "GET", `/api/po/${po.body.id}`);
    assert.equal(reloaded.body.disposition, "asset");
    assert.equal(handle.store.pos.get(po.body.id)?.capexConflict, null);
  } finally {
    await app.close();
  }
});

test("请购确认按费用化后，固资品类也走费用化入口而不是强行建卡", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "低价固资按费用化",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "expense",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.capexConflict.choice, "expense");
    const id = created.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/pr/${id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pr/${id}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/pr/${id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" })).status, 200);
    const po = await call(app, people.admin, "POST", `/api/pr/${id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "电脑商",
    });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.capexConflict.choice, "expense");
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal(handle.store.pos.get(po.body.id)?.disposition, "expense");
    const expensed = await call(app, people.admin, "POST", `/api/po/${po.body.id}/expense`, {
      recipientId: people.applicant.user.id,
    });
    assert.equal(expensed.status, 200, JSON.stringify(expensed.body));
    assert.equal(expensed.body.dispositionMode, "expense");
  } finally {
    await app.close();
  }
});

test("事前品类与限额冲突：无确认 422，确认后报销继承，去向按确认意见", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);

    const conflict = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "事前超档耗材",
      lines: [{ itemName: "打印纸", qty: 1, estUnitPrice: "9000.00", category: "consumable" }],
    });
    assert.equal(conflict.status, 422, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error, "CAPEX_CONFLICT");
    assert.equal(conflict.body.details.amount, "9000.00");
    assert.equal(conflict.body.details.threshold, "8000.00");

    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "事前超档耗材按固资",
      lines: [{ itemName: "打印纸", qty: 1, estUnitPrice: "9000.00", category: "consumable" }],
      capexChoice: "asset",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    // 确认按固资建卡：品类同步改成固资，冲突消失，后续环节不再提示。
    assert.equal(created.body.capexConflict, null);
    assert.equal(created.body.lines[0].category, "fixed_asset");
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const approved = await approvePreFully(app, people, created.body.id as string);
    assert.equal(approved.status, "approved");

    // 报销：事前已确认按固资建卡并把品类改成固资，报销沿用事前品类，不再要求确认、不再弹提示。
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: created.body.id,
      purpose: "报销超档耗材",
      amount: "9000.00",
      invoiceNos: ["EXP-CAPEX-1"],
      employeeAccount: "62220001",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal(expense.body.capexConflict, null);
    const expId = expense.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expId}/dept-approve`)).status, 200);
    const checked = await call(app, people.finance, "POST", `/api/exp/${expId}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
    const paid = await call(app, people.cashier, "POST", `/api/exp/${expId}/pay`, { bankRef: "EXP-CAPEX-BANK" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.disposition, "asset");
  } finally {
    await app.close();
  }
});

test("报销自身没确认且来源事前也没确认时：金额达档要求确认，选费用化后出纳打款走向费用化", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "无事前明细的垫付",
      amount: "9000.00",
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    assert.equal(pre.body.capexConflict, null, "只填金额没事前品类，不弹确认");
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`)).status, 200);
    assert.equal((await approvePreFully(app, people, pre.body.id as string)).status, "approved");

    const conflict = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "报销 9000",
      amount: "9000.00",
      invoiceNos: ["EXP-CAPEX-2"],
      employeeAccount: "62220001",
    });
    assert.equal(conflict.status, 422, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error, "CAPEX_CONFLICT");
    assert.equal(conflict.body.details.amount, "9000.00");

    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "报销 9000 按费用化",
      amount: "9000.00",
      invoiceNos: ["EXP-CAPEX-2"],
      employeeAccount: "62220001",
      capexChoice: "expense",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal(expense.body.capexConflict.choice, "expense");
    const expId = expense.body.id as string;
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expId}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expId}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.finance, "POST", `/api/exp/${expId}/ticket-check`)).status, 200);
    const paid = await call(app, people.cashier, "POST", `/api/exp/${expId}/pay`, { bankRef: "EXP-CAPEX-BANK-2" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.disposition, "expense");
  } finally {
    await app.close();
  }
});

test("固资品类低于资本化档确认按固资建卡：保留确认、不重复弹窗，流程按固资继续", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "低价固资按固资",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "asset",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.lines[0].category, "fixed_asset");
    // 品类本来就是固资、金额仍低于档：保留确认记录，后续提交/修改不再要求确认。
    assert.equal(created.body.capexConflict.choice, "asset");
    const id = created.body.id as string;
    const updated = await call(app, people.applicant, "POST", `/api/pr/${id}/update`, {
      deptId: "D-ADMIN",
      purpose: "低价固资按固资（改事由）",
      lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "120.00", category: "fixed_asset" }],
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.capexConflict.choice, "asset");
    assert.equal((await call(app, people.applicant, "POST", `/api/pr/${id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pr/${id}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/pr/${id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" })).status, 200);
    const po = await call(app, people.admin, "POST", `/api/pr/${id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "电脑商",
    });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.capexConflict.choice, "asset");
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal(handle.store.pos.get(po.body.id)?.disposition, "asset");
  } finally {
    await app.close();
  }
});

test("页面有品类与限额醒目标识与确认窗，后续环节渲染醒目提示", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = String(page.body);
    assert.match(html, /id="capex-modal"/);
    assert.match(html, /按固资建卡/);
    assert.match(html, /按费用化 \/ 低值入库/);
    assert.match(html, /返回修改/);
    assert.match(html, /"capex-asset"/);
    assert.match(html, /"capex-expense"/);
    assert.match(html, /apiWithCapex/);
    assert.match(html, /CAPEX_CONFLICT/);
    assert.match(html, /\.capex-alert \{/);
    assert.match(html, /appendCapexAlert\(block, pr\)/);
    assert.match(html, /appendCapexAlert\(block, po\)/);
    assert.match(html, /appendCapexAlert\(block, pre\)/);
    assert.match(html, /appendCapexAlert\(block, expense\)/);
    assert.match(html, /appendCapexAlert\(block, doc\)/);
    assert.match(html, /申请人已确认：/);
    assert.match(html, /来源事前申请 /);
    assert.match(html, /后续审批与办理环节以这个意见为准/);
    // 已确认按固资建卡的，不再显示冲突横幅。
    assert.match(html, /if \(conflict\.choice === "asset"\) return null;/);
  } finally {
    await app.close();
  }
});
