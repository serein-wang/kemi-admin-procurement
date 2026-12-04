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

console.log("①-5 比价登记");
const rfqPr = await api(people.applicant, "POST", "/api/pr", {
  companyCode: "SZ",
  currency: "CNY",
  deptId: "D-ADMIN",
  purpose: "比价登记走查",
  budgetId: null,
  lines: [{ itemName: "打印机", qty: 1, estUnitPrice: "5000.00", category: "consumable" }],
});
check("创建比价请购", rfqPr.status === 200, rfqPr.body);
await api(people.applicant, "POST", `/api/pr/${rfqPr.body.id}/submit`);
let rfqDoc = (await api(people.dept, "POST", `/api/pr/${rfqPr.body.id}/dept-approve`)).body;
if (rfqDoc.status === "dept_approved") rfqDoc = (await api(people.finance, "POST", `/api/pr/${rfqPr.body.id}/finance-approve`)).body;
if (rfqDoc.status === "finance_approved") rfqDoc = (await api(people.ceo, "POST", `/api/pr/${rfqPr.body.id}/ceo-approve`)).body;
check("进入比价", rfqDoc.status === "sourcing" && rfqDoc.rfqRequired === true, rfqDoc);
const twoQuotes = await api(people.admin, "POST", `/api/pr/${rfqPr.body.id}/rfq`, {
  quotes: [
    { vendorName: "只有甲", leadTimeDays: 1, selected: true, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "只有乙", leadTimeDays: 2, selected: false, lines: [{ qty: 1, unitPrice: "4900.00" }] },
  ],
});
check("少于 3 家被拒", twoQuotes.status === 422, twoQuotes.body);
const wrongQty = await api(people.admin, "POST", `/api/pr/${rfqPr.body.id}/rfq`, {
  quotes: [
    { vendorName: "数量甲", leadTimeDays: 6, selected: false, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "数量乙", leadTimeDays: 4, selected: true, lines: [{ qty: 2, unitPrice: "4900.00" }] },
    { vendorName: "数量丙", leadTimeDays: 8, selected: false, lines: [{ qty: 1, unitPrice: "5100.00" }] },
  ],
});
check("选定家数量与申请不符被拒", wrongQty.status === 422 && wrongQty.body.error === "RFQ_QTY_MISMATCH", wrongQty.body);
const overAmount = await api(people.admin, "POST", `/api/pr/${rfqPr.body.id}/rfq`, {
  quotes: [
    { vendorName: "超价甲", leadTimeDays: 6, selected: false, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "超价乙", leadTimeDays: 4, selected: true, lines: [{ qty: 1, unitPrice: "5200.00" }] },
    { vendorName: "超价丙", leadTimeDays: 8, selected: false, lines: [{ qty: 1, unitPrice: "5100.00" }] },
  ],
});
check("选定报价超申请金额被拒", overAmount.status === 422 && overAmount.body.error === "RFQ_OVER_REQUEST", overAmount.body);
const quoted = await api(people.admin, "POST", `/api/pr/${rfqPr.body.id}/rfq`, {
  quotes: [
    { vendorName: "比价甲", leadTimeDays: 6, selected: false, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "比价乙", leadTimeDays: 4, selected: true, lines: [{ qty: 1, unitPrice: "4900.00" }] },
    { vendorName: "比价丙", leadTimeDays: 8, selected: false, lines: [{ qty: 1, unitPrice: "5100.00" }] },
  ],
});
check("三家报价选定 1 家后进入下单", quoted.status === 200 && quoted.body.status === "ready_for_po", quoted.body);
const rfqPo = await api(people.admin, "POST", `/api/pr/${rfqPr.body.id}/issue-po`, { paymentTerms: "after_delivery" });
check(
  "下推金额取选定报价且数量对得上",
  rfqPo.status === 200
    && rfqPo.body.amount === "4900.00"
    && rfqPo.body.lines[0].qty === 1
    && rfqPo.body.lines[0].estUnitPrice === "4900.00",
  rfqPo.body,
);

