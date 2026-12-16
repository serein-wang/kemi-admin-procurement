import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { boot, call, createSubmitted, login, loginActors } from "./helpers.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function receivedLowValue(app: FastifyInstance, people: People, qty = 3) {
  const pr = await createSubmitted(app, people.applicant, {
    qty,
    estUnitPrice: "100.00",
    category: "low_value",
    purpose: "仓库权限夹具",
  });
  assert.equal((await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`)).status, 200);
  assert.equal(
    (await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq-waive`, { reasonCode: "LOW_VALUE" })).status,
    200,
  );
  const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, {
    paymentTerms: "after_delivery",
    vendorName: "文具商",
  });
  assert.equal(po.status, 200, JSON.stringify(po.body));
  assert.equal(
    (await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive-batch`, { result: "accepted" })).status,
    200,
  );
  return po.body as { id: string };
}

test("仓库是公共查询：任何登录账号都能查仓库、全部台账和单条台账", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const settings = await login(app, "uc-settings");

    const po = await receivedLowValue(app, people);
    // 入库即领用：领用人在入库时就登记，台账直接是已领用
    const inbound = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.applicant.user.id,
      warehouseId: "WH-001",
      location: "A 架",
    });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    const itemId = inbound.body.items[0].id as string;
    assert.equal(inbound.body.items[0].status, "issued");
    assert.equal(inbound.body.items[0].issues[0].recipientId, people.applicant.user.id);

    // 申请人、财务、出纳、总经理、系统管理员都能读
    for (const actor of [people.applicant, people.dept, people.finance, people.ceo, people.cashier, settings]) {
      const list = await call(app, actor, "GET", "/api/warehouses");
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.equal(list.body.warehouses.length >= 3, true);

      const all = await call(app, actor, "GET", "/api/inventory");
      assert.equal(all.status, 200, JSON.stringify(all.body));
      assert.equal(all.body.items.length, 1);
      assert.equal(all.body.items[0].warehouseId, "WH-001");
      assert.equal(all.body.items[0].issuedQty, 3);
      assert.equal(all.body.items[0].issues[0].recipientId, people.applicant.user.id);

      const one = await call(app, actor, "GET", `/api/inventory/${itemId}`);
      assert.equal(one.status, 200, JSON.stringify(one.body));
      assert.equal(one.body.id, itemId);
    }

    // 未登录不能读
    const anonymous = await app.inject({ method: "GET", url: "/api/inventory" });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("仓库管理只开给指定角色：行政与系统管理员可维护，其余账号 403", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const settings = await login(app, "uc-settings");

    // 非管理角色：能查不能写
    for (const actor of [people.applicant, people.dept, people.finance, people.ceo, people.cashier]) {
      const created = await call(app, actor, "POST", "/api/warehouses", { name: "越权仓" });
      assert.equal(created.status, 403, JSON.stringify(created.body));
      assert.equal(created.body.error, "FORBIDDEN");
      const deactivated = await call(app, actor, "POST", "/api/warehouses/WH-001/active", { active: false });
      assert.equal(deactivated.status, 403, JSON.stringify(deactivated.body));
    }

    // 系统管理员也是仓库管理员
    const bySettings = await call(app, settings, "POST", "/api/warehouses", {
      name: "系统管理员仓",
      location: "B1",
      companyCode: "SZ",
    });
    assert.equal(bySettings.status, 200, JSON.stringify(bySettings.body));
    assert.equal(bySettings.body.active, true);

    // 空仓可停用，停用后不在公共下拉里，可再启用
    const off = await call(app, settings, "POST", `/api/warehouses/${bySettings.body.id}/active`, { active: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.active, false);
    let listed = await call(app, people.applicant, "GET", "/api/warehouses");
    assert.equal(listed.body.warehouses.some((row: { id: string }) => row.id === bySettings.body.id), false);
    const on = await call(app, settings, "POST", `/api/warehouses/${bySettings.body.id}/active`, { active: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    listed = await call(app, people.applicant, "GET", "/api/warehouses");
    assert.equal(listed.body.warehouses.some((row: { id: string }) => row.id === bySettings.body.id), true);

    // 有在用台账的仓不能停用
    const po = await receivedLowValue(app, people);
    const inbound = await call(app, people.admin, "POST", `/api/po/${po.id}/inventory`, { recipientId: people.admin.user.id, warehouseId: "WH-002" });
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));
    const blocked = await call(app, people.admin, "POST", "/api/warehouses/WH-002/active", { active: false });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "WAREHOUSE_IN_USE");
  } finally {
    await app.close();
  }
});

test("页面有公共仓库查询入口，管理区只对仓库管理员显示", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    assert.match(html, /id="view-tabs"/);
    assert.match(html, /data-view="warehouse"/);
    assert.match(html, /仓库查询/);
    assert.match(html, /id="view-warehouse"/);
    assert.match(html, /id="open-warehouse"/);
    assert.match(html, /库房|仓库管理员/);
    assert.match(html, /function canManageWarehouse\(\)/);
    assert.match(html, /hasRole\("admin"\) \|\| hasRole\("settings"\)/);
    assert.match(html, /warehouse-admin-card/);
  } finally {
    await app.close();
  }
});
