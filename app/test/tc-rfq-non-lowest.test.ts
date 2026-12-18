import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, createSubmitted, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function toPrSourcing(app: FastifyInstance, people: People) {
  const pr = await createSubmitted(app, people.applicant, { qty: 2, estUnitPrice: "1500.00", purpose: "未选最低价比价" });
  const approved = await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "sourcing");
  assert.equal(approved.body.rfqRequired, true);
  return pr.id as string;
}

async function toPreRfqDone(app: FastifyInstance, people: People, amount: string) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "未选最低价事前比价",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "rfq_pending");
  return created.body.id as string;
}

const quotes = [
  { vendorName: "供应商甲", leadTimeDays: 7, selected: false, lines: [{ qty: 2, unitPrice: "1450.00" }] },
  { vendorName: "供应商乙", leadTimeDays: 5, selected: true, lines: [{ qty: 2, unitPrice: "1500.00" }] },
  { vendorName: "供应商丙", leadTimeDays: 9, selected: false, lines: [{ qty: 2, unitPrice: "1550.00" }] },
];

test("①-5 请购比价选定的不是最低价：不写原因拒绝，写了原因入档并写进审计", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const prId = await toPrSourcing(app, people);

    // 选定 3000（供应商乙），最低是供应商甲 2900 → 没写原因拒绝，且不落库、单据还在比价。
    const noReason = await call(app, people.admin, "POST", `/api/pr/${prId}/rfq`, { quotes });
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");
    assert.match(noReason.body.message, /不是最低价（最低 2900\.00）/);
    assert.equal(handle.store.quotes.size, 0);
    assert.equal(handle.store.prs.get(prId)?.status, "sourcing");

    // 只有空格也算没写。
    const blank = await call(app, people.admin, "POST", `/api/pr/${prId}/rfq`, { quotes, nonLowestReason: "   " });
    assert.equal(blank.status, 422);
    assert.equal(blank.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");

    // 超过 200 字拒绝。
    const tooLong = await call(app, people.admin, "POST", `/api/pr/${prId}/rfq`, {
      quotes,
      nonLowestReason: "因".repeat(201),
    });
    assert.equal(tooLong.status, 422);
    assert.equal(tooLong.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");
    assert.match(tooLong.body.message, /200 字/);

    // 写明原因 → 通过，原因随比价结果保存并写进审计。
    const ok = await call(app, people.admin, "POST", `/api/pr/${prId}/rfq`, {
      quotes,
      nonLowestReason: "供应商乙交期 5 天最短，含上门安装",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "ready_for_po");
    const saved = handle.store.quoteByPr(prId);
    assert.ok(saved);
    assert.equal(saved.nonLowestReason, "供应商乙交期 5 天最短，含上门安装");
    const audit = auditsOf(handle, "PR", prId).at(-1);
    assert.match(String(audit?.comment), /非最低价 2900\.00，原因：供应商乙交期 5 天最短/);
  } finally {
    await app.close();
  }
});

test("①-5 请购比价选的是最低价（含并列最低）：不用写原因，也不保留原因", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const firstId = await toPrSourcing(app, people);
    const lowestPicked = [
      { vendorName: "供应商甲", leadTimeDays: 7, selected: true, lines: [{ qty: 2, unitPrice: "1450.00" }] },
      { vendorName: "供应商乙", leadTimeDays: 5, selected: false, lines: [{ qty: 2, unitPrice: "1500.00" }] },
      { vendorName: "供应商丙", leadTimeDays: 9, selected: false, lines: [{ qty: 2, unitPrice: "1550.00" }] },
    ];
    const ok = await call(app, people.admin, "POST", `/api/pr/${firstId}/rfq`, {
      quotes: lowestPicked,
      nonLowestReason: "即使带了原因也不保留",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(handle.store.quoteByPr(firstId)?.nonLowestReason, null);

    // 并列最低也算最低价：两家都报 1450，选哪家都不用写原因。
    const secondId = await toPrSourcing(app, people);
    const tie = [
      { vendorName: "供应商甲", leadTimeDays: 7, selected: false, lines: [{ qty: 2, unitPrice: "1450.00" }] },
      { vendorName: "供应商乙", leadTimeDays: 5, selected: true, lines: [{ qty: 2, unitPrice: "1450.00" }] },
    ];
    const tieOk = await call(app, people.admin, "POST", `/api/pr/${secondId}/rfq`, {
      quotes: tie,
      shortQuoteReason: "只有这两家能开专票",
    });
    assert.equal(tieOk.status, 200, JSON.stringify(tieOk.body));
    assert.equal(handle.store.quoteByPr(secondId)?.nonLowestReason, null);
  } finally {
    await app.close();
  }
});

test("②-2a 申请人选定事前报价：非最低价必填原因，最低价不用填", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const quotesFor = [
      { vendorName: "供应商甲", amount: "4800.00" },
      { vendorName: "供应商乙", amount: "4900.00" },
      { vendorName: "供应商丙", amount: "5100.00" },
    ];

    // 选最低价：不写原因直接通过，rfqNonLowestReason 为 null。
    const lowId = await toPreRfqDone(app, people, "5200.00");
    const lowQuoted = await call(app, people.admin, "POST", `/api/pre/${lowId}/rfq`, { quotes: quotesFor });
    assert.equal(lowQuoted.status, 200, JSON.stringify(lowQuoted.body));
    const lowConfirmed = await call(app, people.applicant, "POST", `/api/pre/${lowId}/rfq-confirm`, {
      quoteId: lowQuoted.body.rfqQuotes[0].id,
    });
    assert.equal(lowConfirmed.status, 200, JSON.stringify(lowConfirmed.body));
    assert.equal(lowConfirmed.body.rfqSelectedQuoteId, lowQuoted.body.rfqQuotes[0].id);
    assert.equal(lowConfirmed.body.rfqNonLowestReason, null);

    // 选非最低价（供应商丙 5100 > 最低 4800）：不写原因拒绝、单据仍停在待选定。
    const highId = await toPreRfqDone(app, people, "5200.00");
    const highQuoted = await call(app, people.admin, "POST", `/api/pre/${highId}/rfq`, { quotes: quotesFor });
    assert.equal(highQuoted.status, 200, JSON.stringify(highQuoted.body));
    const noReason = await call(app, people.applicant, "POST", `/api/pre/${highId}/rfq-confirm`, {
      quoteId: highQuoted.body.rfqQuotes[2].id,
    });
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");
    assert.match(noReason.body.message, /不是最低价（最低 4800\.00）/);
    const still = await call(app, people.applicant, "GET", `/api/pre/${highId}`);
    assert.equal(still.body.status, "rfq_done");
    assert.equal(still.body.rfqSelectedQuoteId, null);
    assert.equal(still.body.rfqNonLowestReason, null);

    // 超过 200 字拒绝。
    const tooLong = await call(app, people.applicant, "POST", `/api/pre/${highId}/rfq-confirm`, {
      quoteId: highQuoted.body.rfqQuotes[2].id,
      nonLowestReason: "因".repeat(201),
    });
    assert.equal(tooLong.status, 422);
    assert.equal(tooLong.body.error, "RFQ_NON_LOWEST_REASON_REQUIRED");

    // 写明原因 → 通过，原因入档并写进审计。
    const ok = await call(app, people.applicant, "POST", `/api/pre/${highId}/rfq-confirm`, {
      quoteId: highQuoted.body.rfqQuotes[2].id,
      nonLowestReason: "供应商丙可开专票并送货上门",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "dept_approved");
    assert.equal(ok.body.rfqSelectedQuoteId, highQuoted.body.rfqQuotes[2].id);
    assert.equal(ok.body.rfqNonLowestReason, "供应商丙可开专票并送货上门");
    const audit = auditsOf(handle, "PRE", highId).at(-1);
    assert.match(String(audit?.comment), /选定 供应商丙 5100\.00/);
    assert.match(String(audit?.comment), /非最低价 4800\.00，原因：供应商丙可开专票并送货上门/);
  } finally {
    await app.close();
  }
});

test("未选最低价原因在页面上：比价表单与选定报价表单都有必填原因输入", async () => {
  const html = await readFile(new URL("../src/web/index.html", import.meta.url), "utf8");
  assert.match(html, /nonLowestReason: ""/);
  assert.match(html, /fieldInput\("rfq-non-lowest-reason", pr\.id/);
  assert.match(html, /function refreshNonLowest\(\)/);
  assert.match(html, /选定的不是最低价（最低 /);
  assert.match(html, /fieldInput\("pre-rfq-non-lowest-reason", pre\.id/);
  assert.match(html, /选定的供应商不是最低价，要填写未选最低价的原因/);
  assert.match(html, /选定的不是最低价，要填写未选最低价的原因/);
  assert.match(html, /未选最低价原因：/);
  assert.match(html, /body: JSON\.stringify\(\{ quotes, shortQuoteReason: shortReason, nonLowestReason \}\)/);
  assert.match(html, /body: JSON\.stringify\(\{ quoteId: picked\.value, nonLowestReason \}\)/);
});