console.log("①-5 供应商家数（少于 3 家需写原因）");
async function sourcingPr(purpose) {
  const pr = await api(people.applicant, "POST", "/api/pr", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose,
    budgetId: null,
    lines: [{ itemName: "打印机", qty: 1, estUnitPrice: "5000.00", category: "consumable" }],
  });
  await api(people.applicant, "POST", `/api/pr/${pr.body.id}/submit`);
  let doc = (await api(people.dept, "POST", `/api/pr/${pr.body.id}/dept-approve`)).body;
  if (doc.status === "dept_approved") doc = (await api(people.finance, "POST", `/api/pr/${pr.body.id}/finance-approve`)).body;
  if (doc.status === "finance_approved") doc = (await api(people.ceo, "POST", `/api/pr/${pr.body.id}/ceo-approve`)).body;
  return doc;
}
const twoPr = await sourcingPr("两家比价走查");
const twoNoReason = await api(people.admin, "POST", `/api/pr/${twoPr.id}/rfq`, {
  quotes: [
    { vendorName: "两家甲", leadTimeDays: 3, selected: true, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "两家乙", leadTimeDays: 5, selected: false, lines: [{ qty: 1, unitPrice: "4900.00" }] },
  ],
});
check(
  "两家比价不写原因被拒",
  twoNoReason.status === 422 && twoNoReason.body.error === "RFQ_SHORT_REASON_REQUIRED",
  twoNoReason.body,
);
const twoOk = await api(people.admin, "POST", `/api/pr/${twoPr.id}/rfq`, {
  quotes: [
    { vendorName: "两家甲", leadTimeDays: 3, selected: true, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "两家乙", leadTimeDays: 5, selected: false, lines: [{ qty: 1, unitPrice: "4900.00" }] },
  ],
  shortQuoteReason: "该型号只有这两家授权代理",
});
check("两家比价写明原因后进入下单", twoOk.status === 200 && twoOk.body.status === "ready_for_po", twoOk.body);

const manyPr = await sourcingPr("多家比价走查");
const fourOk = await api(people.admin, "POST", `/api/pr/${manyPr.id}/rfq`, {
  quotes: [
    { vendorName: "四家甲", leadTimeDays: 3, selected: false, lines: [{ qty: 1, unitPrice: "4800.00" }] },
    { vendorName: "四家乙", leadTimeDays: 5, selected: true, lines: [{ qty: 1, unitPrice: "4900.00" }] },
    { vendorName: "四家丙", leadTimeDays: 7, selected: false, lines: [{ qty: 1, unitPrice: "4950.00" }] },
    { vendorName: "四家丁", leadTimeDays: 9, selected: false, lines: [{ qty: 1, unitPrice: "4990.00" }] },
  ],
});
check("可自行加到 4 家比价", fourOk.status === 200 && fourOk.body.status === "ready_for_po", fourOk.body);

console.log("①-8b 处理选项（费用化 / 低值入库）");
await api(people.settings, "PUT", "/api/settings/thresholds", { values: { THR_CNY_CAPEX: "8000.00" } });
async function lowValuePo(qty, itemName) {
  const pr = await api(people.applicant, "POST", "/api/pr", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "低值入库走查",
    budgetId: null,
    lines: [{ itemName, qty, estUnitPrice: "100.00", category: "low_value" }],
  });
  await api(people.applicant, "POST", `/api/pr/${pr.body.id}/submit`);
  await api(people.dept, "POST", `/api/pr/${pr.body.id}/dept-approve`);
  await api(people.admin, "POST", `/api/pr/${pr.body.id}/rfq-waive`, { reasonCode: "LOW_VALUE" });
  const po = await api(people.admin, "POST", `/api/pr/${pr.body.id}/issue-po`, {
    paymentTerms: "after_delivery",
    vendorName: "低值供应商",
  });
  await api(people.applicant, "POST", `/api/po/${po.body.id}/receive-batch`, { result: "accepted" });
  return po.body;
}
const inboundPo = await lowValuePo(5, "工具箱");
const warehouseList = (await api(people.admin, "GET", "/api/warehouses")).body.warehouses;
const inboundWarehouse = warehouseList.find((row) => row.name === "行政仓库") || warehouseList[0];
check("仓库可选", warehouseList.length >= 1, warehouseList);
const inbound = await api(people.admin, "POST", `/api/po/${inboundPo.id}/inventory`, {
  warehouseId: inboundWarehouse.id,
  location: "B 架",
});
check("低值入库生成台账", inbound.status === 200 && inbound.body.items[0].status === "in_stock", inbound.body);
const itemId = inbound.body.items[0].id;
const peopleList = (await api(people.admin, "GET", "/api/workspace")).body.users;
const recipient = peopleList.find((user) => user.ucUserId === "uc-applicant");
const issue = await api(people.admin, "POST", `/api/inventory/${itemId}/issue`, {
  recipientId: recipient.id,
  qty: 2,
  note: "走查领用",
});
check(
  "领用记人记时间",
  issue.status === 200
    && issue.body.status === "partially_issued"
    && issue.body.issues[0].recipientId === recipient.id
    && Boolean(issue.body.issues[0].issuedAt),
  issue.body,
);
const issueOver = await api(people.admin, "POST", `/api/inventory/${itemId}/issue`, { recipientId: recipient.id, qty: 99 });
check("超量领用被拒", issueOver.status === 422, issueOver.body);
const returnedItem = await api(people.admin, "POST", `/api/inventory/${itemId}/return`, { reason: "走查归还" });
check("归还后回到在库", returnedItem.status === 200 && returnedItem.body.status === "in_stock", returnedItem.body);
const expPo = await lowValuePo(1, "打印纸");
const exp = await api(people.admin, "POST", `/api/po/${expPo.id}/expense`);
const inventoryAfterExpense = (await api(people.admin, "GET", "/api/workspace")).body.inventory
  .filter((row) => row.poId === expPo.id);
