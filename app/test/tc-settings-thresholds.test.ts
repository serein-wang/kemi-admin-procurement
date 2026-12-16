import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FIXTURE_THRESHOLDS,
  auditsOf,
  boot,
  call,
  issueTermsPo,
  login,
  loginActors,
} from "./helpers.js";
import {
  mergeThresholds,
  readSettingsFile,
  writeSettingsFile,
} from "../src/store/settings-file.js";
import { emptyThresholds } from "../src/domain/thresholds.js";

const THRESHOLDS_OVERRIDE = { thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_CAPEX: "100000.00" } };

async function readyPayment(
  app: Awaited<ReturnType<typeof boot>>["app"],
  people: Awaited<ReturnType<typeof loginActors>>,
  unitPrice: string,
  invoiceNo: string,
) {
  const po = await issueTermsPo(app, people, { unitPrice, paymentTerms: "after_delivery" });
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

test("限额设置只有系统管理员能读能改", async () => {
  const { app } = await boot(THRESHOLDS_OVERRIDE);
  try {
    const people = await loginActors(app);
    const settings = await login(app, "uc-settings");

    assert.equal((await call(app, people.finance, "GET", "/api/settings/thresholds")).status, 403);
    assert.equal(
      (
        await call(app, people.admin, "PUT", "/api/settings/thresholds", {
          values: { THR_CNY_PAY: "50000.00" },
        })
      ).status,
      403,
    );
    assert.equal((await call(app, people.dept, "GET", "/api/settings/thresholds")).status, 403);

    const read = await call(app, settings, "GET", "/api/settings/thresholds");
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.thresholds.THR_CNY_PAY, "30000.00");
    assert.equal(read.body.labels.THR_CNY_PAY, "付款总经理档");
  } finally {
    await app.close();
  }
});

test("管理员改限额立即生效，清空后该步审批被拒", async () => {
  const { app, handle } = await boot(THRESHOLDS_OVERRIDE);
  try {
    const people = await loginActors(app);
    const settings = await login(app, "uc-settings");

    const raised = await call(app, settings, "PUT", "/api/settings/thresholds", {
      values: { THR_CNY_PAY: "50000.00" },
    });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal(raised.body.thresholds.THR_CNY_PAY, "50000.00");

    const meta = await call(app, settings, "GET", "/api/meta");
    assert.equal(meta.body.matrices.SZ.configured.payCeo, true);

    const payment = await readyPayment(app, people, "40000.00", "INV-SET-1");
    const approved = await call(app, people.finance, "POST", `/api/payments/${payment.id}/finance-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.ceoGate, "skipped");

    const cleared = await call(app, settings, "PUT", "/api/settings/thresholds", {
      values: { THR_CNY_PAY: null },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.thresholds.THR_CNY_PAY, null);

    const second = await readyPayment(app, people, "40000.00", "INV-SET-2");
    const blocked = await call(app, people.finance, "POST", `/api/payments/${second.id}/finance-approve`);
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.error, "THRESHOLD_NOT_CONFIGURED");
    assert.equal(handle.store.payments.get(second.id)?.status, "submitted");

    const changes = auditsOf(handle, "SETTING", "THR_CNY_PAY");
    assert.equal(changes.length, 2);
    assert.match(changes[0].comment, /30000\.00 → 50000\.00/);
    assert.match(changes[1].comment, /50000\.00 → 未配置/);
  } finally {
    await app.close();
  }
});

test("限额设置拒绝未知 key 和非法金额", async () => {
  const { app } = await boot(THRESHOLDS_OVERRIDE);
  try {
    const settings = await login(app, "uc-settings");
    const unknown = await call(app, settings, "PUT", "/api/settings/thresholds", {
      values: { THR_CNY_UNKNOWN: "1.00" },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, "INVALID_THRESHOLD_KEY");

    for (const value of ["abc", "-1", "0", "1.234"]) {
      const bad = await call(app, settings, "PUT", "/api/settings/thresholds", {
        values: { THR_CNY_PAY: value },
      });
      assert.equal(bad.status, 400, `${value} 应被拒绝：${JSON.stringify(bad.body)}`);
    }

    const notObject = await call(app, settings, "PUT", "/api/settings/thresholds", { values: [] });
    assert.equal(notObject.status, 400);
  } finally {
    await app.close();
  }
});

test("设置文件按非空值落盘，读回可覆盖 .env，坏文件直接报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "kemi-settings-"));
  const path = join(dir, "settings.json");
  assert.deepEqual(readSettingsFile(path), {});

  const config = { ...emptyThresholds(), THR_CNY_PAY: "30000.00", THR_HKD_REIM_CEO: "9000.00" };
  writeSettingsFile(path, config);
  const overrides = readSettingsFile(path);
  assert.deepEqual(overrides, { THR_CNY_PAY: "30000.00", THR_HKD_REIM_CEO: "9000.00" });

  const merged = mergeThresholds(emptyThresholds(), overrides);
  assert.equal(merged.THR_CNY_PAY, "30000.00");
  assert.equal(merged.THR_CNY_FIN, null);

  writeFileSync(path, "{not json", "utf8");
  assert.throws(() => readSettingsFile(path), /不是合法 JSON/);

  writeFileSync(path, JSON.stringify({ THR_CNY_PAY: "abc" }), "utf8");
  assert.throws(() => readSettingsFile(path), /不是合法金额/);
});
