import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { boot, call, loginActors, type Session } from "./helpers.js";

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
    purpose: "垫付保险费",
    amount: "600.00",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body as { id: string };
}

async function draftExpense(app: FastifyInstance, people: Awaited<ReturnType<typeof loginActors>>, preId: string) {
  const created = await call(app, people.applicant, "POST", "/api/exp", {
    preApprovalId: preId,
    purpose: "垫付保险费",
    amount: "600.00",
    invoiceNos: ["EXP-INS-1"],
    employeeAccount: "62220001",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body as { id: string };
}

function expenseOf(app: FastifyInstance, session: Session, id: string) {
  return call(app, session, "GET", "/api/workspace").then((body) => {
    const rows = body.body.expenses as Array<{ id: string; proofFiles: unknown[]; lines: Array<{ images: unknown[] }> }>;
    return rows.find((row) => row.id === id);
  });
}

test("报销发票只能由申请人上传：财务、行政、出纳都不能代建或代改", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);

    // 别人连报销单都建不了
    for (const [name, session] of [
      ["财务", people.finance],
      ["行政", people.admin],
      ["出纳", people.cashier],
    ] as const) {
      const created = await call(app, session, "POST", "/api/exp", {
        preApprovalId: pre.id,
        purpose: "垫付保险费",
        amount: "600.00",
        invoiceNos: [`EXP-INS-${name}`],
        employeeAccount: "62220001",
      });
      assert.equal(created.status, 403, `${name}不该能建报销：${JSON.stringify(created.body)}`);
      assert.equal(created.body.error, "FORBIDDEN_ROLE");
    }

    const expense = await draftExpense(app, people, pre.id);
    // 别人也改不了这张报销，发票附件自然传不进来
    for (const [name, session] of [
      ["财务", people.finance],
      ["行政", people.admin],
      ["出纳", people.cashier],
    ] as const) {
      const updated = await call(app, session, "POST", `/api/exp/${expense.id}/update`, {
        purpose: "垫付保险费",
        amount: "600.00",
        invoiceNos: ["EXP-INS-1"],
        employeeAccount: "62220001",
        proofFiles: [{ name: `${name}.png`, dataUrl: pngDataUrl() }],
      });
      assert.equal(updated.status, 403, `${name}不该能改报销：${JSON.stringify(updated.body)}`);
      assert.equal(updated.body.error, "FORBIDDEN_ROLE");
    }
    const untouched = await expenseOf(app, people.applicant, expense.id);
    assert.equal(untouched?.proofFiles.length, 0, "别人代传的附件不能留在报销单上");

    // 申请人自己上传才行
    const mine = await call(app, people.applicant, "POST", `/api/exp/${expense.id}/update`, {
      purpose: "垫付保险费",
      amount: "600.00",
      invoiceNos: ["EXP-INS-1"],
      employeeAccount: "62220001",
      proofFiles: [{ name: "保险发票.png", dataUrl: pngDataUrl() }],
    });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.equal(mine.body.proofFiles.length, 1);
  } finally {
    await app.close();
  }
});

test("财务审票不会代传发票：接口不收文件，报销单上的附件保持申请人上传的那份", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people);
    const expense = await draftExpense(app, people, pre.id);
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expense.id}/dept-approve`)).status, 200);

    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.id}/ticket-check`, {
      proofFiles: [{ name: "财务代传.png", dataUrl: pngDataUrl() }],
    });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.ok(["ticket_checked", "payment_approved"].includes(checked.body.status), checked.body.status);

    const after = await expenseOf(app, people.applicant, expense.id);
    assert.equal(after?.proofFiles.length, 0, "审票接口不接收发票附件");
  } finally {
    await app.close();
  }
});

test("页面写明发票由申请人上传，财务只审票", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = page.body;
    assert.match(html, /仅申请人上传，财务不代传/);
    assert.match(html, /每一栏的发票号与发票附件都由申请人本人填好上传，财务只审票，不代传/);
    assert.match(html, /审票只核对申请人上传的发票与证明材料/);
    assert.match(html, /发票附件 \" \+ invoiceAttachCount \+ \" 个（申请人上传）/);
  } finally {
    await app.close();
  }
});
