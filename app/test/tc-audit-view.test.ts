import assert from "node:assert/strict";
import test from "node:test";
import { boot, call, createSubmitted, login } from "./helpers.js";

test("审计是独立页：采购办理页不再铺审计，审计卡片只在审计页里", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    const workStart = html.indexOf('<div id="view-work">');
    const auditStart = html.indexOf('<div id="view-audit"');
    const warehouseStart = html.indexOf('<div id="view-warehouse"');
    assert.ok(workStart > 0 && auditStart > workStart && warehouseStart > auditStart);

    // 办理页里没有审计卡片，也没有审计查询入口
    const workView = html.slice(workStart, auditStart);
    assert.equal(workView.includes('id="audit-query"'), false);
    assert.equal(workView.includes("<h2>审计</h2>"), false);

    // 审计页独立，含查询表单
    const auditView = html.slice(auditStart, warehouseStart);
    assert.match(auditView, /id="audit-query"/);
    assert.match(auditView, /审计查询/);
    assert.match(auditView, /审计角色 \/ 管理员/);
    assert.match(auditView, /id="audits"/);
  } finally {
    await app.close();
  }
});

test("审计页只对 audit / admin / settings 开放，其余角色看不到入口", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 导航里有一个默认隐藏的审计页签
    assert.match(html, /<button type="button" data-view="audit" hidden>审计<\/button>/);
    // 角色判定写在一处
    assert.match(html, /function canViewAudit\(\) \{/);
    assert.match(html, /return hasRole\("audit"\) \|\| hasRole\("admin"\) \|\| hasRole\("settings"\);/);
    assert.match(html, /if \(auditTab\) auditTab\.hidden = !auditOk;/);
    // 无权限时不能停在审计页
    assert.match(html, /if \(currentView === "audit" && !auditOk\) currentView = "work";/);
    assert.match(html, /document\.querySelector\("#view-audit"\)\.hidden = currentView !== "audit";/);
  } finally {
    await app.close();
  }
});

test("audit 是独立角色，能登录并查单据流转，但不参与审批", async () => {
  const { app, handle } = await boot();
  try {
    const meta = await app.inject({ method: "GET", url: "/api/meta" });
    assert.equal(meta.statusCode, 200);
    const metaBody = meta.json() as { demoUsers: Array<{ ucUserId: string; roles: string[] }> };
    const auditUser = metaBody.demoUsers.find(
      (row) => row.ucUserId === "uc-audit",
    );
    assert.ok(auditUser, "本地走查要有审计账号");
    assert.deepEqual(auditUser?.roles, ["audit"]);

    const auditor = await login(app, "uc-audit");
    assert.deepEqual(auditor.user.roles, ["audit"]);
    const me = await call(app, auditor, "GET", "/auth/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.user.roles, ["audit"]);

    // 只读：审计角色没有任何审批/办理权限
    const applicant = await login(app, "uc-applicant");
    const pr = await createSubmitted(app, applicant);
    assert.ok(handle.store.prs.get(pr.id));
    const denied = await call(app, auditor, "POST", `/api/pr/${pr.id}/dept-approve`);
    assert.equal(denied.status, 403);

    // 能查流转
    const audit = await call(app, auditor, "GET", `/api/audit?docNo=${encodeURIComponent(pr.id)}`);
    assert.equal(audit.status, 200);
    assert.equal(audit.body.docNo, pr.id);
  } finally {
    await app.close();
  }
});
