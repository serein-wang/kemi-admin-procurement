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

function line(partial: Record<string, unknown>) {
  return {
    itemName: "办公耗材",
    spec: "A4 打印纸",
    purchaseUrl: "https://example.com/paper",
    qty: 1,
    estUnitPrice: "80.00",
    category: "consumable",
    ...partial,
  };
}

async function readAttachment(app: FastifyInstance, session: Session, id: string) {
  return app.inject({
    method: "GET",
    url: `/api/attachments/${id}`,
    headers: { cookie: session.cookie },
  });
}

test("事前申请和报销创建页都有请购同款项次，报销仍保留发票栏", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;
    assert.match(html, /id="pre-lines"/);
    assert.match(html, /id="pre-add"/);
    assert.match(html, /function renderPreLines/);
    assert.match(html, /function appendPurchaseFields/);
    assert.match(html, /金额按各栏数量 × 预估单价合计/);
    assert.match(html, /appendPurchaseDetail\(compact, pre\)/);
    assert.match(html, /appendPurchaseDetail\(block, pre,/);
    assert.match(html, /appendExpenseDetail\(compact, expense\)/);
    assert.match(html, /appendExpenseDetail\(block, expense,/);
    assert.match(html, /appendThumbGroup\(box, "贴图", line && line\.images\)/);
    assert.match(html, /appendItemImages\(parent, \[line\]\)/);
    assert.match(html, /itemImages: invoicePayload\(line\.itemImages\)/);
    assert.match(html, /addExpCreateLine\(pre\.id\)/);
    assert.match(html, /textContent = "加一栏"/);
    assert.match(html, /function takeInvoiceFiles/);
    assert.match(html, /发票附件/);
    assert.equal((html.match(/currency:\s*"CNY"/g) ?? []).length, 2);
    assert.equal(/innerHTML[^;\n]*attachments/.test(html), false);
    assert.equal(/innerHTML[^;\n]*dataUrl/.test(html), false);
    const forms = html.match(/<form id="(?:pr|pre)-form">[\s\S]*?<\/form>/g) ?? [];
    assert.equal(forms.length, 2);
    const preForm = forms.find((form) => form.includes('id="pre-form"')) ?? "";
    assert.match(preForm, /币种固定为 CNY/);
    assert.equal(preForm.includes("公司"), false);
    assert.equal(preForm.includes('name="amount"'), false);
  } finally {
    await app.close();
  }
});

