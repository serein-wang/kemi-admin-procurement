import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import {
  FIXTURE_THRESHOLDS,
  auditsOf,
  boot,
  call,
  clearPreRfq,
  createSubmitted,
  issueTermsPo,
  login,
  loginActors,
} from "./helpers.js";
import { emptyPolicies } from "../src/domain/policies.js";
import { emptyThresholds } from "../src/domain/thresholds.js";
import {
  mergePolicies,
  readSettingsState,
  writeSettingsState,
} from "../src/store/settings-file.js";

type People = Awaited<ReturnType<typeof loginActors>>;

async function approvedPre(app: FastifyInstance, people: People, amount: string) {
  const created = await call(app, people.applicant, "POST", "/api/pre", {
    companyCode: "SZ",
    currency: "CNY",
    deptId: "D-ADMIN",
    purpose: "审批开关夹具",
    amount,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await call(app, people.applicant, "POST", `/api/pre/${created.body.id}/submit`)).status, 200);
  const approved = await call(app, people.dept, "POST", `/api/pre/${created.body.id}/dept-approve`);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  // 达比价门槛时部门批完还要行政登记报价；比价完才看财务加签。
  await clearPreRfq(app, people, created.body.id as string);
  if (approved.body.financeGate === "required") {
    const cosigned = await call(app, people.finance, "POST", `/api/pre/${created.body.id}/finance-cosign`);
    assert.equal(cosigned.status, 200, JSON.stringify(cosigned.body));
  }
  return approved.body as { id: string };
}

async function readyPayment(app: FastifyInstance, people: People, unitPrice: string, invoiceNo: string) {
  const po = await issueTermsPo(app, people, {
    unitPrice,
    paymentTerms: "after_delivery",
    purpose: "审批开关付款夹具",
    capexChoice: "expense",
  });
  assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);
  assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 200);
  const invoice = await call(app, people.finance, "POST", "/api/invoices", {
    poId: po.id,
    invoiceNo,
    invoiceType: "special",
    amount: po.amount,
    tax: "0.00",
  });
  assert.equal(invoice.status, 200, JSON.stringify(invoice.body));
  assert.equal((await call(app, people.finance, "POST", "/api/matches", { poId: po.id })).status, 200);
  const requested = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  return requested.body as { id: string; amount: string };
}

test("审批开关只有系统管理员能读能改，非法取值被拒", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    const settings = await login(app, "uc-settings");

    assert.equal((await call(app, people.finance, "GET", "/api/settings/thresholds")).status, 403);
    assert.equal(
      (
        await call(app, people.admin, "PUT", "/api/settings/thresholds", {
          policies: { GATE_PR_FINANCE: "always" },
        })
      ).status,
      403,
    );

    const read = await call(app, settings, "GET", "/api/settings/thresholds");
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.policies.GATE_PR_FINANCE, "auto");
    assert.equal(read.body.policyLabels.GATE_PR_FINANCE, "请购财务加签");
    assert.equal(read.body.gatePolicyLabels.always, "一律必须");

    const saved = await call(app, settings, "PUT", "/api/settings/thresholds", {
      policies: { GATE_PR_FINANCE: "always" },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.policies.GATE_PR_FINANCE, "always");
    // 只改开关时金额阈值保持原样
    assert.equal(saved.body.thresholds.THR_CNY_PAY, "30000.00");

    const after = await call(app, settings, "GET", "/api/settings/thresholds");
    assert.equal(after.body.policies.GATE_PR_FINANCE, "always");

    for (const value of ["sometimes", "", "ALWAYS"]) {
      const bad = await call(app, settings, "PUT", "/api/settings/thresholds", {
        policies: { GATE_PR_FINANCE: value },
      });
      assert.equal(bad.status, 400, `${value} 应被拒绝：${JSON.stringify(bad.body)}`);
      assert.equal(bad.body.error, "INVALID_POLICY");
    }

    const unknown = await call(app, settings, "PUT", "/api/settings/thresholds", {
      policies: { GATE_UNKNOWN: "auto" },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, "INVALID_POLICY_KEY");
  } finally {
    await app.close();
  }
});

test("开关一律必须时低额也走财务加签，阈值留空不报错", async () => {
  const { app } = await boot({
    thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_FIN: null, THR_CNY_CEO: null },
    policies: { ...emptyPolicies(), GATE_PR_FINANCE: "always", GATE_PR_CEO: "skip" },
  });
  try {
    const people = await loginActors(app);
    const pr = await createSubmitted(app, people.applicant, { qty: 1, estUnitPrice: "200.00" });

    const approved = await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "dept_approved");
    assert.equal(approved.body.financeGate, "required");
    assert.equal(approved.body.ceoGate, "skipped");

    const finance = await call(app, people.finance, "POST", `/api/pr/${pr.id}/finance-approve`);
    assert.equal(finance.status, 200, JSON.stringify(finance.body));
    assert.equal(finance.body.status, "sourcing");
    assert.equal(finance.body.rfqRequired, false);
  } finally {
    await app.close();
  }
});

