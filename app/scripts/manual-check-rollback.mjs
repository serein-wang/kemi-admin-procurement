#!/usr/bin/env node
/**
 * 手工验收脚本：退回 / 拒绝 / 撤销。
 * 前提：服务已启动，且 ALLOW_DEV_LOGIN=true。
 * 用法：BASE=http://127.0.0.1:3100 node scripts/manual-check-rollback.mjs
 */

const BASE = process.env.BASE || "http://127.0.0.1:3000";
let failed = 0;

function check(label, ok, detail) {
  if (ok) {
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail ? " -> " + JSON.stringify(detail) : ""}`);
  }
}

async function login(ucUserId) {
  const res = await fetch(`${BASE}/auth/dev-login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ucUserId }),
  });
  if (!res.ok) throw new Error(`dev-login ${ucUserId} -> ${res.status} ${await res.text()}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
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

const people = {
  applicant: await login("uc-applicant"),
  dept: await login("uc-dept"),
  admin: await login("uc-admin"),
  finance: await login("uc-finance"),
  ceo: await login("uc-ceo"),
  cashier: await login("uc-cashier"),
  settings: await login("uc-settings"),
};

console.log("①-1 … ①-6 请购到下单");
const created = await api(people.applicant, "POST", "/api/pr", {
  companyCode: "SZ",
  currency: "CNY",
  deptId: "D-ADMIN",
  purpose: "退回走查",
  budgetId: null,
  lines: [{ itemName: "显示器", qty: 1, estUnitPrice: "100.00", category: "consumable" }],
});
check("创建请购", created.status === 200, created.body);
const prId = created.body.id;
check("提交请购", (await api(people.applicant, "POST", `/api/pr/${prId}/submit`)).status === 200);
let pr = (await api(people.dept, "POST", `/api/pr/${prId}/dept-approve`)).body;
if (pr.status === "dept_approved") pr = (await api(people.finance, "POST", `/api/pr/${prId}/finance-approve`)).body;
if (pr.status === "finance_approved") pr = (await api(people.ceo, "POST", `/api/pr/${prId}/ceo-approve`)).body;
check("审批到待比价", pr.status === "sourcing", pr);
if (pr.rfqRequired) {
  check(
    "三家比价",
    (
      await api(people.admin, "POST", `/api/pr/${prId}/rfq`, {
        quotes: [
          { vendorName: "甲", amount: "100.00", leadTimeDays: 3, selected: true },
          { vendorName: "乙", amount: "110.00", leadTimeDays: 4, selected: false },
          { vendorName: "丙", amount: "120.00", leadTimeDays: 5, selected: false },
        ],
      })
    ).status === 200,
  );
} else {
  check("免比价", (await api(people.admin, "POST", `/api/pr/${prId}/rfq-waive`, { reasonCode: "BELOW_RFQ" })).status === 200);
}
const issued = await api(people.admin, "POST", `/api/pr/${prId}/issue-po`, {
  paymentTerms: "after_delivery",
  vendorName: "走查供应商",
});
check("下采购单", issued.status === 200, issued.body);
const poId = issued.body.id;

console.log("①-7 验收不合格");
const noReason = await api(people.applicant, "POST", `/api/po/${poId}/receive`, { result: "rejected" });
check("不合格不填原因被拒", noReason.status === 400 && noReason.body.error === "REJECT_REASON_REQUIRED", noReason.body);
const rejected = await api(people.applicant, "POST", `/api/po/${poId}/receive`, {
  result: "rejected",
  comment: "外壳划伤",
});
check("验收不合格登记成功", rejected.status === 200 && rejected.body.status === "rejected", rejected.body);

console.log("①-6 退回采购单");
const returnNoReason = await api(people.admin, "POST", `/api/po/${poId}/return`, {});
check("退回不填原因被拒", returnNoReason.status === 400, returnNoReason.body);
const returned = await api(people.admin, "POST", `/api/po/${poId}/return`, { reason: "换供应商" });
check("采购单退回", returned.status === 200 && returned.body.status === "cancelled", returned.body);

console.log("①-6 重新下单");
const reissued = await api(people.admin, "POST", `/api/pr/${prId}/issue-po`, {
  paymentTerms: "after_delivery",
  vendorName: "第二家供应商",
});
check("退回后可重新下单", reissued.status === 200 && reissued.body.status === "awaiting_receipt", reissued.body);

console.log("权限");
check("财务改限额 403", (await api(people.finance, "PUT", "/api/settings/thresholds", { values: { THR_CNY_PAY: "1.00" } })).status === 403);
check("系统管理员读限额 200", (await api(people.settings, "GET", "/api/settings/thresholds")).status === 200);

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
