import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, createSubmitted, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function toSourcing(app: FastifyInstance, people: People, qty = 2) {
  const pr = await createSubmitted(app, people.applicant, { qty, estUnitPrice: "1500.00", purpose: "供应商家数夹具" });
  assert.equal((await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`)).status, 200);
  const doc = await call(app, people.admin, "GET", "/api/workspace");
  const current = doc.body.prs.find((row: { id: string }) => row.id === pr.id);
  assert.equal(current.status, "sourcing");
  assert.equal(current.rfqRequired, true);
  return { id: pr.id as string, amount: pr.amount as string, qty };
}

function quote(vendorName: string, unitPrice: string, qty: number, selected: boolean, leadTimeDays = 5) {
  return { vendorName, leadTimeDays, selected, lines: [{ qty, unitPrice }] };
}

test("①-5 只登记 1–2 家必须写原因，写清原因可以正常比价下单", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 2);

    // 两家但没写原因 → 拒绝
    const noReason = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, false),
        quote("供应商乙", "1500.00", 2, true),
      ],
    });
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error, "RFQ_SHORT_REASON_REQUIRED");
    assert.match(noReason.body.message, /2 家/);
    assert.equal(handle.store.quotes.size, 0);
    assert.equal(handle.store.prs.get(pr.id)?.status, "sourcing");

    // 原因只有空格也算没写
    const blankReason = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, false),
        quote("供应商乙", "1500.00", 2, true),
      ],
      shortQuoteReason: "   ",
    });
    assert.equal(blankReason.status, 422);
    assert.equal(blankReason.body.error, "RFQ_SHORT_REASON_REQUIRED");

    // 两家并写明原因 → 通过，原因入档并写进审计
    const ok = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, false),
        quote("供应商乙", "1500.00", 2, true),
      ],
      shortQuoteReason: "该型号只有这两家代理，其余需海外订货",
      nonLowestReason: "供应商乙交期更短，售后在本地",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "ready_for_po");
    const saved = [...handle.store.quotes.values()][0];
    assert.equal(saved.quotes.length, 2);
    assert.equal(saved.shortQuoteReason, "该型号只有这两家代理，其余需海外订货");
    assert.equal(saved.nonLowestReason, "供应商乙交期更短，售后在本地");
    const audit = auditsOf(handle, "PR", pr.id).at(-1);
    assert.match(audit?.comment ?? "", /2 家比价/);
    assert.match(audit?.comment ?? "", /不足 3 家/);
    assert.match(audit?.comment ?? "", /只有这两家代理/);
    assert.match(audit?.comment ?? "", /非最低价 2900\.00，原因：供应商乙交期更短/);

    // 照样能按选定报价下单
    const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery" });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.amount, "3000.00");
  } finally {
    await app.close();
  }
});

test("①-5 只登记 1 家也能走，但要写明唯一供应商；满 3 家不强制写原因", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);

    const single = await toSourcing(app, people, 1);
    const noReason = await call(app, people.admin, "POST", `/api/pr/${single.id}/rfq`, {
      quotes: [quote("唯一供应商", "1500.00", 1, true)],
    });
    assert.equal(noReason.status, 422);
    assert.equal(noReason.body.error, "RFQ_SHORT_REASON_REQUIRED");
    assert.match(noReason.body.message, /1 家/);

    const ok = await call(app, people.admin, "POST", `/api/pr/${single.id}/rfq`, {
      quotes: [quote("唯一供应商", "1500.00", 1, true)],
      shortQuoteReason: "客户指定品牌，国内唯一授权代理",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const saved = [...handle.store.quotes.values()][0];
    assert.equal(saved.quotes.length, 1);
    assert.equal(saved.shortQuoteReason, "客户指定品牌，国内唯一授权代理");

    const three = await toSourcing(app, people, 1);
    const full = await call(app, people.admin, "POST", `/api/pr/${three.id}/rfq`, {
      quotes: [
        quote("甲", "1500.00", 1, false),
        quote("乙", "1480.00", 1, true),
        quote("丙", "1520.00", 1, false),
      ],
    });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    const fullSaved = [...handle.store.quotes.values()].find((row) => row.prId === three.id);
    assert.equal(fullSaved?.shortQuoteReason, null);
  } finally {
    await app.close();
  }
});

test("①-5 可以自行添加更多供应商，4 家以上照常登记，上限 10 家", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 1);

    const five = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("甲", "1500.00", 1, false),
        quote("乙", "1480.00", 1, true),
        quote("丙", "1520.00", 1, false),
        quote("丁", "1490.00", 1, false),
        quote("戊", "1510.00", 1, false),
      ],
    });
    assert.equal(five.status, 200, JSON.stringify(five.body));
    const saved = [...handle.store.quotes.values()][0];
    assert.equal(saved.quotes.length, 5);
    assert.equal(saved.shortQuoteReason, null);

    const other = await toSourcing(app, people, 1);
    const tooMany = await call(app, people.admin, "POST", `/api/pr/${other.id}/rfq`, {
      quotes: Array.from({ length: 11 }, (_, index) => quote("供应商" + (index + 1), "1500.00", 1, index === 0)),
    });
    assert.equal(tooMany.status, 422);
    assert.equal(tooMany.body.error, "RFQ_QUOTES");
  } finally {
    await app.close();
  }
});

test("①-5 页面支持添加/移除供应商、少于 3 家填原因，输入左对齐", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    assert.match(html, /＋ 添加供应商/);
    assert.match(html, /移除/);
    assert.match(html, /rfq-short-reason/);
    assert.match(html, /只有 " \+ count \+ " 家可采购的原因/);
    assert.match(html, /最多登记 10 家报价/);
    // 输入框统一左对齐
    assert.match(html, /\.rfq-cell input, \.rfq-days \{ min-width: 0; width: 100%; text-align: left;/);
    assert.match(html, /\.rfq-del \{/);
    assert.match(html, /\.rfq-reason \{/);
  } finally {
    await app.close();
  }
});
