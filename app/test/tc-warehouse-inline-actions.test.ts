import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, createSubmitted, loginActors } from "./helpers.js";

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
  const inbound = await call(app, people.admin, "POST", `/api/po/${po.body.id}/inventory`, {
    warehouseId: "WH-001",
    location: "A 架",
  });
  assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
  return { people, item: inbound.body.items[0] as { id: string; qty: number; issuedQty: number } };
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
    assert.match(html, /button\("确认领用", "wh-issue", item\.id\)/);
    assert.match(html, /button\("确认归还", "wh-return", item\.id, "ghost"\)/);
    assert.match(html, /button\("取消", "wh-cancel", item\.id, "ghost"\)/);
    // 一次只开一行，页面按状态判断，不能靠猜
    assert.match(html, /let warehouseAction = null;/);
    assert.match(html, /warehouseAction = \{ id, mode: act === "wh-issue-open" \? "issue" : "return" \};/);
    // 提交走真实接口，办完清状态并刷新
    assert.match(html, /api\("\/api\/inventory\/" \+ id \+ "\/issue"/);
    assert.match(html, /api\("\/api\/inventory\/" \+ id \+ "\/return"/);
    assert.match(html, /warehouseAction = null;\s*\n\s*await refresh\(\);/);
    // 非仓库管理员点了也只会收到提示，不会发请求
    assert.match(html, /只有仓库管理员能领用或归还/);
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