test("开关一律跳过时不读金额阈值，直接进比价并允许免比价", async () => {
  const { app, handle } = await boot({
    thresholds: {
      ...FIXTURE_THRESHOLDS,
      THR_CNY_FIN: null,
      THR_CNY_CEO: null,
      THR_CNY_RFQ: null,
    },
    policies: {
      ...emptyPolicies(),
      GATE_PR_FINANCE: "skip",
      GATE_PR_CEO: "skip",
      GATE_RFQ: "skip",
    },
  });
  try {
    const people = await loginActors(app);
    const pr = await createSubmitted(app, people.applicant, { qty: 1, estUnitPrice: "5000.00" });

    // 三个自动关卡都关了，元数据不应再提示矩阵缺失
    const meta = await call(app, people.applicant, "GET", "/api/meta");
    assert.equal(meta.body.thresholdReady.CNY, true);
    assert.equal(meta.body.policies.GATE_RFQ, "skip");

    const approved = await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "sourcing");
    assert.equal(approved.body.financeGate, "skipped");
    assert.equal(approved.body.ceoGate, "skipped");
    assert.equal(approved.body.rfqRequired, false);
    assert.equal(approved.body.rfqWaiverKind, "policy_skip");

    const skips = auditsOf(handle, "PR", pr.id).filter((row) => row.skipped);
    assert.ok(skips.some((row) => row.skippedReason === "policy_skip"), JSON.stringify(skips));

    const waived = await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq-waive`, {
      reasonCode: "POLICY_SKIP",
    });
    assert.equal(waived.status, 200, JSON.stringify(waived.body));
    assert.equal(waived.body.status, "ready_for_po");
  } finally {
    await app.close();
  }
});

test("付款总经理开关一律必须时，阈值留空也要总经理批", async () => {
  const { app } = await boot({
    thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_PAY: null, THR_CNY_CAPEX: "100000.00" },
    policies: { ...emptyPolicies(), GATE_PAY_CEO: "always" },
  });
  try {
    const people = await loginActors(app);
    const payment = await readyPayment(app, people, "40000.00", "INV-GATE-PAY");

    const finance = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-approve`);
    assert.equal(finance.status, 200, JSON.stringify(finance.body));
    assert.equal(finance.body.status, "finance_approved");
    assert.equal(finance.body.ceoGate, "required");

    const ceo = await call(app, people.ceo, "POST", `/api/payments/${payment.id}/ceo-approve`);
    assert.equal(ceo.status, 200, JSON.stringify(ceo.body));
    assert.equal(ceo.body.status, "ceo_approved");

    const paid = await call(app, people.cashier, "POST", `/api/payments/${payment.id}/pay`, {
      bankRef: "BANK-GATE-PAY",
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("事前加签开关一律跳过时，超额事前直接批准、报销只审票到待付款", async () => {
  const { app } = await boot({
    thresholds: {
      ...FIXTURE_THRESHOLDS,
      THR_CNY_REIM: null,
      THR_CNY_REIM_CEO: null,
    },
    policies: { ...emptyPolicies(), GATE_REIM_COSIGN: "skip", GATE_REIM_CEO: "skip" },
  });
  try {
    const people = await loginActors(app);
    const pre = await approvedPre(app, people, "15000.00");
    const expense = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.id,
      purpose: "超额报销开关",
      amount: "12000.00",
      invoiceNos: ["EXP-GATE-1"],
      employeeAccount: "62220002",
      capexChoice: "expense",
    });
    assert.equal(expense.status, 200, JSON.stringify(expense.body));
    assert.equal((await call(app, people.applicant, "POST", `/api/exp/${expense.body.id}/submit`)).status, 200);
    assert.equal((await call(app, people.dept, "POST", `/api/exp/${expense.body.id}/dept-approve`)).status, 200);

    const checked = await call(app, people.finance, "POST", `/api/exp/${expense.body.id}/ticket-check`);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal(checked.body.status, "payment_approved");
    assert.equal(checked.body.ceoGate, "skipped");

    const paid = await call(app, people.cashier, "POST", `/api/exp/${expense.body.id}/pay`, {
      bankRef: "EXP-GATE-BANK",
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
  } finally {
    await app.close();
  }
});

test("设置文件保存金额与开关，旧扁平格式仍可读，坏开关直接报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "kemi-policies-"));
  const path = join(dir, "settings.json");
  assert.deepEqual(readSettingsState(path), { thresholds: {}, policies: {} });

  writeSettingsState(path, {
    thresholds: { ...emptyThresholds(), THR_CNY_PAY: "30000.00" },
    policies: { ...emptyPolicies(), GATE_PR_FINANCE: "always", GATE_RFQ: "skip" },
  });
  const saved = readSettingsState(path);
  assert.equal(saved.thresholds.THR_CNY_PAY, "30000.00");
  assert.equal(saved.policies.GATE_PR_FINANCE, "always");
  assert.equal(saved.policies.GATE_RFQ, "skip");

  const merged = mergePolicies(emptyPolicies(), saved.policies);
  assert.equal(merged.GATE_PR_FINANCE, "always");
  assert.equal(merged.GATE_PR_CEO, "auto");

  // v1 扁平文件：只当阈值读，开关全部按默认 auto
  writeFileSync(path, JSON.stringify({ THR_HKD_REIM: "9000.00" }), "utf8");
  const legacy = readSettingsState(path);
  assert.equal(legacy.thresholds.THR_HKD_REIM, "9000.00");
  assert.deepEqual(legacy.policies, {});

  writeFileSync(path, JSON.stringify({ policies: { GATE_PR_FINANCE: "maybe" } }), "utf8");
  assert.throws(() => readSettingsState(path), /只能是 auto \/ always \/ skip/);

  writeFileSync(path, JSON.stringify({ policies: ["auto"] }), "utf8");
  assert.throws(() => readSettingsState(path), /policies 必须是对象/);
});
