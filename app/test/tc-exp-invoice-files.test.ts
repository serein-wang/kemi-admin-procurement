import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { MAX_IMAGE_BYTES, MAX_LINE_IMAGES } from "../src/domain/images.js";
import { boot, call, loginActors, type Session } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

const pngUrl = dataUrl("image/png", PNG_1X1);

async function approvedPre(
  app: FastifyInstance,
  people: Awaited<ReturnType<typeof loginActors>>,
  amount = "80.00",
) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "垫付办公耗材",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body as { id: string };
}

async function readAttachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({
    method: "GET",
    url: `/api/attachments/${id}`,
    headers: { cookie: session.cookie },
  });
}

test("新建和编辑报销的加一栏都能贴发票附件", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;
    assert.match(html, /textContent = "加一栏"/);
    assert.match(html, /addExpCreateLine\(pre\.id\)/);
    assert.match(html, /发票附件/);
    assert.match(html, /function takeInvoiceFiles/);
    assert.match(html, /function bindInvoiceDrop/);
    assert.match(html, /addEventListener\("drop"/);
    assert.match(html, /addEventListener\("paste", onPaste\)/);
    assert.match(html, /lines: state\.lines\.map/);
    assert.match(html, /lines: expLines\.map/);
    assert.match(html, /appendExpenseDetail\(compact, expense\)/);
    assert.match(html, /appendExpenseDetail\(block, expense,/);
    assert.match(html, /appendThumbGroup\(box, "发票附件", line && line\.images\)/);
    assert.equal(/innerHTML[^;\n]*attachments/.test(html), false);
    assert.equal(/innerHTML[^;\n]*dataUrl/.test(html), false);
    assert.equal((html.match(/currency:\s*"CNY"/g) ?? []).length, 2);
  } finally {
    await app.close();
  }
});

test("只传发票号码时仍建栏且不带附件，票号查重不变", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "只有票号",
      amount: "80.00",
      invoiceNos: ["INV-PLAIN"],
      employeeAccount: "62220001",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual(created.body.invoiceNos, ["INV-PLAIN"]);
    assert.equal(created.body.lines.length, 1);
    assert.equal(created.body.lines[0].invoiceNo, "INV-PLAIN");
    assert.deepEqual(created.body.lines[0].images, []);

    const otherPre = await approvedPre(app, people, "40.00");
    const dup = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: otherPre.id,
      purpose: "重复票号",
      amount: "40.00",
      lines: [{ invoiceNo: "INV-PLAIN" }],
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, "DUPLICATE_INVOICE");
  } finally {
    await app.close();
  }
});

