import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("①-1 新建请购默认收起，点「＋ 发起请购」才展开", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 表单列默认隐藏，单据区单列铺满
    assert.match(html, /<section id="create-col" hidden>/);
    assert.match(html, /<div class="grid" id="work-grid">/);
    assert.match(html, /\.grid\.single \{ grid-template-columns: minmax\(0, 1fr\); \}/);

    // 入口按钮默认隐藏，按路径露出
    assert.match(html, /<button type="button" id="open-pr-create" hidden>＋ 发起请购<\/button>/);
    assert.match(html, /<button type="button" id="open-pre-create" hidden>＋ 发起事前申请<\/button>/);
    assert.match(html, /openPr\.hidden = !onCompany \|\| open;/);
    assert.match(html, /openPre\.hidden = !onReimburse \|\| open;/);

    // 展开逻辑：只有点了发起、且在对应路径上才出现
    assert.match(html, /let createOpen = false;/);
    assert.match(html, /const open = createOpen && \(onCompany \|\| onReimburse\);/);
    assert.match(html, /prCard\.hidden = !open \|\| !onCompany;/);
    assert.match(html, /preCard\.hidden = !open \|\| !onReimburse;/);

    // 点开时滚到表单并聚焦第一个输入框；两个表单都能收起
    assert.match(html, /createOpen = true;\s*\n\s*applyCreateState\(\);\s*\n\s*const card = document\.querySelector\(cardId\);/);
    assert.match(html, /card\.scrollIntoView\(\{ behavior: "smooth", block: "start" \}\);/);
    assert.match(html, /<button type="button" id="close-pr-create" class="ghost">收起<\/button>/);
    assert.match(html, /<button type="button" id="close-pre-create" class="ghost">收起<\/button>/);

    // 建完就收起，避免表单一直占版面
    assert.match(html, /createOpen = false;\s*\n\s*applyCreateState\(\);\s*\n\s*notice\("ok", "已创建 " \+ created\.docNo \+ "，表单已收起/);

    // 换路径时也收起
    assert.match(html, /closeEdit\(\);\s*\n\s*createOpen = false;\s*\n\s*rememberPath\("company"\);/);
    assert.match(html, /closeEdit\(\);\s*\n\s*createOpen = false;\s*\n\s*rememberPath\("reimburse"\);/);
  } finally {
    await app.close();
  }
});