check("费用化不入库存", exp.status === 200 && exp.body.dispositionMode === "expense" && inventoryAfterExpense.length === 0, exp.body);
check(
  "已费用化不能再入库",
  (await api(people.admin, "POST", `/api/po/${expPo.id}/inventory`, { warehouseId: inboundWarehouse.id })).status === 409,
);
const ledger = (await api(people.admin, "GET", "/api/workspace")).body.inventory.find((row) => row.id === itemId);
check(
  "台账可查物品、领用人、状态",
  ledger.itemName === "工具箱" && ledger.status === "in_stock" && ledger.warehouseId === inboundWarehouse.id
    && ledger.issues.some((row) => row.recipientId === recipient.id && row.returnedAt !== null),
  ledger,
);

console.log("仓库公共查询与权限");
const applicantWarehouses = await api(people.applicant, "GET", "/api/warehouses");
const applicantLedger = await api(people.applicant, "GET", "/api/inventory");
check(
  "申请人可查仓库与全部台账",
  applicantWarehouses.status === 200
    && applicantWarehouses.body.warehouses.length >= 3
    && applicantLedger.status === 200
    && applicantLedger.body.items.some((row) => row.id === itemId),
  applicantLedger.body,
);
check(
  "申请人对单条台账只读可查",
  (await api(people.applicant, "GET", `/api/inventory/${itemId}`)).status === 200,
);
check(
  "申请人不能新建仓库",
  (await api(people.applicant, "POST", "/api/warehouses", { name: "越权仓" })).status === 403,
);
check(
  "申请人不能领用",
  (await api(people.applicant, "POST", `/api/inventory/${itemId}/issue`, { recipientId: recipient.id, qty: 1 })).status === 403,
);
const settingsWarehouse = await api(people.settings, "POST", "/api/warehouses", { name: "走查仓", location: "B1", companyCode: "SZ" });
check("系统管理员可新建仓库", settingsWarehouse.status === 200 && settingsWarehouse.body.active === true, settingsWarehouse.body);
const deactivated = await api(people.settings, "POST", `/api/warehouses/${settingsWarehouse.body.id}/active`, { active: false });
check("空仓可停用", deactivated.status === 200 && deactivated.body.active === false, deactivated.body);
check(
  "停用后不在公共下拉",
  (await api(people.applicant, "GET", "/api/warehouses")).body.warehouses.every((row) => row.id !== settingsWarehouse.body.id),
);
check(
  "在用仓不能停用",
  (await api(people.admin, "POST", `/api/warehouses/${inboundWarehouse.id}/active`, { active: false })).status === 409,
);

