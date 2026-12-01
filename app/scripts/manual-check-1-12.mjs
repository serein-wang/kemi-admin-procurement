#!/usr/bin/env node
/**
 * 手工验收脚本：①-12 付款总经理档 / 驳回重发。
 * 前提：服务已启动，且 ALLOW_DEV_LOGIN=true。
 * 用法：npm run check:1-12            # 默认 http://127.0.0.1:3000
 *       BASE=http://127.0.0.1:3100 npm run check:1-12
 */

const BASE = process.env.BASE || "http://127.0.0.1:3000";

async function login(ucUserId) {
  const res = await fetch(`${BASE}/auth/dev-login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ucUserId }),
  });
  if (!res.ok) throw new Error(`dev-login ${ucUserId} -> ${res.status} ${await res.text()}`);
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  if (!cookies.length) throw new Error("dev-login 没有下发 cookie，检查 ALLOW_DEV_LOGIN");
  return cookies.join("; ");
}

async function api(cookie, method, path, body) {
  const headers = { cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

function ok(cond, label, detail) {
  if (!cond) {
    console.error(`  ✗ ${label}`, detail ?? "");
    process.exitCode = 1;
    throw new Error(label);
  }
  console.log(`  ✓ ${label}`);
}

async function expectStatus(result, want, label) {
  ok(result.status === want, `${label}（期望 ${want}，实际 ${result.status}）`, result.body);
  return result.body;
}

async function makePo(cookieAdmin, amount, purpose) {
  const applicant = await login("uc-applicant");
  const dept = await login("uc-dept");
  const finance = await login("uc-finance");
  const ceo = await login("uc-ceo");

  const pr = await api(applicant, "POST", "/api/pr", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose,
    budgetId: null,
    lines: [{ itemName: "显示器", qty: 1, estUnitPrice: amount, category: "consumable" }],
  });
  await expectStatus(pr, 200, "建请购");
  await expectStatus(await api(applicant, "POST", `/api/pr/${pr.body.id}/submit`), 200, "提交请购");

  let current = await api(dept, "POST", `/api/pr/${pr.body.id}/dept-approve`);
  await expectStatus(current, 200, "部门通过");
  if (current.body.status === "dept_approved") {
    current = await api(finance, "POST", `/api/pr/${pr.body.id}/finance-approve`);
    await expectStatus(current, 200, "财务加签");
  }
  if (current.body.status === "finance_approved") {
    current = await api(ceo, "POST", `/api/pr/${pr.body.id}/ceo-approve`);
    await expectStatus(current, 200, "总经理批准请购");
  }
  ok(current.body.status === "sourcing", "请购进入比价", current.body.status);

  if (current.body.rfqRequired) {
    await expectStatus(
      await api(cookieAdmin, "POST", `/api/pr/${pr.body.id}/rfq`, {
        quotes: [
          { vendorName: "供应商甲", amount, leadTimeDays: 3, selected: true },
          { vendorName: "供应商乙", amount, leadTimeDays: 4, selected: false },
          { vendorName: "供应商丙", amount, leadTimeDays: 5, selected: false },
        ],
      }),
      200,
      "三家比价",
    );
  } else {
    await expectStatus(
      await api(cookieAdmin, "POST", `/api/pr/${pr.body.id}/rfq-waive`, { reasonCode: "BELOW_RFQ" }),
      200,
      "免比价",
    );
  }

  const po = await api(cookieAdmin, "POST", `/api/pr/${pr.body.id}/issue-po`, {
    paymentTerms: "after_delivery",
    vendorName: "验收供应商",
  });
  await expectStatus(po, 200, "下采购单");
  await expectStatus(
    await api(applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" }),
    200,
    "收货验收",
  );
  const poNow = await api(cookieAdmin, "GET", `/api/po/${po.body.id}`);
  if (poNow.body.disposition === "asset") {
    await expectStatus(
      await api(cookieAdmin, "POST", `/api/po/${po.body.id}/asset-card`, {
        custodianId: poNow.body.applicantId,
        location: "会议室",
        name: "显示器",
      }),
      200,
      "D4 固定资产建卡",
    );
  } else {
    await expectStatus(await api(cookieAdmin, "POST", `/api/po/${po.body.id}/expense`), 200, "费用化入账");
  }
  await expectStatus(
    await api(finance, "POST", "/api/invoices", {
      poId: po.body.id,
      invoiceNo: `INV-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      invoiceType: "special",
      amount: po.body.amount,
      tax: "0.00",
    }),
    200,
    "登记发票",
  );
  await expectStatus(await api(finance, "POST", "/api/matches", { poId: po.body.id }), 200, "三单匹配");
  return po.body;
}

