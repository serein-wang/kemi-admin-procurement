import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { boot, call, createSubmitted, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function toSourcing(app: FastifyInstance, people: People, qty = 2) {
  const pr = await createSubmitted(app, people.applicant, { qty, estUnitPrice: "1500.00", purpose: "比价数量夹具" });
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

test("①-5 选定家数量必须等于申请数量，数量不符不许登记也不许下推", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 2);

    // 选定家报 1 件（申请 2 件）→ 拒绝
    const short = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, false, 7),
        quote("供应商乙", "1500.00", 1, true),
        quote("供应商丙", "1550.00", 2, false, 9),
      ],
    });
    assert.equal(short.status, 422, JSON.stringify(short.body));
    assert.equal(short.body.error, "RFQ_QTY_MISMATCH");
    assert.match(short.body.message, /第 1 行/);
    assert.match(short.body.message, /申请数量 2/);
    // 被拒的比价不落库，单据还在比价
    assert.equal([...handle.store.quotes.values()].length, 0);
    assert.equal(handle.store.prs.get(pr.id)?.status, "sourcing");

    // 非选定家数量不一致可以登记，但结果里能看出差异
    const mixed = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 1, false, 7),
        quote("供应商乙", "1500.00", 2, true),
        quote("供应商丙", "1550.00", 2, false, 9),
      ],
      nonLowestReason: "供应商甲报价数量只有 1 件，不满足申请 2 件",
    });
    assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
    const saved = [...handle.store.quotes.values()][0];
    assert.equal(saved.quotes[0].lines[0].qty, 1);
    assert.equal(saved.quotes[1].amount, "3000.00");

    // 下推按选定报价金额与单价生成采购单
    const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery" });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.amount, "3000.00");
    assert.equal(po.body.lines[0].qty, 2);
    assert.equal(po.body.lines[0].estUnitPrice, "1500.00");
    assert.equal(po.body.lines[0].estAmount, "3000.00");
  } finally {
    await app.close();
  }
});

test("①-5 下推金额取选定报价，行数和数量校验都挡住异常输入", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 3);

    // 行数对不上
    const badLines = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        { vendorName: "甲", leadTimeDays: 3, selected: true, lines: [] },
        { vendorName: "乙", leadTimeDays: 4, selected: false, lines: [] },
        { vendorName: "丙", leadTimeDays: 5, selected: false, lines: [] },
      ],
    });
    assert.equal(badLines.status, 422);
    assert.equal(badLines.body.error, "RFQ_LINES");

    // 数量不是正整数
    const badQty = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("甲", "1400.00", 3, false),
        quote("乙", "1450.00", 3.5, true),
        quote("丙", "1500.00", 3, false),
      ],
    });
    assert.equal(badQty.status, 422);
    assert.equal(badQty.body.error, "RFQ_QTY");

    // 选定报价超过申请金额（3 × 1500 = 4500）
    const over = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("甲", "1400.00", 3, false),
        quote("乙", "1600.00", 3, true),
        quote("丙", "1500.00", 3, false),
      ],
    });
    assert.equal(over.status, 422);
    assert.equal(over.body.error, "RFQ_OVER_REQUEST");

    // 选定 4300（3 × 1433.33 ≈ 4299.99，用 1450 → 4350）
    const ok = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("甲", "1500.00", 3, false),
        quote("乙", "1450.00", 3, true),
        quote("丙", "1500.00", 3, false),
      ],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery" });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.amount, "4350.00");
    assert.equal(po.body.lines[0].estUnitPrice, "1450.00");
    // 预算硬占用跟着比价金额走
    const holds = [...handle.store.budgetHolds.values()].filter(
      (row) => row.sourceEntity === "PO" && row.kind === "hard" && row.status === "open",
    );
    assert.equal(holds.length, 1);
    assert.equal(holds[0].amount, "4350.00");
  } finally {
    await app.close();
  }
});

test("①-5 已登记的比价若数量被改成不符，下推时仍然拦住", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 2);
    const ok = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("甲", "1450.00", 2, false),
        quote("乙", "1500.00", 2, true),
        quote("丙", "1550.00", 2, false),
      ],
      nonLowestReason: "乙交期更短，售后在本地",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const saved = [...handle.store.quotes.values()][0];
    const picked = saved.quotes.find((row) => row.selected);
    assert.ok(picked);
    picked.lines[0].qty = 1;

    const blocked = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, {
      paymentTerms: "after_delivery",
    });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.error, "RFQ_QTY_MISMATCH");
    assert.match(blocked.body.message, /退回比价/);
    assert.equal(handle.store.pos.size, 0);
  } finally {
    await app.close();
  }
});

test("①-5 页面按行登记数量与单价，选定家数量与申请不符时前端先拦", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    assert.match(html, /rfq-qty-/);
    assert.match(html, /rfq-price-/);
    assert.match(html, /数量按申请数量/);
    assert.match(html, /供应商名称/);
    assert.match(html, /交期（天）/);
    assert.match(html, /选定供应商（只能选 1 家）/);
    assert.match(html, /品名 \/ 报价数量 \/ 单价 \/ 小计/);
    assert.match(html, /与申请数量/);
    assert.match(html, /rfq-pick/);
    assert.match(html, /合计/);
    // 选定控件在最后单独一块，不再混进表头
    assert.equal(html.includes("是否选定"), false);
    // 旧的自由填金额输入已移除
    assert.equal(html.includes('"rfq-amount-"'), false);
  } finally {
    await app.close();
  }
});