test("创建和修改事前申请可以加栏、贴图，金额按数量乘单价", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "垫付办公耗材",
      lines: [
        line({
          itemName: "打印纸",
          qty: 2,
          estUnitPrice: "15.50",
          images: [{ name: "<script>alert(1)</script>.png", dataUrl: pngUrl }],
        }),
        line({
          itemName: "签字笔",
          spec: "0.5mm 黑",
          purchaseUrl: "https://example.com/pen",
          qty: 3,
          estUnitPrice: "4.00",
          category: "low_value",
        }),
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.currency, "CNY");
    assert.equal(created.body.companyCode, "SZ");
    assert.equal(created.body.amount, "43.00");
    assert.equal(created.body.lines.length, 2);
    assert.equal(created.body.lines[0].itemName, "打印纸");
    assert.equal(created.body.lines[0].spec, "A4 打印纸");
    assert.equal(created.body.lines[0].purchaseUrl, "https://example.com/paper");
    assert.equal(created.body.lines[0].qty, 2);
    assert.equal(created.body.lines[0].estUnitPrice, "15.50");
    assert.equal(created.body.lines[0].estAmount, "31.00");
    assert.equal(created.body.lines[0].category, "consumable");
    assert.equal(created.body.lines[1].itemName, "签字笔");
    assert.equal(created.body.lines[1].estAmount, "12.00");
    assert.equal(created.body.lines[1].category, "low_value");
    const image = created.body.lines[0].images[0];
    assert.equal(image.mime, "image/png");
    assert.equal(image.byteLength, PNG_1X1.length);
    assert.match(image.id, /^IMG-\d+$/);
    assert.equal(image.name.includes("<"), false);
    assert.equal(JSON.stringify(created.body).includes("data:image"), false);

    const bytes = await readAttachment(app, people.applicant, image.id);
    assert.equal(bytes.statusCode, 200);
    assert.equal(bytes.headers["content-type"], "image/png");
    assert.equal(bytes.rawPayload.length, PNG_1X1.length);

    const workspace = await call(app, people.applicant, "GET", "/api/workspace");
    const listed = workspace.body.pres.find((row: { id: string }) => row.id === created.body.id);
    assert.equal(listed.lines[0].images[0].id, image.id);
    assert.equal(JSON.stringify(listed).includes("base64"), false);

    const added = await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/update`, {
      deptId: "D-ADMIN",
      purpose: "垫付办公耗材",
      lines: [
        line({
          itemName: "打印纸",
          qty: 2,
          estUnitPrice: "15.50",
          images: [{ id: image.id, name: image.name }],
        }),
        line({ itemName: "签字笔", qty: 3, estUnitPrice: "4.00", category: "low_value", purchaseUrl: "https://example.com/pen", spec: "0.5mm 黑" }),
        line({ itemName: "文件夹", spec: "A4 牛皮", purchaseUrl: "", qty: 1, estUnitPrice: "6.00", images: [{ name: "folder.png", dataUrl: pngUrl }] }),
      ],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.amount, "49.00");
    assert.equal(added.body.lines.length, 3);
    assert.equal(added.body.lines[0].images[0].id, image.id);
    assert.notEqual(added.body.lines[2].images[0].id, image.id);
    const folder = await readAttachment(app, people.applicant, added.body.lines[2].images[0].id);
    assert.equal(folder.statusCode, 200);

    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
    const rejected = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-reject`, { reason: "规格不清" });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.rejectReason, "规格不清");
    const revised = await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/update`, {
      deptId: "D-FIN",
      purpose: "改后备注",
      lines: [
        line({
          itemName: "打印纸",
          spec: "A4 70g",
          qty: 1,
          estUnitPrice: "20.00",
          images: [{ id: image.id, name: image.name }],
        }),
      ],
    });
    assert.equal(revised.status, 200, JSON.stringify(revised.body));
    assert.equal(revised.body.status, "rejected");
    assert.equal(revised.body.rejectReason, "规格不清");
    assert.equal(revised.body.amount, "20.00");
    assert.equal(revised.body.deptId, "D-FIN");
    assert.equal(revised.body.lines[0].spec, "A4 70g");
    assert.equal(revised.body.lines[0].images[0].id, image.id);
    assert.equal(handle.store.images.has(added.body.lines[2].images[0].id), false);

    const hk = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "HKD",
      deptId: "D-HK",
      purpose: "港币垫付",
      lines: [line({ estUnitPrice: "10.00" })],
    });
    assert.equal(hk.status, 200, JSON.stringify(hk.body));
    assert.equal(hk.body.currency, "HKD");
    assert.equal(hk.body.companyCode, "HK");
    assert.equal(hk.body.amount, "10.00");
  } finally {
    await app.close();
  }
});

test("只传金额的事前申请仍然可以建草稿", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pre", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "旧抬头",
      amount: "80.00",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.amount, "80.00");
    assert.deepEqual(created.body.lines, []);
    const edited = await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/update`, {
      deptId: "D-ADMIN",
      purpose: "旧抬头",
      amount: "90.00",
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.amount, "90.00");
    assert.deepEqual(edited.body.lines, []);
  } finally {
    await app.close();
  }
});

test("事前贴图不能引用别的单据，坏图和超额也会拒绝", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const first = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "第一张",
      lines: [line({ images: [{ name: "a.png", dataUrl: pngUrl }] })],
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const owned = first.body.lines[0].images[0].id as string;
    const stolen = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "第二张",
      lines: [line({ images: [{ id: owned }] })],
    });
    assert.equal(stolen.status, 400);
    assert.match(stolen.body.message, /不属于本事前申请/);

    const svg = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "坏图",
      lines: [line({ images: [{ dataUrl: "data:image/svg+xml;base64,PHN2Zy8+" }] })],
    });
    assert.equal(svg.status, 400);

    const tooMany = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "太多",
      lines: [line({
        images: Array.from({ length: MAX_LINE_IMAGES + 1 }, () => ({ name: "a.png", dataUrl: pngUrl })),
      })],
    });
    assert.equal(tooMany.status, 400);

    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1);
    const tooBig = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "太大",
      lines: [line({ images: [{ dataUrl: dataUrl("image/png", big) }] })],
    });
    assert.equal(tooBig.status, 400);
  } finally {
    await app.close();
  }
});

