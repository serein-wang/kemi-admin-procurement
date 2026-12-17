import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, createSubmitted, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

/** 走到已验收：低值单据走简化矩阵，不用配审批阈值。 */
async function receivedLowValue(app: FastifyInstance, people: People, qty = 5, unitPrice = "100.00") {
  const pr = await createSubmitted(app, people.applicant, {
    qty,
    estUnitPrice: unitPrice,
    category: "low_value",
    purpose: "低值易耗品夹具",
  });
  const approved = await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq-waive`, { reasonCode: "LOW_VALUE" })).status, 200);
  const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, {
    paymentTerms: "after_delivery",
    vendorName: "文具商",
  });
  assert.equal(po.status, 200, JSON.stringify(po.body));
  const grn = await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive-batch`, { result: "accepted" });
  assert.equal(grn.status, 200, JSON.stringify(grn.body));
  return po.body as { id: string; amount: string };
}

test("①-8b 费用化不入库存，低值入库生成台账，领用与归还都记人记时间", async () => {
  const { app, handle, erp } = await boot();
  try {
    const people = await loginActors(app);

    // 费用化：不入库存、不产生台账
    const expPo = await receivedLowValue(app, people, 2, "50.00");
    const expense = await call(app, people.admin, "POST", `/api/po/${expPo.id}/expense`, { recipientId: people.admin.user.id });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal(expense.body.dispositionMode, "expense");
    assert.equal(handle.store.inventory.size, 0);
    assert.equal(erp.calls.length, 0);
    // 已费用化后不能再入库
    const lateInbound = await call(app, people.admin, "POST", `/api/po/${expPo.id}/inventory`, { recipientId: people.admin.user.id, warehouseId: "WH-001" });
    assert.equal(lateInbound.status, 409);

    // 低值入库：生成台账
    const po = await receivedLowValue(app, people, 5, "100.00");
    const inbound = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id,
      warehouseId: "WH-001",
      location: "B 架",
    });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    assert.equal(inbound.body.po.dispositionMode, "inventory");
    assert.equal(inbound.body.items.length, 1);
    const itemId = inbound.body.items[0].id as string;
    assert.equal(inbound.body.items[0].itemName, "显示器");
    assert.equal(inbound.body.items[0].qty, 5);
    // 领用人在入库时就定下来：整行当场记一条领用，台账状态随之为 issued。
    assert.equal(inbound.body.items[0].issuedQty, 5);
    assert.equal(inbound.body.items[0].status, "issued");
    assert.equal(inbound.body.items[0].issues.length, 1);
    assert.equal(inbound.body.items[0].issues[0].recipientId, people.admin.user.id);
    assert.equal(inbound.body.items[0].issues[0].note, "入库即领用");
    assert.equal(inbound.body.items[0].warehouseId, "WH-001");
    assert.equal(inbound.body.items[0].location, "B 架");
    assert.equal(inbound.body.items[0].keeperId, people.admin.user.id);
    assert.equal(erp.calls.length, 1);
    assert.equal(erp.calls[0]?.sessionKind, "admin_inbound");
    // 已入库后不能再费用化
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 409);

    // 入库即领用后，不先归还就不能撤销去向。
    const earlyUndo = await call(app, people.admin, "POST", `/api/po/${po.id}/undo-disposition`, { reason: "先试一下" });
    assert.equal(earlyUndo.status, 409);
    assert.equal(earlyUndo.body.error, "INVENTORY_ISSUED");

    // 归还：台账回到在库，领用记录保留
    const back = await call(app, people.admin, "POST", `/api/inventory/${itemId}/return`, { reason: "领用人退回" });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.status, "in_stock");
    assert.equal(back.body.issuedQty, 0);
    assert.equal(back.body.issues[0].returnedAt !== null, true);
    assert.equal(back.body.issues[0].returnReason, "领用人退回");

    // 超量、非整数、不存在的人都拒
    assert.equal(
      (await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, { recipientId: people.applicant.user.id, qty: 99 })).status,
      422,
    );
    assert.equal(
      (await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, { recipientId: people.applicant.user.id, qty: 1.5 })).status,
      422,
    );
    assert.equal(
      (await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, { recipientId: "USR-NOPE", qty: 1 })).status,
      404,
    );

    // 部分领用：只领 2 件
    const first = await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, {
      recipientId: people.applicant.user.id,
      qty: 2,
      note: "前台领用",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, "partially_issued");
    assert.equal(first.body.issuedQty, 2);
    assert.equal(first.body.issues.length, 2);
    const mine = first.body.issues.find((issue: { recipientId: string }) => issue.recipientId === people.applicant.user.id);
    assert.equal(mine.issuedById, people.admin.user.id);
    assert.ok(mine.issuedAt);
    assert.equal(mine.returnedAt, null);
    assert.equal(first.body.issues[0].returnedAt !== null, true);

    // 剩下的 3 件也领出去后不能撤销去向，先归还才能撤销
    const all = await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, {
      recipientId: people.cashier.user.id,
      qty: 3,
    });
    assert.equal(all.body.status, "issued");
    const blocked = await call(app, people.admin, "POST", `/api/po/${po.id}/undo-disposition`, { reason: "重新判定" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "INVENTORY_ISSUED");
    assert.equal((await call(app, people.admin, "POST", `/api/inventory/${itemId}/return`, {})).status, 200);

    const undone = await call(app, people.admin, "POST", `/api/po/${po.id}/undo-disposition`, { reason: "重新判定" });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.dispositionDone, false);
    assert.equal(undone.body.dispositionMode, null);
    assert.equal(handle.store.inventory.get(itemId)?.status, "cancelled");
    // 撤销后不能领用，也查得到作废记录
    assert.equal(
      (await call(app, people.admin, "POST", `/api/inventory/${itemId}/issue`, { recipientId: people.applicant.user.id, qty: 1 })).status,
      409,
    );
    const listed = await call(app, people.admin, "GET", "/api/workspace");
    const row = listed.body.inventory.find((item: { id: string }) => item.id === itemId);
    assert.equal(row.status, "cancelled");
    assert.equal(row.issues.length, 3);

    const audit = auditsOf(handle, "INVT", itemId).map((entry) => entry.comment).join("\n");
    assert.match(audit, /低值入库/);
    assert.match(audit, /领用/);
    assert.match(audit, /归还/);
    assert.match(audit, /撤销低值入库/);
  } finally {
    await app.close();
  }
});

