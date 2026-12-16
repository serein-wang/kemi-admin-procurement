import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, issueTermsPo, loginActors } from "./helpers.js";

/** 走到「验收不合格待处理」：收货时选不合格并写原因。 */
async function toReceiptRejected() {
  const { app, handle } = await boot();
  const people = await loginActors(app);
  const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "after_delivery" });
  assert.equal(po.status, "awaiting_receipt");
  const rejected = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, {
    result: "rejected",
    comment: "外壳划伤，整批退回",
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(handle.store.pos.get(po.id)?.status, "receipt_rejected");
  return { app, handle, people, po };
}

test("验收不合格后不能建卡、费用化、入库、登记发票或匹配", async () => {
  const { app, people, po } = await toReceiptRejected();
  try {
    const asset = await call(app, people.admin, "POST", `/api/po/${po.id}/asset-card`, {
      custodianId: people.finance.user.id,
      location: "A-101",
    });
    assert.equal(asset.status, 409, JSON.stringify(asset.body));

    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id,})).status, 409);
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id,})).status, 409);
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/close`, {})).status, 409);

    const invoice = await call(app, people.finance, "POST", "/api/invoices", {
      poId: po.id,
      invoiceNo: "REJ-0001",
      invoiceType: "special",
      amount: po.amount,
      tax: "0.00",
    });
    assert.equal(invoice.status, 409, JSON.stringify(invoice.body));

    const match = await call(app, people.finance, "POST", "/api/matches", { poId: po.id });
    assert.equal(match.status, 409, JSON.stringify(match.body));
  } finally {
    await app.close();
  }
});

test("验收不合格：行政可取消申购、退回供应商并释放预算", async () => {
  const { app, handle, people, po } = await toReceiptRejected();
  try {
    const noReason = await call(app, people.admin, "POST", `/api/po/${po.id}/return-vendor`, {});
    // 采购单已带验收不合格原因，允许直接沿用；空理由也能退，但理由必须落在采购单上。
    assert.equal(noReason.status, 200, JSON.stringify(noReason.body));
    assert.equal(noReason.body.status, "cancelled");
    assert.equal(noReason.body.rejectReason, "外壳划伤，整批退回");

    assert.equal(handle.store.pos.get(po.id)?.status, "cancelled");
    assert.equal(handle.store.pos.get(po.id)?.reserveStatus, "released");
    assert.equal(handle.store.prs.get(handle.store.pos.get(po.id)!.prId)?.status, "cancelled");

    const todos = await call(app, people.admin, "GET", "/api/todos");
    assert.ok(!(todos.body.todos as Array<{ id: string }>).some((row) => row.id === po.id));

    // 已取消的采购单不能再走验收
    const again = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, {
      result: "accepted",
    });
    assert.equal(again.status, 409, JSON.stringify(again.body));
  } finally {
    await app.close();
  }
});

test("验收不合格：转售后 → 售后完成 → 重新验收继续原流程", async () => {
  const { app, handle, people, po } = await toReceiptRejected();
  try {
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/after-sales`, {})).status, 403);

    const started = await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales`, {
      note: "联系供应商换货",
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.status, "after_sales");
    assert.equal(started.body.afterSalesNote, "联系供应商换货");

    // 售后期间仍不能建卡/费用化
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id,})).status, 409);

    const done = await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales-resolve`, {
      note: "已换新机",
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status, "awaiting_receipt");
    assert.equal(done.body.afterSalesNote, "已换新机");

    const ok = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(handle.store.pos.get(po.id)?.status, "fully_received");
    assert.equal(handle.store.pos.get(po.id)?.receiptIssueReason, "外壳划伤，整批退回");
  } finally {
    await app.close();
  }
});

