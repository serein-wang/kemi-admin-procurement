import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("发起请购是两段：先选 1 公司采购 / 2 员工垫付，再出对应表单", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 收起态：左列不占版面，单据区单列铺满
    assert.match(html, /<section id="create-col" hidden>/);
    assert.match(html, /<div class="grid" id="work-grid">/);
    assert.match(html, /\.grid\.single \{ grid-template-columns: minmax\(0, 1fr\); \}/);

    // 入口只有一个「＋ 发起请购」
    assert.match(html, /<button type="button" id="open-create">＋ 发起请购<\/button>/);
    assert.equal(html.includes('id="open-pr-create"'), false);
    assert.equal(html.includes('id="open-pre-create"'), false);
    assert.match(html, /document\.querySelector\("#open-create"\)\.addEventListener\("click", \(\) => \{\s*\n\s*createStep = "choose";/);

    // 下一步：两个编号选项
    assert.match(html, /<div class="card" id="create-choose-card" hidden>/);
    assert.match(html, /发起请购 · 下一步/);
    assert.match(html, /<span class="path-kicker">1<\/span>\s*\n\s*<span class="path-title">公司采购<\/span>/);
    assert.match(html, /<span class="path-kicker">2<\/span>\s*\n\s*<span class="path-title">员工垫付<\/span>/);
    assert.match(html, /data-create="company"/);
    assert.match(html, /data-create="reimburse"/);
    assert.match(html, /<button type="button" id="create-cancel" class="ghost">取消<\/button>/);

    // 选了类型才出对应表单，并把路径切过去
    assert.match(html, /let createStep = null;/);
    assert.match(html, /const open = createStep !== null;/);
    assert.match(html, /chooseCard\.hidden = createStep !== "choose";/);
    assert.match(html, /prCard\.hidden = createStep !== "form" \|\| selectedPath !== "company";/);
    assert.match(html, /preCard\.hidden = createStep !== "form" \|\| selectedPath !== "reimburse";/);
    assert.match(html, /selectedPath = path;\s*\n\s*rememberPath\(path\);\s*\n\s*createStep = "form";/);

    // 展开时隐藏入口按钮；点开自动滚到面板并聚焦第一个输入框
    assert.match(html, /openBtn\.hidden = open;/);
    assert.match(html, /card\.scrollIntoView\(\{ behavior: "smooth", block: "start" \}\);/);
    assert.match(html, /const first = card\.querySelector\("input, select, textarea"\);/);

    // 两个表单都能收起，取消也能关掉下一步面板
    assert.match(html, /<button type="button" id="close-pr-create" class="ghost">收起<\/button>/);
    assert.match(html, /<button type="button" id="close-pre-create" class="ghost">收起<\/button>/);
    assert.match(html, /for \(const closeId of \["#close-pr-create", "#close-pre-create"\]\)/);

    // 建完就收起
    assert.match(html, /createStep = null;\s*\n\s*applyCreateState\(\);\s*\n\s*notice\("ok", "已创建 " \+ created\.docNo \+ "，表单已收起/);

    // 切路径也会收起新建面板
    assert.match(html, /closeEdit\(\);\s*\n\s*createStep = null;\s*\n\s*rememberPath\("company"\);/);
    assert.match(html, /closeEdit\(\);\s*\n\s*createStep = null;\s*\n\s*rememberPath\("reimburse"\);/);
  } finally {
    await app.close();
  }
});