test("编辑草稿或已驳回报销时加一栏可以附发票，保存后能取回", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "90.00");
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "草稿报销",
      amount: "90.00",
      employeeAccount: "62220001",
      lines: [{
        invoiceNo: "INV-KEEP",
        images: [{ name: "<script>alert(1)</script>.png", dataUrl: pngUrl }],
      }],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id as string;
    const kept = created.body.lines[0].images[0];
    assert.equal(kept.mime, "image/png");
    assert.equal(kept.byteLength, PNG_1X1.length);
    assert.match(kept.id, /^IMG-\d+$/);
    assert.equal(kept.name.includes("<"), false);
    assert.equal(kept.name.includes(">"), false);
    assert.equal(JSON.stringify(created.body).includes("data:image"), false);
    assert.deepEqual(created.body.invoiceNos, ["INV-KEEP"]);

    const added = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "草稿报销",
      amount: "90.00",
      employeeAccount: "62220001",
      invoiceNos: ["STALE-NUMBER"],
      lines: [
        { invoiceNo: "INV-KEEP", images: [{ id: kept.id, name: kept.name }] },
        { invoiceNo: "INV-NEW", images: [{ name: "新票.png", dataUrl: pngUrl }] },
      ],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.status, "draft");
    assert.deepEqual(added.body.invoiceNos, ["INV-KEEP", "INV-NEW"]);
    assert.equal(added.body.lines[0].images[0].id, kept.id);
    const fresh = added.body.lines[1].images[0];
    assert.match(fresh.id, /^IMG-\d+$/);
    assert.notEqual(fresh.id, kept.id);
    assert.equal(handle.store.images.get(kept.id)?.bytes.equals(PNG_1X1), true);
    assert.equal(handle.store.images.get(fresh.id)?.bytes.equals(PNG_1X1), true);

    const bytes = await readAttachment(app, people.applicant, fresh.id);
    assert.equal(bytes.statusCode, 200);
    assert.equal(String(bytes.headers["content-type"]).startsWith("image/png"), true);
    assert.equal(bytes.headers["x-content-type-options"], "nosniff");
    assert.equal(bytes.rawPayload.equals(PNG_1X1), true);

    const anon = await app.inject({ method: "GET", url: `/api/attachments/${fresh.id}` });
    assert.equal(anon.statusCode, 401);

    const workspace = await call(app, people.applicant, "GET", "/api/workspace");
    const listed = workspace.body.expenses.find((row: { id: string }) => row.id === id);
    assert.equal(listed.lines[1].images[0].id, fresh.id);
    assert.equal(JSON.stringify(listed).includes("base64"), false);

    const sameNumber = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "草稿报销",
      amount: "90.00",
      employeeAccount: "62220001",
      invoiceNos: ["INV-KEEP", "INV-NEW"],
    });
    assert.equal(sameNumber.status, 200, JSON.stringify(sameNumber.body));
    assert.equal(sameNumber.body.lines[0].images[0].id, kept.id);
    assert.equal(sameNumber.body.lines[1].images[0].id, fresh.id);

    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${id}/submit`)).status, 200);
    const rejected = await call(app, people.dept, "POST", `/api/exp/${id}/dept-reject`, { reason: "补一张票" });
    assert.equal(rejected.body.rejectReason, "补一张票");
    const revised = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "驳回后加一栏",
      amount: "90.00",
      employeeAccount: "62220001",
      lines: [
        { invoiceNo: "INV-KEEP", images: [{ id: kept.id }] },
        { invoiceNo: "INV-NEW", images: [{ id: fresh.id }] },
        { invoiceNo: "INV-EXTRA", images: [{ name: "补票.png", dataUrl: pngUrl }] },
      ],
    });
    assert.equal(revised.status, 200, JSON.stringify(revised.body));
    assert.equal(revised.body.status, "rejected");
    assert.equal(revised.body.rejectReason, "补一张票");
    assert.equal(revised.body.purpose, "驳回后加一栏");
    const extra = revised.body.lines[2].images[0];
    assert.equal(revised.body.lines.length, 3);
    const extraBytes = await readAttachment(app, people.applicant, extra.id);
    assert.equal(extraBytes.statusCode, 200);
    assert.equal(extraBytes.rawPayload.equals(PNG_1X1), true);

    const again = await call(app, people.applicant, "POST", `/api/exp/${id}/submit`);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, "submitted");
    assert.equal(again.body.rejectReason, null);
    assert.equal(again.body.lines[2].images[0].id, extra.id);
    const after = await call(app, people.applicant, "GET", `/api/exp/${id}`);
    assert.equal(after.body.lines[2].images[0].id, extra.id);
    assert.equal((await readAttachment(app, people.dept, extra.id)).statusCode, 200);

    const dropped = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "不能改已提交",
      amount: "90.00",
      employeeAccount: "62220001",
      lines: [{ invoiceNo: "INV-KEEP", images: [] }],
    });
    assert.equal(dropped.status, 409);
    assert.equal(handle.store.images.has(extra.id), true);
  } finally {
    await app.close();
  }
});

test("报销发票附件拒绝非图片、类型不符、超张数、超大小和别人的附件", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const line = { invoiceNo: "INV-BAD" };
    const base = {
      preApprovalId: pre.id,
      purpose: "坏附件",
      amount: "80.00",
      employeeAccount: "62220001",
    };

    const svg = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{ ...line, images: [{ dataUrl: "data:image/svg+xml;base64,PHN2Zy8+" }] }],
    });
    assert.equal(svg.status, 400);
    assert.equal(svg.body.error, "INVALID_INPUT");

    const html = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{
        ...line,
        images: [{ dataUrl: "data:image/png;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==" }],
      }],
    });
    assert.equal(html.status, 400);
    assert.equal(html.body.error, "INVALID_INPUT");

    const mismatch = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{
        ...line,
        images: [{ dataUrl: dataUrl("image/png", Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22, 0x33, 0x44])) }],
      }],
    });
    assert.equal(mismatch.status, 400);
    assert.match(mismatch.body.message, /类型不符/);

    const tooMany = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{
        ...line,
        images: Array.from({ length: MAX_LINE_IMAGES + 1 }, () => ({ dataUrl: pngUrl })),
      }],
    });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.message, /4 张/);

    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    PNG_1X1.copy(big);
    const tooBig = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{ ...line, images: [{ dataUrl: dataUrl("image/png", big) }] }],
    });
    assert.equal(tooBig.status, 400);
    assert.match(tooBig.body.message, /5MB/);
    assert.equal(handle.store.images.size, 0);

    const four = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      lines: [{
        invoiceNo: "INV-FOUR",
        images: Array.from({ length: MAX_LINE_IMAGES }, () => ({ dataUrl: pngUrl })),
      }],
    });
    assert.equal(four.status, 200, JSON.stringify(four.body));
    assert.equal(four.body.lines[0].images.length, MAX_LINE_IMAGES);

    const owned = four.body.lines[0].images[0].id as string;
    const otherPre = await approvedPre(app, people, "30.00");
    const stolen = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: otherPre.id,
      purpose: "偷附件",
      amount: "30.00",
      employeeAccount: "62220001",
      lines: [{ invoiceNo: "INV-STOLEN", images: [{ id: owned }] }],
    });
    assert.equal(stolen.status, 400);
    assert.match(stolen.body.message, /不属于本报销/);
    assert.equal([...handle.store.expenses.values()].length, 1);

    const id = four.body.id as string;
    const replaced = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "换掉附件",
      amount: "80.00",
      employeeAccount: "62220001",
      lines: [{ invoiceNo: "INV-FOUR", images: [{ name: "only.png", dataUrl: pngUrl }] }],
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.lines[0].images.length, 1);
    assert.notEqual(replaced.body.lines[0].images[0].id, owned);
    assert.equal(handle.store.images.has(owned), false);
    assert.equal(handle.store.images.has(replaced.body.lines[0].images[0].id), true);

    const dupLine = await call(app, people.applicant, "POST", `/api/exp/${id}/update`, {
      purpose: "栏内票号重复",
      amount: "80.00",
      employeeAccount: "62220001",
      lines: [
        { invoiceNo: "INV-SAME", images: [] },
        { invoiceNo: "INV-SAME", images: [] },
      ],
    });
    assert.equal(dupLine.status, 409);
    assert.equal(dupLine.body.error, "DUPLICATE_INVOICE");
    assert.deepEqual(handle.store.expenses.get(id)?.invoiceNos, ["INV-FOUR"]);
  } finally {
    await app.close();
  }
});