test("①-8b 只有行政能办，财务和申请人不能替办；台账可按状态和领用人查", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await receivedLowValue(app, people, 3, "100.00");

    assert.equal(
      (await call(app, people.finance, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.finance.user.id, warehouseId: "WH-001" })).status,
      403,
    );
    assert.equal(
      (await call(app, people.applicant, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.applicant.user.id, warehouseId: "WH-001" })).status,
      403,
    );

    // 不选仓库直接拒绝
    const noWarehouse = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id,});
    assert.equal(noWarehouse.status, 422);
    assert.equal(noWarehouse.body.error, "WAREHOUSE_REQUIRED");
    assert.equal(handle.store.inventory.size, 0);

    const inbound = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.dept.user.id, warehouseId: "WH-002" });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    const itemId = inbound.body.items[0].id as string;
    assert.equal(inbound.body.items[0].warehouseId, "WH-002");
    assert.equal(inbound.body.items[0].location, "");
    const warehouses = await call(app, people.applicant, "GET", "/api/warehouses");
    assert.equal(warehouses.body.warehouses.some((row: { id: string }) => row.id === "WH-002"), true);

    assert.equal(
      (await call(app, people.finance, "POST", `/api/inventory/${itemId}/issue`, { recipientId: people.finance.user.id, qty: 1 })).status,
      403,
    );
    // 入库即领用：领用人在入库时已登记，台账直接是已领用
    const listed = await call(app, people.applicant, "GET", "/api/workspace");
    const row = listed.body.inventory.find((item: { id: string }) => item.id === itemId);
    assert.equal(row.status, "issued");
    assert.equal(row.issuedQty, 3);
    assert.equal(row.issues[0].recipientId, people.dept.user.id);
    assert.equal(row.poId, po.id);
  } finally {
    await app.close();
  }
});

