import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("「＋ 发起申请」弹窗选 1 公司采购 / 2 员工垫付，选完只出这一种的表单", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 收起态：左列不占版面，单据区单列铺满
    assert.match(html, /<section id="create-col" hidden>/);
    assert.match(html, /<div class="grid" id="work-grid">/);
    assert.match(html, /\.grid\.single \{ grid-template-columns: minmax\(0, 1fr\); \}/);

    // 入口只有一个「＋ 发起申请」，页面上没有别的路径入口
    assert.match(html, /<button type="button" id="open-create">＋ 发起申请<\/button>/);
    assert.equal(html.includes('id="open-pr-create"'), false);
    assert.equal(html.includes('id="open-pre-create"'), false);
    assert.equal(html.includes('id="create-choose-card"'), false);
    assert.equal(html.includes('id="choose-company"'), false);

    // 弹窗：编号 1 / 2 两个选项 + 取消
    assert.match(html, /<div id="create-modal" class="modal-backdrop" hidden>/);
    assert.match(html, /class="modal create-modal" role="dialog" aria-modal="true" aria-labelledby="create-title"/);
    assert.match(html, /<h3 id="create-title">发起申请 · 下一步<\/h3>/);
    assert.match(html, /<span class="path-kicker">1<\/span>\s*\n\s*<span class="path-title">公司采购<\/span>/);
    assert.match(html, /<span class="path-kicker">2<\/span>\s*\n\s*<span class="path-title">员工垫付<\/span>/);
    assert.match(html, /data-create="company"/);
    assert.match(html, /data-create="reimburse"/);
    assert.match(html, /<button type="button" id="create-cancel" class="ghost">取消<\/button>/);

    // 点发起开弹窗；点选项关弹窗、只展开对应表单
    assert.match(html, /document\.querySelector\("#open-create"\)\.addEventListener\("click", openCreateModal\);/);
    assert.match(html, /function openCreateModal\(\)/);
    assert.match(html, /createModal\.hidden = false;\s*\n\s*createModal\.style\.display = "grid";/);
    assert.match(html, /function closeCreateModal\(\)/);
    assert.match(html, /closeCreateModal\(\);\s*\n\s*\/\/ 路径只决定展开哪张表单/);
    assert.match(html, /rememberPath\(path\);\s*\n\s*createStep = "form";/);
    assert.match(html, /document\.querySelector\("#create-cancel"\)\.addEventListener\("click", closeCreateModal\);/);
    assert.match(html, /if \(event\.key === "Escape" && createModal && !createModal\.hidden\) closeCreateModal\(\);/);
    assert.match(html, /if \(event\.target === createModal\) closeCreateModal\(\);/);

    // 表单显隐：同一时刻最多一张
    assert.match(html, /let createStep = null;/);
    assert.match(html, /const open = createStep !== null;/);
    assert.match(html, /col\.hidden = !open;/);
    assert.match(html, /prCard\.hidden = createStep !== "form" \|\| selectedPath !== "company";/);
    assert.match(html, /preCard\.hidden = createStep !== "form" \|\| selectedPath !== "reimburse";/);
    assert.match(html, /openBtn\.hidden = open;/);

    // 两个表单都能收起；建完也收起
    assert.match(html, /<button type="button" id="close-pr-create" class="ghost">收起<\/button>/);
    assert.match(html, /<button type="button" id="close-pre-create" class="ghost">收起<\/button>/);
    assert.match(html, /createStep = null;\s*\n\s*applyCreateState\(\);\s*\n\s*notice\("ok", "已创建 " \+ created\.docNo \+ "，表单已收起/);
  } finally {
    await app.close();
  }
});