test("验收不合格进行政待办，售后处理中也有待办", async () => {
  const { app, people, po } = await toReceiptRejected();
  try {
    const pending = await call(app, people.admin, "GET", "/api/todos");
    const row = (pending.body.todos as Array<{ id: string; step: string }>).find((item) => item.id === po.id);
    assert.ok(row, JSON.stringify(pending.body));
    assert.match(row.step, /验收不合格/);

    await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales`, { note: "寄回维修" });
    const after = await call(app, people.admin, "GET", "/api/todos");
    const next = (after.body.todos as Array<{ id: string; step: string }>).find((item) => item.id === po.id);
    assert.ok(next, JSON.stringify(after.body));
    assert.match(next.step, /售后/);

    // 申请人此时没有这张单的待办，不该被要求继续收货
    const mine = await call(app, people.applicant, "GET", "/api/todos");
    assert.ok(!(mine.body.todos as Array<{ id: string }>).some((item) => item.id === po.id));
  } finally {
    await app.close();
  }
});

test("部分收货后不合格：只把不合格批次挂起，售后完成可继续收剩余", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "100.00", qty: 2, paymentTerms: "after_delivery" });
    const first = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, {
      result: "accepted",
      qtyReceived: 1,
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(handle.store.pos.get(po.id)?.status, "partially_received");

    const rejected = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, {
      result: "rejected",
      comment: "第二台开不了机",
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(handle.store.pos.get(po.id)?.status, "receipt_rejected");

    await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales`, { note: "返修" });
    const done = await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales-resolve`, {
      note: "已修复",
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status, "partially_received");

    const rest = await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" });
    assert.equal(rest.status, 200, JSON.stringify(rest.body));
    assert.equal(handle.store.pos.get(po.id)?.status, "fully_received");
  } finally {
    await app.close();
  }
});

test("售后处理中也能取消申购、退回供应商", async () => {
  const { app, handle, people, po } = await toReceiptRejected();
  try {
    await call(app, people.admin, "POST", `/api/po/${po.id}/after-sales`, { note: "先送修看看" });
    const returned = await call(app, people.admin, "POST", `/api/po/${po.id}/return-vendor`, {
      reason: "厂家无法修复，取消申购退回",
    });
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    assert.equal(returned.body.status, "cancelled");
    assert.equal(handle.store.pos.get(po.id)?.reserveStatus, "released");
    assert.equal(handle.store.prs.get(handle.store.pos.get(po.id)!.prId)?.status, "cancelled");

    const todos = await call(app, people.admin, "GET", "/api/todos");
    assert.ok(!(todos.body.todos as Array<{ id: string }>).some((row) => row.id === po.id));
  } finally {
    await app.close();
  }
});

test("售后处理中的卡片同时给出「售后完成」和「退回供应商」两个出口", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;
    const start = html.indexOf('po.status === "after_sales"');
    assert.ok(start > 0, "缺少售后处理中的按钮块");
    const next = html.indexOf('if ((po.status === "awaiting_receipt"', start);
    assert.ok(next > start, "售后块后面应接验收块");
    const block = html.slice(start, next);
    assert.match(block, /售后完成，继续验收/);
    assert.match(block, /button\("取消申购，退回供应商", "po-return-vendor", po\.id, "danger"\)/);
    // 一个填写框带两个选项，不要再摆两个输入框
    assert.equal((block.match(/po-reject-note/g) || []).length, 1);
    assert.equal((block.match(/document\.createElement\("input"\)/g) || []).length, 1);

    // 验收不合格待处理同样是「一个填写框 + 两个选项」
    const rejectedStart = html.indexOf('po.status === "receipt_rejected"');
    assert.ok(rejectedStart > 0);
    const rejectedBlock = html.slice(rejectedStart, html.indexOf('po.status === "after_sales"', rejectedStart));
    assert.equal((rejectedBlock.match(/po-reject-note/g) || []).length, 1);
    assert.equal((rejectedBlock.match(/document\.createElement\("input"\)/g) || []).length, 1);
    assert.match(rejectedBlock, /button\("取消申购，退回供应商", "po-return-vendor", po\.id, "danger"\)/);
    assert.match(rejectedBlock, /button\("转售后维修 \/ 换货", "po-after-sales", po\.id\)/);
  } finally {
    await app.close();
  }
});
