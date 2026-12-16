import assert from "node:assert/strict";
import test from "node:test";
import { auditsOf, boot, call, createSubmitted, loginActors } from "./helpers.js";

/**
 * 仓库查询页原来只能看：在库条目要办领用得回单据区找那张台账卡。
 * 现在库存台账每行带「领用 / 归还」，表单就地展开，办完台账与领用记录一起刷新。
 */

async function lowValueInStock(app: Awaited<ReturnType<typeof boot>>["app"]) {
  const people = await loginActors(app);
  const pr = await createSubmitted(app, people.applicant, {
    qty: 3,
    estUnitPrice: "50.00",
    category: "low_value",
    purpose: "仓库领用夹具",
  });
  await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
  await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq-waive`, { reasonCode: "LOW_VALUE" });
  const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, {
    paymentTerms: "after_delivery",
    vendorName: "文具商",
  });
  assert.equal(po.status, 200, JSON.stringify(po.body));
  await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive-batch`, { result: "accepted" });
  const inbound = await call(app, people.admin, "POST", `/api/po/${po.body.id}/inventory`, { recipientId: people.admin.user.id,
    warehouseId: "WH-001",
    location: "A 架",
  });
  assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
  const itemId = inbound.body.items[0].id as string;
  // 低值入库要指定领用人，入库即领用；这里先把实物归还，台账回到在库供领用测试。
  const back = await call(app, people.admin, "POST", `/api/inventory/${itemId}/return`, { reason: "夹具回到在库" });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.status, "in_stock");
  return { people, item: back.body as { id: string; qty: number; issuedQty: number } };
}

test("仓库台账每行带领用/归还，表单就地展开，只有仓库管理员能点", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 表头多一列「操作」
    assert.match(html, /"当前领用人", "最近领用", "操作"\]/);
    // 在库给领用，已领用给归还，非管理员不出按钮
    assert.match(html, /if \(manage && row\.status !== "cancelled"\) \{/);
    assert.match(html, /if \(remaining > 0\) opsTd\.append\(button\("领用", "wh-issue-open", row\.id, "ghost"\)\);/);
    assert.match(html, /if \(row\.issuedQty > 0\) opsTd\.append\(button\("归还", "wh-return-open", row\.id, "ghost"\)\);/);
    // 展开的表单字段与提交动作
    assert.match(html, /recipient\.dataset\.field = "wh-recipient"/);
    assert.match(html, /qty\.dataset\.field = "wh-qty"/);
    assert.match(html, /note\.dataset\.field = "wh-note"/);
    assert.match(html, /reason\.dataset\.field = "wh-return-reason"/);
    // 归还必须选到具体那条领用：谁领的、几件、哪天领的
    assert.match(html, /record\.dataset\.field = "wh-issue"/);
    assert.match(html, /qty\.dataset\.field = "wh-return-qty"/);
    assert.match(html, /归还哪条领用（谁领的）/);
    assert.match(html, /issue\.recipientId\) \+ " · " \+ issue\.qty \+ " 件 · "/);
    assert.match(html, /button\("确认领用", "wh-issue", item\.id\)/);
    assert.match(html, /button\("确认归还", "wh-return", item\.id, "ghost"\)/);
    assert.match(html, /button\("取消", "wh-cancel", item\.id, "ghost"\)/);
    // 一次只开一行，页面按状态判断，不能靠猜
    assert.match(html, /let warehouseAction = null;/);
    assert.match(html, /warehouseAction = \{ id, mode: act === "wh-issue-open" \? "issue" : "return" \};/);
    // 提交走真实接口，办完清状态并刷新
    assert.match(html, /api\("\/api\/inventory\/" \+ id \+ "\/issue"/);
    assert.match(html, /api\("\/api\/inventory\/" \+ id \+ "\/return"/);
    assert.match(html, /issueId,/);
    assert.match(html, /warehouseAction = null;\s*\n\s*await refresh\(\);/);
    // 非仓库管理员点了也只会收到提示，不会发请求
    assert.match(html, /只有仓库管理员能领用或归还/);
    // 领用记录页同样能直接归还，切回台账并预选这条记录
    assert.match(html, /"状态", "备注", "操作"\]/);
    assert.match(html, /button\("归还", "wh-return-issue", entry\.row\.id, "ghost"\)/);
    assert.match(html, /back\.dataset\.issue = entry\.issue\.id;/);
    assert.match(html, /warehouseAction = \{ id, mode: "return", issueId: target\.dataset\.issue \|\| null \};/);
    assert.match(html, /if \(warehouseAction\.issueId\) pickIssue\(warehouseAction\.issueId\);/);
  } finally {
    await app.close();
  }
});

