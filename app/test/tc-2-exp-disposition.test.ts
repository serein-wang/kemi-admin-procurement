import assert from "node:assert/strict";
import test from "node:test";
import { approvePreFully, auditsOf, boot, call, loginActors } from "./helpers.js";

type App = Awaited<ReturnType<typeof boot>>["app"];
type People = Awaited<ReturnType<typeof loginActors>>;

/** 已批准的事前申请：员工垫付口径里的「员工预付」。 */
async function approvedPre(
  app: App,
  people: People,
  input: { purpose: string; amount: string; category?: string; itemName?: string; spec?: string; capexChoice?: string },
) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: input.purpose,
    lines: [{
      itemName: input.itemName ?? "打印纸",
      spec: input.spec ?? "A4",
      purchaseUrl: "",
      qty: 1,
      estUnitPrice: input.amount,
      category: input.category ?? "consumable",
    }],
    ...(input.capexChoice ? { capexChoice: input.capexChoice } : {}),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  // 部门审批 → 比价（达门槛时）→ 财务加签（达限额时）一路批到底才算批准。
  const done = await approvePreFully(app, people, created.body.id as string);
  assert.equal(done.status, "approved");
  return { id: done.id, amount: String(created.body.amount) };
}

/** 员工垫付从提报销一路走到出纳打款。 */
async function paidExpense(
  app: App,
  people: People,
  input: {
    purpose: string;
    preAmount: string;
    expAmount: string;
    category?: string;
    itemName?: string;
    spec?: string;
    invoiceNo: string;
    capexChoice?: string;
  },
) {
  const pre = await approvedPre(app, people, { ...input, amount: input.preAmount });
  const created = await call(app, people.applicant, "POST", "/api/exp", {
    preApprovalId: pre.id,
    purpose: input.purpose,
    employeeAccount: "62220001",
    lines: [{
      invoiceNo: input.invoiceNo,
      itemName: input.itemName ?? "打印纸",
      spec: input.spec ?? "A4",
      qty: 1,
      estUnitPrice: input.expAmount,
      category: input.category ?? "consumable",
    }],
    ...(input.capexChoice ? { capexChoice: input.capexChoice } : {}),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const expenseId = created.body.id as string;
  assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expenseId}/submit`)).status, 200);
  assert.equal((await call(app, people.dept, "POST", `/api/exp/${expenseId}/dept-approve`)).status, 200);
  let step = await call(app, people.finance, "POST", `/api/exp/${expenseId}/ticket-check`);
  assert.equal(step.status, 200, JSON.stringify(step.body));
  if (step.body.status === "ticket_checked" && step.body.ceoGate === "required") {
    step = await call(app, people.ceo, "POST", `/api/exp/${expenseId}/ceo-approve`);
    assert.equal(step.status, 200, JSON.stringify(step.body));
  }
  const paid = await call(app, people.cashier, "POST", `/api/exp/${expenseId}/pay`, { bankRef: "EXP-DISP-BANK" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.status, "paid");
  return { pre, expense: paid.body };
}

async function adminTodo(app: App, people: People, id: string) {
  const res = await call(app, people.admin, "GET", "/api/todos");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.todos as Array<{ id: string; step: string; queue: string }>).find((row) => row.id === id);
}

test("TC-②-8 打款后按报销金额判去向：低值入库生成台账，领用后不能撤销，归还后可改费用化", async () => {
  const { app, handle, erp } = await boot();
  try {
    const people = await loginActors(app);
    const { pre, expense } = await paidExpense(app, people, {
      purpose: "垫付打印纸",
      preAmount: "500.00",
      expAmount: "120.00",
      invoiceNo: "EXP-DISP-0001",
    });

    // 付款口径：员工预付 − 报销 = 差额，差额为正表示员工退回。
    assert.equal(expense.advanceAmount, "500.00");
    assert.equal(expense.advanceDiff, "380.00");
    assert.equal(expense.disposition, "expense");
    assert.equal(expense.dispositionDone, false);
    const payAudit = auditsOf(handle, "EXP", expense.id).find((row) => row.toStatus === "paid");
    assert.match(payAudit?.comment ?? "", /员工预付 500\.00 − 报销 120\.00 = 差额 380\.00/);
    assert.match(payAudit?.comment ?? "", /员工退回差额/);

    // 未办理去向要落在行政待办里，和公司采购验收后一样。
    const todo = await adminTodo(app, people, expense.id);
    assert.ok(todo, "已打款未办去向的报销必须在行政待办里");
    assert.equal(todo.queue, "admin");
    assert.match(todo.step, /建卡 \/ 费用化 \/ 低值入库/);

    // 低值入库：台账来源记报销单，采购单为空。
    const inbound = await call(app, people.admin, "POST", `/api/exp/${expense.id}/inventory`, { recipientId: people.admin.user.id,
      warehouseId: "WH-001",
      location: "B 架",
    });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    assert.equal(inbound.body.expense.dispositionMode, "inventory");
    assert.equal(inbound.body.expense.dispositionDone, true);
    assert.equal(inbound.body.items.length, 1);
    const item = inbound.body.items[0];
    assert.equal(item.expenseId, expense.id);
    assert.equal(item.poId, null);
    assert.equal(item.grnId, null);
    assert.equal(item.itemName, "打印纸");
    assert.equal(item.qty, 1);
    assert.equal(item.amount, "120.00");
    assert.equal(item.warehouseId, "WH-001");
    // 报销侧的低值入库同样要记领用人，入库即领用。
    assert.equal(item.status, "issued");
    assert.equal(item.issuedQty, 1);
    assert.equal(item.issues[0].recipientId, people.admin.user.id);
    assert.equal(item.issues[0].note, "入库即领用");
    assert.equal(erp.calls.length, 1);
    assert.equal(erp.calls[0]?.sourceDocNo, expense.docNo);
    // 已办去向不能再办第二次，也不能再建卡。
    assert.equal((await call(app, people.admin, "POST", `/api/exp/${expense.id}/inventory`, { recipientId: people.admin.user.id, warehouseId: "WH-001" })).status, 409);
    assert.equal((await call(app, people.admin, "POST", `/api/exp/${expense.id}/expense`, { recipientId: people.admin.user.id })).status, 409);

    // 撤销去向必须写理由；有领用未归还时拒绝。
    const noReason = await call(app, people.admin, "POST", `/api/exp/${expense.id}/undo-disposition`, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "REJECT_REASON_REQUIRED");
    const blocked = await call(app, people.admin, "POST", `/api/exp/${expense.id}/undo-disposition`, { reason: "改判费用化" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "INVENTORY_ISSUED");
    assert.equal((await call(app, people.admin, "POST", `/api/inventory/${item.id}/return`, { reason: "退回" })).status, 200);

    const undone = await call(app, people.admin, "POST", `/api/exp/${expense.id}/undo-disposition`, { reason: "改判费用化" });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.dispositionDone, false);
    assert.equal(undone.body.dispositionMode, null);
    assert.equal(handle.store.inventory.get(item.id)?.status, "cancelled");

    // 重新判定：费用化不入库存。
    const cost = await call(app, people.admin, "POST", `/api/exp/${expense.id}/expense`, { recipientId: people.admin.user.id });
    assert.equal(cost.status, 200, JSON.stringify(cost.body));
    assert.equal(cost.body.dispositionMode, "expense");
    assert.equal(cost.body.dispositionDone, true);
    assert.equal(handle.store.inventory.get(item.id)?.status, "cancelled");
    assert.equal(await adminTodo(app, people, expense.id), undefined);

    // 报销与事前的关联不变，路径②仍然没有采购单。
    assert.equal(expense.preApprovalId, pre.id);
    assert.equal(handle.store.pos.size, 0);
  } finally {
    await app.close();
  }
});

test("TC-②-8 固资品类与达资本化档都建卡，S4 拒绝建卡人兼任保管人", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const byCategory = await paidExpense(app, people, {
      purpose: "垫付笔记本电脑",
      preAmount: "100.00",
      expAmount: "100.00",
      category: "fixed_asset",
      itemName: "笔记本",
      spec: "14 寸",
      invoiceNo: "EXP-DISP-ASSET-1",
      capexChoice: "asset",
    });
    assert.equal(byCategory.expense.disposition, "asset");
    assert.equal(
      (await call(app, people.admin, "POST", `/api/exp/${byCategory.expense.id}/expense`, { recipientId: people.admin.user.id })).body.error,
      "NEED_ASSET_CARD",
    );
    assert.equal(
      (await call(app, people.admin, "POST", `/api/exp/${byCategory.expense.id}/inventory`, { recipientId: people.admin.user.id, warehouseId: "WH-001" })).body.error,
      "NEED_ASSET_CARD",
    );

    const missing = await call(app, people.admin, "POST", `/api/exp/${byCategory.expense.id}/asset-card`, {
      custodianId: people.applicant.user.id,
      location: "",
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, "INVALID_INPUT");
    const sod = await call(app, people.admin, "POST", `/api/exp/${byCategory.expense.id}/asset-card`, {
      custodianId: people.admin.user.id,
      location: "前台",
    });
    assert.equal(sod.status, 409);
    assert.equal(sod.body.sodViolationCode, "S4");
    assert.equal(handle.store.assets.size, 0);

    const card = await call(app, people.admin, "POST", `/api/exp/${byCategory.expense.id}/asset-card`, {
      custodianId: people.applicant.user.id,
      location: "前台",
      name: "笔记本",
      spec: "14 寸",
      deptId: "D-ADMIN",
    });
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.expenseId, byCategory.expense.id);
    assert.equal(card.body.poId, null);
    assert.equal(card.body.grnId, null);
    assert.equal(card.body.assetNo, card.body.id);
    assert.equal(card.body.name, "笔记本");
    assert.equal(card.body.spec, "14 寸");
    assert.equal(card.body.deptId, "D-ADMIN");
    assert.equal(card.body.custodianId, people.applicant.user.id);
    assert.equal(card.body.location, "前台");
    assert.equal(card.body.purchaseDate, String(byCategory.expense.paidAt).slice(0, 10));
    assert.equal(card.body.amount, "100.00");
    assert.equal(card.body.capitalizedAmount, "100.00");
    assert.equal(card.body.poId, null);
    assert.equal(card.body.grnId, null);
    // 员工垫付没有采购单 / 收货单 / 三单匹配：打款后直接按报销金额建卡。
    assert.equal(handle.store.matches.size, 0);
    assert.equal(handle.store.expenses.get(byCategory.expense.id)?.dispositionDone, true);

    // 金额达到资本化档（8000）即使品类是耗材也建卡。
    const byCapex = await paidExpense(app, people, {
      purpose: "垫付机房设备",
      preAmount: "8000.00",
      expAmount: "8000.00",
      category: "consumable",
      itemName: "机房设备",
      invoiceNo: "EXP-DISP-ASSET-2",
      capexChoice: "asset",
    });
    assert.equal(byCapex.expense.disposition, "asset");
    const capexCard = await call(app, people.admin, "POST", `/api/exp/${byCapex.expense.id}/asset-card`, {
      custodianId: people.dept.user.id,
      location: "机房",
    });
    assert.equal(capexCard.status, 200, JSON.stringify(capexCard.body));
    assert.equal(capexCard.body.amount, "8000.00");
    assert.equal(capexCard.body.expenseId, byCapex.expense.id);
  } finally {
    await app.close();
  }
});

test("TC-②-8 页面有收货后处理入口：付款口径、建卡表单、费用化 / 低值入库二选一", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;
    assert.match(html, /付款口径 员工预付/);
    assert.match(html, /员工退回差额/);
    assert.match(html, /公司补付差额/);
    assert.match(html, /"exp-disposition"/);
    assert.match(html, /"exp-asset"/);
    assert.match(html, /exp-asset-custodian/);
    assert.match(html, /exp-inventory-warehouse/);
    // 费用化与低值入库二选一，但两种都要指定领用人
    assert.match(html, /exp-disposition-recipient/);
    assert.match(html, /领用人（谁拿走、谁在用）/);
    assert.match(html, /费用化和低值入库都要选领用人/);
    // 报销卡片与详情都写明申请人；领用人默认就是申请人，行政可以改
    assert.match(html, /"申请人 " \+ userName\(expense\.applicantId\)/);
    assert.match(html, /本单申请人 " \+ userName\(expense\.applicantId\)/);
    assert.match(html, /领用人默认就是他，可以改成实际拿走 \/ 在用的人/);
    assert.match(html, /recipient\.value = ownerId/);
    assert.match(html, /撤销去向/);
    assert.match(html, /"exp-undo-disposition": \(id\) => "\/api\/exp\/" \+ id \+ "\/undo-disposition"/);
    // 报销打款后去向未办完时仍留在进行中，办完才归档。
    assert.match(html, /expense\.status === "paid" && expense\.dispositionDone \? "paid_done"/);
    assert.match(html, /EXP: \["cancelled", "paid_done"\]/);
  } finally {
    await app.close();
  }
});

test("TC-②-8 差额按员工预付 − 报销记：报销超预付时公司补付差额", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const { expense } = await paidExpense(app, people, {
      purpose: "垫付加班餐费",
      preAmount: "100.00",
      expAmount: "150.00",
      invoiceNo: "EXP-DISP-DIFF-1",
    });
    assert.equal(expense.advanceAmount, "100.00");
    assert.equal(expense.advanceDiff, "-50.00");
    const payAudit = auditsOf(handle, "EXP", expense.id).find((row) => row.toStatus === "paid");
    assert.match(payAudit?.comment ?? "", /员工预付 100\.00 − 报销 150\.00 = 差额 -50\.00/);
    assert.match(payAudit?.comment ?? "", /公司补付差额/);
    // 差额处理不挡去向：打款后照样走费用化，但必须指定领用人。
    const noRecipient = await call(app, people.admin, "POST", `/api/exp/${expense.id}/expense`, {});
    assert.equal(noRecipient.status, 400);
    assert.equal(noRecipient.body.error, "INVALID_INPUT");
    const cost = await call(app, people.admin, "POST", `/api/exp/${expense.id}/expense`, { recipientId: people.admin.user.id });
    assert.equal(cost.status, 200, JSON.stringify(cost.body));
    assert.equal(cost.body.dispositionDone, true);
    assert.equal(cost.body.dispositionRecipientId, people.admin.user.id);
    const costAudit = auditsOf(handle, "EXP", expense.id).at(-1);
    assert.match(costAudit?.comment ?? "", /领用人 行政专员丙/);
  } finally {
    await app.close();
  }
});