const admin = await login("uc-admin");
const finance = await login("uc-finance");
const ceo = await login("uc-ceo");
const cashier = await login("uc-cashier");

console.log(`目标服务 ${BASE}`);

console.log("\n[1] 40000 元：财务批准 → 总经理档 → 出资审批后才可付款");
{
  const po = await makePo(admin, "40000.00", "付款 CEO 档验收");
  const pay = await expectStatus(await api(admin, "POST", "/api/payments", { poId: po.id }), 200, "发起付款");
  const fin = await expectStatus(
    await api(finance, "POST", `/api/payments/${pay.id}/finance-approve`),
    200,
    "财务批准付款",
  );
  ok(fin.status === "finance_approved", "状态停在 finance_approved", fin.status);
  ok(fin.ceoGate === "required", "ceoGate=required", fin.ceoGate);

  const early = await api(cashier, "POST", `/api/payments/${pay.id}/pay`, { bankRef: "BANK-EARLY" });
  await expectStatus(early, 409, "未上总经理前出纳付款被拒");

  const approved = await expectStatus(
    await api(ceo, "POST", `/api/payments/${pay.id}/ceo-approve`),
    200,
    "总经理批准付款",
  );
  ok(approved.status === "ceo_approved", "状态 ceo_approved", approved.status);

  const paid = await expectStatus(
    await api(cashier, "POST", `/api/payments/${pay.id}/pay`, { bankRef: "BANK-CEO" }),
    200,
    "出纳付款",
  );
  ok(paid.status === "paid", "状态 paid", paid.status);
}

console.log("\n[2] 5000 元：低于总经理档，财务批准后直接可付");
{
  const po = await makePo(admin, "5000.00", "付款低额验收");
  const pay = await expectStatus(await api(admin, "POST", "/api/payments", { poId: po.id }), 200, "发起付款");
  const fin = await expectStatus(
    await api(finance, "POST", `/api/payments/${pay.id}/finance-approve`),
    200,
    "财务批准付款",
  );
  ok(fin.ceoGate === "skipped", "ceoGate=skipped", fin.ceoGate);
  await expectStatus(
    await api(cashier, "POST", `/api/payments/${pay.id}/pay`, { bankRef: "BANK-LOW" }),
    200,
    "出纳直接付款",
  );
}

console.log("\n[3] 40000 元：财务驳回 / 总经理驳回后回到已匹配，可重发");
{
  const po = await makePo(admin, "40000.00", "付款驳回验收");
  const pay = await expectStatus(await api(admin, "POST", "/api/payments", { poId: po.id }), 200, "发起付款");

  const noReason = await api(finance, "POST", `/api/payments/${pay.id}/finance-reject`, {});
  ok(noReason.status === 400, "不填理由被拒", noReason.status);

  await expectStatus(
    await api(finance, "POST", `/api/payments/${pay.id}/finance-reject`, { reason: "预算科目待确认" }),
    200,
    "财务驳回",
  );
  let poNow = await api(admin, "GET", `/api/po/${po.id}`);
  ok(poNow.body.status === "matched", "采购单回到 matched", poNow.body.status);

  const again = await expectStatus(await api(admin, "POST", "/api/payments", { poId: po.id }), 200, "重新发起付款");
  ok(again.id !== pay.id, "生成新付款单", again.id);
  await expectStatus(await api(finance, "POST", `/api/payments/${again.id}/finance-approve`), 200, "财务再批准");
  await expectStatus(
    await api(ceo, "POST", `/api/payments/${again.id}/ceo-reject`, { reason: "付款计划推迟" }),
    200,
    "总经理驳回",
  );
  poNow = await api(admin, "GET", `/api/po/${po.id}`);
  ok(poNow.body.status === "matched", "采购单回到 matched（再次）", poNow.body.status);
  await expectStatus(await api(admin, "POST", "/api/payments", { poId: po.id }), 200, "第三次发起付款");
}

console.log(`\n${process.exitCode ? "有失败项" : "全部通过"}`);
