import assert from "node:assert/strict";
import test from "node:test";
import { auditsOf, boot, call, loginActors } from "./helpers.js";

test("TC-①-8a 资产卡全字段，S4 拒绝建卡人兼任保管人，调拨与停用可走完", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "办公电脑",
      lines: [{ itemName: "笔记本", spec: "14 寸", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "asset",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/pr/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pr/${created.body.id}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/pr/${created.body.id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" })).status, 200);
    const po = await call(app, people.admin, "POST", `/api/pr/${created.body.id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "电脑商",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal(handle.store.pos.get(po.body.id)?.disposition, "asset");

    const blocked = await call(app, people.admin, "POST", `/api/po/${po.body.id}/asset-card`, {
      custodianId: people.admin.user.id,
      location: "前台",
      name: "笔记本",
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "SOD_VIOLATION");
    assert.equal(blocked.body.sodViolationCode, "S4");
    assert.equal(handle.store.assets.size, 0);
    assert.equal(handle.store.pos.get(po.body.id)?.dispositionDone, false);
    assert.equal(handle.store.pos.get(po.body.id)?.status, "fully_received");
    const violation = auditsOf(handle, "PO", po.body.id).find((row) => row.sodViolationCode === "S4");
    assert.ok(violation);

    const card = await call(app, people.admin, "POST", `/api/po/${po.body.id}/asset-card`, {
      custodianId: people.applicant.user.id,
      location: "前台",
      name: "笔记本",
    });
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.companyCode, "SZ");
    assert.equal(card.body.currency, "CNY");
    assert.equal(card.body.amount, "100.00");
    assert.equal(card.body.capitalizedAmount, "100.00");
    assert.equal(card.body.status, "active");
    assert.equal(card.body.applicantId, people.applicant.user.id);
    assert.equal(card.body.createdBy, people.admin.user.id);
    assert.equal(card.body.creatorId, people.admin.user.id);
    assert.equal(card.body.custodianId, people.applicant.user.id);
    assert.equal(card.body.location, "前台");
    assert.equal(card.body.name, "笔记本");
    assert.equal(card.body.poId, po.body.id);
    assert.equal(card.body.assetNo, card.body.id);
    assert.equal(card.body.docNo, card.body.id);
    assert.equal(typeof card.body.grnId, "string");
    assert.equal(typeof card.body.createdAt, "string");
    assert.equal(card.body.updatedAt, card.body.createdAt);
    assert.equal(handle.store.pos.get(po.body.id)?.dispositionDone, true);
    assert.equal("kingdee" in card.body, false);

    const loaded = await call(app, people.applicant, "GET", `/api/assets/${card.body.id}`);
    assert.equal(loaded.status, 200);
    assert.equal(loaded.body.assetNo, card.body.assetNo);
    assert.equal(loaded.body.grnId, card.body.grnId);

    const selfTransfer = await call(app, people.admin, "POST", `/api/assets/${card.body.id}/transfer`, {
      custodianId: people.admin.user.id,
      location: "仓库",
    });
    assert.equal(selfTransfer.status, 409);
    assert.equal(selfTransfer.body.sodViolationCode, "S4");
    assert.equal(handle.store.assets.get(card.body.id)?.custodianId, people.applicant.user.id);
    assert.equal(handle.store.assets.get(card.body.id)?.status, "active");

    const transferred = await call(app, people.admin, "POST", `/api/assets/${card.body.id}/transfer`, {
      custodianId: people.dept.user.id,
      location: "财务室",
    });
    assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
    assert.equal(transferred.body.status, "transferred");
    assert.equal(transferred.body.custodianId, people.dept.user.id);
    assert.equal(transferred.body.location, "财务室");
    assert.equal(transferred.body.creatorId, people.admin.user.id);
    // 同一毫秒内建卡再调拨时时间戳会相同，这里只要求不倒退
    assert.ok(transferred.body.updatedAt >= transferred.body.createdAt);

    const retired = await call(app, people.admin, "POST", `/api/assets/${card.body.id}/retire`, { comment: "报废" });
    assert.equal(retired.body.status, "retired");
    const after = await call(app, people.admin, "POST", `/api/assets/${card.body.id}/transfer`, {
      custodianId: people.finance.user.id,
      location: "库房",
    });
    assert.equal(after.status, 409);
    assert.equal(handle.store.assets.get(card.body.id)?.status, "retired");
    assert.equal(handle.store.assets.get(card.body.id)?.custodianId, people.dept.user.id);
  } finally {
    await app.close();
  }
});

test("TC-①-8a 建卡与调拨的存放位置、保管人输入框都带标题", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    assert.match(html, /labeled\("存放位置", location\)/);
    assert.match(html, /labeled\("保管人（使用人）", custodian\)/);
    assert.match(html, /labeled\("新存放位置", location\)/);
    assert.match(html, /labeled\("新保管人", custodian\)/);
    assert.match(html, /\.labeled > span \{ font-size: 12px; line-height: 1; color: var\(--muted\); \}/);
    assert.equal(html.includes('location.placeholder = "存放位置"'), false);
  } finally {
    await app.close();
  }
});

test("TC-①-8a 建卡收全字段：资产编号、名称、规格、保管部门、保管人、购入日期、存放位置", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const created = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "全字段建卡",
      lines: [{ itemName: "笔记本", spec: "ThinkPad T14 / 14 寸 16G", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "asset",
    });
    assert.equal((await call(app, people.applicant, "POST", `/api/pr/${created.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/pr/${created.body.id}/dept-approve`)).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/pr/${created.body.id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" })).status, 200);
    const po = await call(app, people.admin, "POST", `/api/pr/${created.body.id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "电脑商",
    });
    await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" });

    // 不给编号和日期时自动生成，名称/规格/部门取请购内容
    const auto = await call(app, people.admin, "POST", `/api/po/${po.body.id}/asset-card`, {
      custodianId: people.applicant.user.id,
      location: "前台",
    });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.equal(auto.body.assetNo, auto.body.id);
    assert.equal(auto.body.name, "笔记本");
    assert.equal(auto.body.spec, "ThinkPad T14 / 14 寸 16G");
    assert.equal(auto.body.deptId, "D-ADMIN");
    assert.match(auto.body.purchaseDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(handle.store.assets.get(auto.body.id)?.location, "前台");

    // 手填编号、名称、规格、部门、购入日期
    const second = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "手填建卡",
      lines: [{ itemName: "投影仪", spec: "4K", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "asset",
    });
    await call(app, people.applicant, "POST", `/api/pr/${second.body.id}/submit`);
    await call(app, people.dept, "POST", `/api/pr/${second.body.id}/dept-approve`);
    await call(app, people.admin, "POST", `/api/pr/${second.body.id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" });
    const po2 = await call(app, people.admin, "POST", `/api/pr/${second.body.id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "投影商",
    });
    await call(app, people.applicant, "POST", `/api/po/${po2.body.id}/receive`, { result: "accepted" });

    const badDate = await call(app, people.admin, "POST", `/api/po/${po2.body.id}/asset-card`, {
      custodianId: people.applicant.user.id,
      location: "会议室",
      purchaseDate: "2026-13-40",
    });
    assert.equal(badDate.status, 400);
    assert.equal(badDate.body.error, "INVALID_DATE");
    assert.equal(handle.store.assets.size, 1);

    const manual = await call(app, people.admin, "POST", `/api/po/${po2.body.id}/asset-card`, {
      assetNo: "SZ-GZ-0001",
      name: "会议室投影仪",
      spec: "爱普生 CB-X06 / 3600 流明",
      deptId: "D-ADMIN",
      custodianId: people.applicant.user.id,
      purchaseDate: "2026-11-20",
      location: "三楼会议室",
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal(manual.body.assetNo, "SZ-GZ-0001");
    assert.equal(manual.body.name, "会议室投影仪");
    assert.equal(manual.body.spec, "爱普生 CB-X06 / 3600 流明");
    assert.equal(manual.body.deptId, "D-ADMIN");
    assert.equal(manual.body.purchaseDate, "2026-11-20");
    assert.equal(manual.body.location, "三楼会议室");
    assert.equal(manual.body.docNo, manual.body.id);

    // 资产编号不能重复：换一张新的采购单，仍用 SZ-GZ-0001
    const third = await call(app, people.applicant, "POST", "/api/pr", {
      companyCode: "SZ",
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "编号重复",
      lines: [{ itemName: "打印机", qty: 1, estUnitPrice: "100.00", category: "fixed_asset" }],
      capexChoice: "asset",
    });
    await call(app, people.applicant, "POST", `/api/pr/${third.body.id}/submit`);
    await call(app, people.dept, "POST", `/api/pr/${third.body.id}/dept-approve`);
    await call(app, people.admin, "POST", `/api/pr/${third.body.id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" });
    const po3 = await call(app, people.admin, "POST", `/api/pr/${third.body.id}/issue-po`, {
      paymentTerms: "after_delivery",
      vendorName: "打印商",
    });
    await call(app, people.applicant, "POST", `/api/po/${po3.body.id}/receive`, { result: "accepted" });
    const dup = await call(app, people.admin, "POST", `/api/po/${po3.body.id}/asset-card`, {
      assetNo: "SZ-GZ-0001",
      custodianId: people.applicant.user.id,
      location: "前台",
    });
    assert.equal(dup.status, 422, JSON.stringify(dup.body));
    assert.equal(dup.body.error, "ASSET_NO_DUPLICATE");
    assert.equal(handle.store.assets.size, 2);
  } finally {
    await app.close();
  }
});

test("TC-①-8a 建卡表单七个字段都带标题，资产卡上显示规格、部门与购入日期", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    for (const caption of ["资产编号", "资产名称", "规格名称", "保管部门", "保管人（使用人）", "购入日期", "存放位置"]) {
      assert.match(html, new RegExp(`labeled\\("${caption}", `));
    }
    assert.match(html, /固定资产建卡：资产编号、资产名称、规格名称、保管部门、保管人、购入日期、存放位置/);
    assert.match(html, /assetBits\.push\("规格 " \+ card\.spec\)/);
    assert.match(html, /assetBits\.push\("保管部门 " \+ card\.deptId\)/);
    assert.match(html, /assetBits\.push\("购入 " \+ card\.purchaseDate\)/);
    assert.match(html, /\.asset-form,\s*\n\s*\.prepay-form \{/);
  } finally {
    await app.close();
  }
});
