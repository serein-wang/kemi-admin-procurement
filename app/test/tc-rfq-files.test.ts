import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, createSubmitted, loginActors, type Session } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function pngDataUrl(): string {
  return `data:image/png;base64,${PNG_1X1.toString("base64")}`;
}

type People = Awaited<ReturnType<typeof loginActors>>;

async function toSourcing(app: FastifyInstance, people: People, qty = 2) {
  const pr = await createSubmitted(app, people.applicant, { qty, estUnitPrice: "1500.00", purpose: "比价附件夹具" });
  assert.equal((await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`)).status, 200);
  const doc = await call(app, people.admin, "GET", "/api/workspace");
  const current = doc.body.prs.find((row: { id: string }) => row.id === pr.id);
  assert.equal(current.status, "sourcing");
  assert.equal(current.rfqRequired, true);
  return { id: pr.id as string, amount: pr.amount as string, qty };
}

function quote(
  vendorName: string,
  unitPrice: string,
  qty: number,
  selected: boolean,
  files?: unknown[],
  leadTimeDays = 5,
) {
  return { vendorName, leadTimeDays, selected, lines: [{ qty, unitPrice }], files };
}

function attachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: session.cookie } });
}

test("①-5 每家的报价单附件都会落成 ATT，选定的那家也能打开", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 2);

    const ok = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, false, [
          { name: "甲-报价单.png", dataUrl: pngDataUrl() },
          { name: "甲-邮件截图.png", dataUrl: pngDataUrl() },
        ]),
        quote("供应商乙", "1400.00", 2, true, [{ name: "乙-报价单.png", dataUrl: pngDataUrl() }]),
      ],
      shortQuoteReason: "该型号只有这两家代理",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, "ready_for_po");

    const saved = [...handle.store.quotes.values()][0];
    assert.equal(saved.quotes.length, 2);
    const [first, second] = saved.quotes;
    assert.equal(first.files.length, 2);
    assert.equal(first.files[0].name, "甲-报价单.png");
    assert.equal(second.files.length, 1);
    assert.equal(second.files[0].kind, "quote");
    assert.equal(second.files[0].name, "乙-报价单.png");

    const got = await attachment(app, people.admin, second.files[0].id);
    assert.equal(got.statusCode, 200);
    assert.equal(got.headers["content-type"], "image/png");

    // 报价附件进审计，采购单照旧按选定这家的单价生成
    const audit = auditsOf(handle, "PR", pr.id).at(-1);
    assert.match(audit?.comment ?? "", /报价单附件 3 个/);
    const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery" });
    assert.equal(po.status, 200, JSON.stringify(po.body));
    assert.equal(po.body.amount, "2800.00");
  } finally {
    await app.close();
  }
});

test("报价单附件最多 3 个、只收 PDF / PNG / JPEG，不合规整单不落库", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pr = await toSourcing(app, people, 2);

    const tooMany = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, true, [
          { name: "1.png", dataUrl: pngDataUrl() },
          { name: "2.png", dataUrl: pngDataUrl() },
          { name: "3.png", dataUrl: pngDataUrl() },
          { name: "4.png", dataUrl: pngDataUrl() },
        ]),
        quote("供应商乙", "1500.00", 2, false),
      ],
      shortQuoteReason: "只有这两家",
    });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.equal(tooMany.body.error, "INVALID_ATTACHMENT");
    assert.match(tooMany.body.message, /最多 3 个/);
    assert.equal(handle.store.quotes.size, 0);
    assert.equal(handle.store.prs.get(pr.id)?.status, "sourcing");

    const wrongType = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, true, [
          { name: "报价.xlsx", dataUrl: "data:application/vnd.ms-excel;base64,AAAA" },
        ]),
        quote("供应商乙", "1500.00", 2, false),
      ],
      shortQuoteReason: "只有这两家",
    });
    assert.equal(wrongType.status, 422, JSON.stringify(wrongType.body));
    assert.equal(wrongType.body.error, "INVALID_ATTACHMENT");
    assert.match(wrongType.body.message, /PDF、PNG、JPEG/);
    assert.equal(handle.store.quotes.size, 0);
    assert.equal(handle.store.prs.get(pr.id)?.status, "sourcing");

    // 只传名称不带文件本身也拒绝
    const noData = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [
        quote("供应商甲", "1450.00", 2, true, [{ name: "报价单.png" }]),
        quote("供应商乙", "1500.00", 2, false),
      ],
      shortQuoteReason: "只有这两家",
    });
    assert.equal(noData.status, 422, JSON.stringify(noData.body));
    assert.equal(noData.body.error, "INVALID_ATTACHMENT");
  } finally {
    await app.close();
  }
});

test("比价页面每家下面都有报价单附件入口，结果里能看到附件", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 矩阵里有「报价单附件」行，每家一格，紧凑上传区
    assert.match(html, /fileLabel\.textContent = "报价单附件";/);
    assert.match(html, /rfqFileKey\(pr\.id, vendor\.uid\)/);
    assert.match(html, /rfqFileKey\(\s*pr\.id,\s*vendor\.uid\s*\)[\s\S]{0,200}\{ compact: true \}/);
    // 紧凑模式下不显示大标题和大段说明，只在矩阵格子里放文件名和上传按钮
    assert.match(html, /const compact = Boolean\(options\.compact\);/);
    // 移除某一家时连没提交的附件一起清掉
    assert.match(html, /attachDrafts\.delete\(rfqFileKey\(pr\.id, vendor\.uid\)\);/);
    // 提交时按草稿取每家的附件
    assert.match(html, /attachPayload\(rfqFileKey\(id, vendorDraft\.uid\)\)/);
    assert.match(html, /quotes\.push\(\{ vendorName, leadTimeDays, selected, lines, files \}\);/);
    // 比价结果里列出报价单附件
    assert.match(html, /quote: "报价单附件"/);
    assert.match(html, /row\.dataset\.role = "rfq-files";/);
    // 矩阵说明写明可以挂报价单
    assert.match(html, /报价单 \/ 邮件截图可挂在每家下面/);
  } finally {
    await app.close();
  }
});