test("台账行里的领用与归还能真跑通：库存扣减、状态变化、归还后恢复", async () => {
  const { app } = await boot();
  try {
    const { people, item } = await lowValueInStock(app);

    // 页面「确认领用」发的就是这三个字段
    const issued = await call(app, people.admin, "POST", `/api/inventory/${item.id}/issue`, {
      recipientId: people.applicant.user.id,
      qty: 1,
      note: "台账页直接领用",
    });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.equal(issued.body.issuedQty, 1);
    assert.equal(issued.body.status, "partially_issued");
    assert.equal(issued.body.issues.at(-1).note, "台账页直接领用");

    // 领完剩余两件后没有在库，页面就不出「领用」
    await call(app, people.admin, "POST", `/api/inventory/${item.id}/issue`, {
      recipientId: people.applicant.user.id,
      qty: 2,
    });
    const full = await call(app, people.admin, "GET", `/api/inventory/${item.id}`);
    assert.equal(full.body.issuedQty, 3);
    assert.equal(full.body.status, "issued");

    // 已领用超过 0 时页面给「归还」，归还后回到在库
    const returned = await call(app, people.admin, "POST", `/api/inventory/${item.id}/return`, {
      reason: "台账页归还",
    });
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    assert.equal(returned.body.issuedQty, 0);
    assert.equal(returned.body.status, "in_stock");

    // 只读账号照旧只能查，不能领
    const denied = await call(app, people.finance, "POST", `/api/inventory/${item.id}/issue`, {
      recipientId: people.applicant.user.id,
      qty: 1,
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
  } finally {
    await app.close();
  }
});

test("归还按领用记录走：只冲选中的那条，审计写明是谁退回的", async () => {
  const { app, handle } = await boot();
  try {
    const { people, item } = await lowValueInStock(app);
    const first = await call(app, people.admin, "POST", `/api/inventory/${item.id}/issue`, {
      recipientId: people.applicant.user.id,
      qty: 1,
      note: "申请人领一支",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await call(app, people.admin, "POST", `/api/inventory/${item.id}/issue`, {
      recipientId: people.cashier.user.id,
      qty: 2,
      note: "出纳领两支",
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));

    const detail = await call(app, people.admin, "GET", `/api/inventory/${item.id}`);
    const issues = detail.body.issues as Array<{ id: string; recipientId: string; qty: number; returnedAt: string | null }>;
    const applicantIssue = issues.find((row) => row.recipientId === people.applicant.user.id);
    const cashierIssue = issues.find((row) => row.recipientId === people.cashier.user.id);
    assert.ok(applicantIssue && cashierIssue);

    // 只还申请人那条，出纳那条原样留着
    const returned = await call(app, people.admin, "POST", `/api/inventory/${item.id}/return`, {
      issueId: applicantIssue.id,
      reason: "申请人退回",
    });
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    assert.equal(returned.body.issuedQty, 2);
    assert.equal(returned.body.status, "partially_issued");
    const after = returned.body.issues as Array<{ id: string; recipientId: string; returnedAt: string | null; returnReason: string | null }>;
    assert.equal(after.find((row) => row.id === applicantIssue.id)?.returnedAt !== null, true);
    assert.equal(after.find((row) => row.id === applicantIssue.id)?.returnReason, "申请人退回");
    assert.equal(after.find((row) => row.id === cashierIssue.id)?.returnedAt, null);

    // 审计写明退回人
    const audit = auditsOf(handle, "INVT", item.id).at(-1);
    assert.match(audit?.comment ?? "", /申请人甲 退回/);
    assert.equal(audit?.actorId, people.admin.user.id);

    // 已归还的记录不能再还，数量超这条记录也拒绝
    const again = await call(app, people.admin, "POST", `/api/inventory/${item.id}/return`, {
      issueId: applicantIssue.id,
    });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.error, "ISSUE_NOT_OPEN");
    const tooMany = await call(app, people.admin, "POST", `/api/inventory/${item.id}/return`, {
      issueId: cashierIssue.id,
      qty: 3,
    });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.equal(tooMany.body.error, "INVALID_QTY");
  } finally {
    await app.close();
  }
});
