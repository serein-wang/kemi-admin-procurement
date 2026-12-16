import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, issueTermsPo, loginActors } from "./helpers.js";

async function buildTailPayment(app: Awaited<ReturnType<typeof boot>>["app"]) {
  const people = await loginActors(app);
  const po = await issueTermsPo(app, people, { unitPrice: "100.00", paymentTerms: "prepay" });
  const prepay = await call(app, people.admin, "POST", "/api/prepay", {
    poId: po.id,
    amount: "40.00",
    proforma: { invoiceNo: "PF-TAIL", amount: "100.00", tax: "0.00" },
  });
  const prepayId = prepay.body.id as string;
  await call(app, people.admin, "POST", `/api/prepay/${prepayId}/submit`);
  await call(app, people.dept, "POST", `/api/prepay/${prepayId}/dept-approve`);
  await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-approve`);
  await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/pay`, { bankRef: "BANK-TAIL-FIX" });
  await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue`, { voucherRef: "VCH-TAIL-FIX" });
  await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" });
  await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id });
  await call(app, people.finance, "POST", "/api/invoices", {
    poId: po.id,
    invoiceNo: "INV-TAIL-FIX",
    invoiceType: "general",
    amount: "90.00",
    tax: "0.00",
  });
  await call(app, people.finance, "POST", "/api/matches", { poId: po.id });
  await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle`);
  const tail = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
  return { people, po, prepayId, tail };
}

test("①-P9 尾款付款单带 prepay_tail 标记与应付余额", async () => {
  const { app, handle } = await boot();
  try {
    const { po, prepayId, tail } = await buildTailPayment(app);
    assert.equal(tail.status, 200, JSON.stringify(tail.body));
    assert.equal(tail.body.sourceType, "prepay_tail");
    assert.equal(tail.body.amount, "50.00");
    assert.equal(tail.body.status, "submitted");
    assert.equal(handle.store.pos.get(po.id)?.status, "payment_pending");
    const invoice = handle.store.invoiceByPo(po.id);
    const prepay = handle.store.prepays.get(prepayId);
    assert.equal(Number(invoice?.amount) - Number(prepay?.amount), 50);
  } finally {
    await app.close();
  }
});

test("①-P9 财务环节的尾款单据写明「尾款」、应付余额与批准动作", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 卡片标题与阶段：尾款不是笼统的「付款」
    assert.match(html, /const isTail = pay\.sourceType === "prepay_tail";/);
    assert.match(html, /const kindWord = isTail \? "尾款" : "付款";/);
    assert.match(html, /title\.textContent = pay\.docNo \+ " · " \+ kindWord \+ " " \+ moneyText\(pay\.amount, pay\.currency\);/);
    assert.match(html, /尾款（预付核销后的应付余额）/);
    assert.match(html, /function payStageText\(pay\)/);
    assert.match(html, /待财务批准/);
    assert.match(html, /待总经理批准/);
    assert.match(html, /待出纳付款/);

    // 尾款算式：正式发票 − 已预付 = 应付尾款
    assert.match(html, /尾款 = 正式发票 " \+ moneyText\(invoice\.amount, pay\.currency\)/);
    assert.match(html, /function tailCalcText\(pay\)/);
    assert.match(html, /尾款金额 " : "金额 "/);

    // 三个环节的按钮都点名尾款
    assert.match(html, /button\(isTail \? "批准尾款" : "批准付款", "pay-approve", pay\.id\)/);
    assert.match(html, /button\(isTail \? "总经理批准尾款" : "总经理批准付款", "pay-ceo", pay\.id\)/);
    assert.match(html, /button\(isTail \? "出纳付尾款" : "出纳付款", "pay", pay\.id\)/);

    // 采购单卡片也标出待付尾款与尾款单号
    assert.match(html, /po\.status === "payment_pending" && tailPay \? "待付尾款" : statusLabel\(po\.status\)/);
    assert.match(html, /尾款 " \+ tailPay\.docNo/);
    assert.match(html, /尾款（预付核销后的余额，走同一套付款审批）/);
  } finally {
    await app.close();
  }
});