test("报销栏带请购项次和发票附件，金额按栏合计，旧票号接口仍可用", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "垫付",
      lines: [line({ qty: 1, estUnitPrice: "80.00" })],
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${pre.body.id}/dept-approve`)).status, 200);

    const created = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "垫付",
      amount: "1.00",
      employeeAccount: "62220001",
      lines: [
        {
          ...line({ itemName: "打印纸", qty: 2, estUnitPrice: "15.00" }),
          invoiceNo: "INV-ITEM-1",
          images: [{ name: "invoice.png", dataUrl: pngUrl }],
          itemImages: [{ name: "<b>shot</b>.png", dataUrl: pngUrl }],
        },
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.amount, "30.00");
    assert.deepEqual(created.body.invoiceNos, ["INV-ITEM-1"]);
    assert.equal(created.body.lines[0].itemName, "打印纸");
    assert.equal(created.body.lines[0].qty, 2);
    assert.equal(created.body.lines[0].estAmount, "30.00");
    assert.equal(created.body.lines[0].images.length, 1);
    assert.equal(created.body.lines[0].itemImages.length, 1);
    assert.equal(created.body.lines[0].itemImages[0].name.includes("<"), false);
    const invoiceId = created.body.lines[0].images[0].id as string;
    const shotId = created.body.lines[0].itemImages[0].id as string;
    assert.notEqual(invoiceId, shotId);
    assert.equal((await readAttachment(app, people.applicant, invoiceId)).statusCode, 200);
    assert.equal((await readAttachment(app, people.applicant, shotId)).statusCode, 200);

    const added = await call(app, people.applicant, "POST", `/api/exp/${created.body.id}/update`, {
      purpose: "垫付",
      employeeAccount: "62220099",
      lines: [
        {
          ...line({ itemName: "打印纸", qty: 2, estUnitPrice: "15.00" }),
          invoiceNo: "INV-ITEM-1",
          images: [{ id: invoiceId }],
          itemImages: [{ id: shotId }],
        },
        {
          ...line({ itemName: "签字笔", qty: 1, estUnitPrice: "4.50", category: "low_value" }),
          invoiceNo: "INV-ITEM-2",
          images: [{ name: "second.png", dataUrl: pngUrl }],
          itemImages: [],
        },
      ],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.amount, "34.50");
    assert.equal(added.body.employeeAccount, "62220099");
    assert.deepEqual(added.body.invoiceNos, ["INV-ITEM-1", "INV-ITEM-2"]);
    assert.equal(added.body.lines[0].images[0].id, invoiceId);
    assert.equal(added.body.lines[0].itemImages[0].id, shotId);
    assert.equal(added.body.lines[1].itemName, "签字笔");
    assert.equal(added.body.lines[1].images.length, 1);
    assert.deepEqual(added.body.lines[1].itemImages, []);
    assert.equal(handle.store.images.has(invoiceId), true);
    assert.equal(handle.store.images.has(shotId), true);

    const other = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "另一笔",
      amount: "40.00",
    });
    assert.equal(other.status, 200);
    assert.equal((await call(app, people.applicant, "POST", `/api/pre/${other.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pre/${other.body.id}/dept-approve`)).status, 200);
    const dup = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: other.body.id,
      purpose: "重复票号",
      amount: "40.00",
      employeeAccount: "62220001",
      lines: [{ invoiceNo: "INV-ITEM-1" }],
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, "DUPLICATE_INVOICE");

    const plain = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: other.body.id,
      purpose: "只有票号",
      amount: "40.00",
      employeeAccount: "62220001",
      invoiceNos: ["INV-PLAIN-LEGACY"],
    });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body.amount, "40.00");
    assert.equal(plain.body.lines[0].invoiceNo, "INV-PLAIN-LEGACY");
    assert.equal(plain.body.lines[0].itemName, "");
    assert.equal(plain.body.lines[0].qty, 0);
    assert.deepEqual(plain.body.lines[0].images, []);
    assert.deepEqual(plain.body.lines[0].itemImages, []);

    const mixed = await call(app, people.applicant, "POST", `/api/exp/${plain.body.id}/update`, {
      purpose: "只有票号",
      amount: "40.00",
      employeeAccount: "62220001",
      lines: [
        { invoiceNo: "INV-PLAIN-LEGACY" },
        { invoiceNo: "INV-PLAIN-2", itemName: "笔", qty: 1, estUnitPrice: "4.00", category: "consumable" },
      ],
    });
    assert.equal(mixed.status, 400);
    assert.match(mixed.body.message, /每一栏都要填写品名/);
  } finally {
    await app.close();
  }
});