test("①-8b 费用化与低值入库都要指定领用人：缺人拒办、办完记到单据上", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);

    // 费用化：不填领用人直接拒绝，单据保持未办理
    const costPo = await receivedLowValue(app, people, 2, "50.00");
    const noRecipient = await call(app, people.admin, "POST", `/api/po/${costPo.id}/expense`, {});
    assert.equal(noRecipient.status, 400);
    assert.equal(noRecipient.body.error, "INVALID_INPUT");
    assert.equal(handle.store.pos.get(costPo.id)?.dispositionDone, false);
    const ghost = await call(app, people.admin, "POST", `/api/po/${costPo.id}/expense`, { recipientId: "USR-NOPE" });
    assert.equal(ghost.status, 404);
    const cost = await call(app, people.admin, "POST", `/api/po/${costPo.id}/expense`, {
      recipientId: people.applicant.user.id,
    });
    assert.equal(cost.status, 200, JSON.stringify(cost.body));
    assert.equal(cost.body.dispositionRecipientId, people.applicant.user.id);
    const costAudit = auditsOf(handle, "PO", costPo.id).at(-1);
    assert.match(costAudit?.comment ?? "", /领用人 申请人甲/);

    // 低值入库：不填领用人同样拒绝，填了才生成台账并当场记领用
    const stockPo = await receivedLowValue(app, people, 4, "30.00");
    const noRecipientInbound = await call(app, people.admin, "POST", `/api/po/${stockPo.id}/inventory`, {
      warehouseId: "WH-001",
    });
    assert.equal(noRecipientInbound.status, 400);
    assert.equal(noRecipientInbound.body.error, "INVALID_INPUT");
    assert.equal(handle.store.inventory.size, 0);
    const inbound = await call(app, people.admin, "POST", `/api/po/${stockPo.id}/inventory`, {
      warehouseId: "WH-001",
      recipientId: people.dept.user.id,
    });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    assert.equal(inbound.body.po.dispositionRecipientId, people.dept.user.id);
    assert.equal(inbound.body.items[0].issues[0].recipientId, people.dept.user.id);
  } finally {
    await app.close();
  }
});

test("仓库是主数据：可选、必须有、行政可新增，重名与越权被拒", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);

    const listed = await call(app, people.applicant, "GET", "/api/warehouses");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.warehouses.length >= 3, true);
    assert.equal(listed.body.warehouses.every((row: { active: boolean }) => row.active), true);

    const created = await call(app, people.admin, "POST", "/api/warehouses", {
      name: "测试分仓",
      location: "B1 储物间",
      companyCode: "SZ",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.name, "测试分仓");
    const duplicated = await call(app, people.admin, "POST", "/api/warehouses", { name: "测试分仓" });
    assert.equal(duplicated.status, 409);
    assert.equal(
      (await call(app, people.finance, "POST", "/api/warehouses", { name: "财务私仓" })).status,
      403,
    );

    const po = await receivedLowValue(app, people, 2, "100.00");
    const badWarehouse = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id, warehouseId: "WH-999" });
    assert.equal(badWarehouse.status, 422);
    assert.equal(badWarehouse.body.error, "WAREHOUSE_NOT_FOUND");
    const inbound = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id,
      warehouseId: created.body.id,
      location: "1 号架",
    });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    assert.equal(inbound.body.items[0].warehouseId, created.body.id);
  } finally {
    await app.close();
  }
});

test("①-8b 去向表单的领用人默认请购申请人，行政可以改", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = String(page.body);
    // 公司采购侧：默认请购申请人领用，下拉仍可选别人。
    assert.match(html, /const requester = \(workspace\.prs \|\| \[\]\)\.find\(\(row\) => row\.id === po\.prId\)/);
    assert.match(html, /recipient\.value = requesterId/);
    assert.match(html, /领用人（谁拿走、谁在用）/);
  } finally {
    await app.close();
  }
});
