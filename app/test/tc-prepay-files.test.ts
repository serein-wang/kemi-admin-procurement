import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { boot, call, issueTermsPo, loginActors, type Session } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function readAttachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: session.cookie } });
}

test("提预付可以只上传合同附件：PDF 落库、能下载、能提交", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });
    assert.equal(po.status, "awaiting_prepay");

    const created = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      files: [{ name: "采购合同.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) }],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.files.length, 1);
    assert.equal(created.body.files[0].name, "采购合同.pdf");
    assert.equal(created.body.files[0].mime, "application/pdf");
    assert.equal(created.body.contractNo, null);

    const download = await readAttachment(app, people.admin, created.body.files[0].id);
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers["content-type"]), /application\/pdf/);
    assert.equal(download.rawPayload.equals(PDF_BYTES), true);

    const submitted = await call(app, people.admin, "POST", `/api/prepay/${created.body.id}/submit`);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(submitted.body.status, "submitted");
  } finally {
    await app.close();
  }
});

test("合同附件可以是扫描图片；类型不符或超量被拒", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });

    const badType = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      files: [{ name: "说明.txt", dataUrl: dataUrl("text/plain", Buffer.from("hello world")) }],
    });
    assert.equal(badType.status, 422, JSON.stringify(badType.body));
    assert.equal(badType.body.error, "INVALID_ATTACHMENT");

    const tooMany = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      files: [1, 2, 3, 4].map((i) => ({
        name: `合同${i}.pdf`,
        dataUrl: dataUrl("application/pdf", PDF_BYTES),
      })),
    });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.equal(tooMany.body.error, "INVALID_ATTACHMENT");

    const withScan = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      contractNo: "HT-2026-0011",
      files: [{ name: "扫描件.png", dataUrl: dataUrl("image/png", PNG_1X1) }],
    });
    assert.equal(withScan.status, 200, JSON.stringify(withScan.body));
    assert.equal(withScan.body.files[0].mime, "image/png");
    const download = await readAttachment(app, people.admin, withScan.body.files[0].id);
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers["content-type"]), /image\/png/);
  } finally {
    await app.close();
  }
});

test("编辑预付可以保留、追加、移除合同附件，字节随移除清掉", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });

    const created = await call(app, people.admin, "POST", "/api/prepay", {
      poId: po.id,
      amount: "400.00",
      files: [
        { name: "合同.pdf", dataUrl: dataUrl("application/pdf", PDF_BYTES) },
        { name: "扫描件.png", dataUrl: dataUrl("image/png", PNG_1X1) },
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const [first, second] = created.body.files;

    const updated = await call(app, people.admin, "POST", `/api/prepay/${created.body.id}/update`, {
      amount: "400.00",
      contractNo: "HT-2026-0012",
      files: [{ id: first.id }],
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.files.length, 1);
    assert.equal(updated.body.files[0].id, first.id);
    assert.equal((await readAttachment(app, people.admin, second.id)).statusCode, 404);
    assert.equal((await readAttachment(app, people.admin, first.id)).statusCode, 200);
  } finally {
    await app.close();
  }
});

test("预付页有合同附件上传入口，附件在单据里可点开", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    assert.match(html, /renderPrepayAttach\(po\.id, attach, "合同附件（可选）"\)/);
    assert.match(html, /＋ 上传合同附件/);
    assert.match(html, /accept = "\.pdf,\.png,\.jpg,\.jpeg"/);
    assert.match(html, /PDF \/ PNG \/ JPEG，单个 5MB，最多 3 个/);
    assert.match(html, /const files = prepayFilesPayload\(id\);/);
    assert.match(html, /files: prepayFilesPayload\(prepayPoId\)/);
    assert.match(html, /appendPrepayFiles\(parent, doc, false, null\)/);
  } finally {
    await app.close();
  }
});

test("只有附件也算合同证据，什么都不给仍然 422", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "900.00", paymentTerms: "prepay" });
    const empty = await call(app, people.admin, "POST", "/api/prepay", { poId: po.id, amount: "400.00" });
    assert.equal(empty.status, 422, JSON.stringify(empty.body));
    assert.equal(empty.body.error, "ATTACHMENT_REQUIRED");
    assert.match(empty.body.message, /上传合同附件也算/);
  } finally {
    await app.close();
  }
});