console.log("审批关卡开关");
check("财务改开关 403", (await api(people.finance, "PUT", "/api/settings/thresholds", { policies: { GATE_PR_FINANCE: "always" } })).status === 403);
const settingsNow = await api(people.settings, "GET", "/api/settings/thresholds");
check("系统管理员读规则 200", settingsNow.status === 200 && Boolean(settingsNow.body.policies), settingsNow.body);
const forced = await api(people.settings, "PUT", "/api/settings/thresholds", { policies: { GATE_PR_FINANCE: "always" } });
check("把钱少加签改为一律必须", forced.status === 200 && forced.body.policies.GATE_PR_FINANCE === "always", forced.body);
const lowPr = await api(people.applicant, "POST", "/api/pr", {
  companyCode: "SZ",
  currency: "CNY",
  deptId: "D-ADMIN",
  purpose: "低额强制加签走查",
  budgetId: null,
  lines: [{ itemName: "鼠标", qty: 1, estUnitPrice: "300.00", category: "consumable" }],
});
await api(people.applicant, "POST", `/api/pr/${lowPr.body.id}/submit`);
const lowApproved = await api(people.dept, "POST", `/api/pr/${lowPr.body.id}/dept-approve`);
check("低额也要财务加签", lowApproved.status === 200 && lowApproved.body.status === "dept_approved" && lowApproved.body.financeGate === "required", lowApproved.body);
const reset = await api(people.settings, "PUT", "/api/settings/thresholds", { policies: { GATE_PR_FINANCE: "auto" } });
check("恢复按金额判断", reset.status === 200 && reset.body.policies.GATE_PR_FINANCE === "auto", reset.body);
check("非法开关被拒", (await api(people.settings, "PUT", "/api/settings/thresholds", { policies: { GATE_PR_FINANCE: "sometimes" } })).status === 400);

console.log("①-P1 提预付表单");
const prepayPr = await api(people.applicant, "POST", "/api/pr", {
  companyCode: "SZ",
  currency: "CNY",
  deptId: "D-ADMIN",
  purpose: "提预付走查",
  budgetId: null,
  lines: [{ itemName: "服务器", qty: 1, estUnitPrice: "900.00", category: "consumable" }],
});
await api(people.applicant, "POST", `/api/pr/${prepayPr.body.id}/submit`);
let prepayDoc = (await api(people.dept, "POST", `/api/pr/${prepayPr.body.id}/dept-approve`)).body;
while (prepayDoc.status === "dept_approved" || prepayDoc.status === "finance_approved") {
  prepayDoc = (
    await api(people.admin, "POST", `/api/pr/${prepayPr.body.id}/${prepayDoc.status === "dept_approved" ? "finance-approve" : "ceo-approve"}`)
  ).body;
}
if (prepayDoc.status === "sourcing" && prepayDoc.rfqRequired === false) {
  prepayDoc = (await api(people.admin, "POST", `/api/pr/${prepayPr.body.id}/rfq-waive`, { reasonCode: "LOW_AMOUNT" })).body;
}
const prepayPo = await api(people.admin, "POST", `/api/pr/${prepayPr.body.id}/issue-po`, {
  paymentTerms: "prepay",
  vendorName: "服务器商",
});
check("先款后货进待预付", prepayPo.status === 200 && prepayPo.body.status === "awaiting_prepay", prepayPo.body);
const onlyAmount = await api(people.admin, "POST", "/api/prepay", { poId: prepayPo.body.id, amount: "400.00" });
check(
  "只填金额提预付被拒",
  onlyAmount.status === 422 && onlyAmount.body.error === "ATTACHMENT_REQUIRED",
  onlyAmount.body,
);
const fullDraft = await api(people.admin, "POST", "/api/prepay", {
  poId: prepayPo.body.id,
  amount: "900.00",
  contractNo: "HT-2026-0011",
});
const fullSubmit = await api(people.admin, "POST", `/api/prepay/${fullDraft.body.id}/submit`);
check(
  "预付金额等于采购单金额提交被拒",
  fullSubmit.status === 422 && fullSubmit.body.error === "FULL_PREPAY_NOT_ALLOWED",
  fullSubmit.body,
);
check("作废这张全款预付", (await api(people.admin, "POST", `/api/prepay/${fullDraft.body.id}/cancel`)).status === 200);
const withContract = await api(people.admin, "POST", "/api/prepay", {
  poId: prepayPo.body.id,
  amount: "400.00",
  contractNo: "HT-2026-0011",
});
const submittedPrepay = await api(people.admin, "POST", `/api/prepay/${withContract.body.id}/submit`);
check(
  "填合同号后提预付并提交成功",
  withContract.status === 200 && submittedPrepay.status === 200 && submittedPrepay.body.status === "submitted",
  submittedPrepay.body,
);

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
