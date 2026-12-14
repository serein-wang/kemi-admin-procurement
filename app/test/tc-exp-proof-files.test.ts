import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { auditsOf, boot, call, loginActors, type Session } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function pngDataUrl(): string {
  return `data:image/png;base64,${PNG_1X1.toString("base64")}`;
}

async function approvedPre(app: FastifyInstance, people: Awaited<ReturnType<typeof loginActors>>) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "垫付办公耗材",
    amount: "80.00",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body as { id: string };
}

function attachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: session.cookie } });
}

test("提报销能带证明材料：落地成 ATT、能在详情里打开", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-PROOF-1"],
      employeeAccount: "62220001",
      proofFiles: [{ name: "付款记录.png", dataUrl: pngDataUrl() }],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.proofFiles.length, 1);
    assert.equal(created.body.proofFiles[0].kind, "proof");
    assert.equal(created.body.proofFiles[0].name, "付款记录.png");

    const file = created.body.proofFiles[0];
    const got = await attachment(app, people.applicant, file.id);
    assert.equal(got.statusCode, 200);
    assert.equal(got.headers["content-type"], "image/png");

    const audit = auditsOf(handle, "EXP", created.body.id);
    assert.ok(audit.some((row) => row.comment.includes("证明材料 1 个")), JSON.stringify(audit.map((r) => r.comment)));
  } finally {
    await app.close();
  }
});

test("证明材料能保留、追加、移除；移除后字节也清掉", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-PROOF-2"],
      employeeAccount: "62220001",
      proofFiles: [{ name: "订单截图.png", dataUrl: pngDataUrl() }],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const first = created.body.proofFiles[0];

    // 保留旧的，再补一张
    const updated = await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/update`, {
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-PROOF-2"],
      employeeAccount: "62220001",
      proofFiles: [{ id: first.id }, { name: "聊天记录.png", dataUrl: pngDataUrl() }],
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.proofFiles.length, 2);
    assert.equal(updated.body.proofFiles[0].id, first.id);
    assert.equal((await attachment(app, people.applicant, first.id)).statusCode, 200);

    // 全部移除：附件字节一起清掉
    const cleared = await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/update`, {
      purpose: "打印纸",
      amount: "80.00",
      invoiceNos: ["EXP-PROOF-2"],
      employeeAccount: "62220001",
      proofFiles: [],
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.proofFiles.length, 0);
    assert.equal((await attachment(app, people.applicant, first.id)).statusCode, 404);
  } finally {
    await app.close();
  }
});

test("证明材料只收 PDF / PNG / JPEG，最多 3 个", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const base = {
      preApprovalId: pre.id,
      purpose: "打印纸",
      amount: "80.00",
      employeeAccount: "62220001",
    };
    const svg = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      invoiceNos: ["EXP-PROOF-3"],
      proofFiles: [{ name: "说明.svg", dataUrl: "data:image/svg+xml;base64,PHN2Zy8+" }],
    });
    assert.equal(svg.status, 422, JSON.stringify(svg.body));
    assert.equal(svg.body.error, "INVALID_ATTACHMENT");

    const tooMany = await call(app, people.applicant, "POST", "/api/exp", {
      ...base,
      invoiceNos: ["EXP-PROOF-4"],
      proofFiles: Array.from({ length: 4 }, (_, index) => ({ name: `凭证${index}.png`, dataUrl: pngDataUrl() })),
    });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.equal(tooMany.body.error, "INVALID_ATTACHMENT");
  } finally {
    await app.close();
  }
});

test("报销页面能上传证明材料，详情里能看到", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;
    assert.match(html, /renderAttach\(\s*"exp-proof:" \+ pre\.id,\s*proof,\s*"其它凭据与证明材料"/);
    assert.match(html, /renderAttach\(\s*"exp-proof:" \+ doc\.id,\s*proofAttach,\s*"证明材料"/);
    assert.match(html, /renderAttach\(\s*"exp-proof:" \+ pre\.id/);
    assert.match(html, /renderAttach\(\s*"exp-proof:" \+ doc\.id/);
    assert.match(html, /proofFiles: attachPayload\("exp-proof:" \+ id\)/);
    assert.match(html, /appendDocFiles\(box, doc && doc\.proofFiles, "证明材料", "exp-proof-files"\)/);
    assert.match(html, /证明材料 " \+ expense\.proofFiles\.length \+ " 个"/);
    assert.match(html, /proof: "证明材料"/);
  } finally {
    await app.close();
  }
});
