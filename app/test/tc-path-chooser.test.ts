import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("页面没有路径开关：待办与单据一起显示，路径只在「＋ 发起申请」弹窗里选", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 不再有登录第一步的路径选择卡，也没有顶部路径开关
    assert.equal(html.includes('id="path-chooser"'), false);
    assert.equal(html.includes('id="path-switch"'), false);
    assert.equal(html.includes('id="choose-company"'), false);
    assert.equal(html.includes('id="choose-reimburse"'), false);
    assert.equal(html.includes('id="path-label"'), false);
    assert.equal(html.includes("第一步 · 选择办理路径"), false);

    // 登录后工作区直接显示，不依赖路径
    assert.match(html, /id="path-workspace"[^>]*hidden/);
    assert.match(html, /workspaceEl\.hidden = !loggedIn;/);
    assert.match(html, /id="login-gate"/);
    assert.match(html, /要新建就点「＋ 发起申请」，在弹出的下一步里选公司采购或员工垫付/);

    // 待办与单据不再按路径过滤
    assert.equal(html.includes("selectedPath === \"company\" ?"), false);
    assert.equal(html.includes("selectedPath === \"reimburse\" ?"), false);
    assert.match(html, /for \(const pr of workspace\.prs \|\| \[\]\)/);
    assert.match(html, /for \(const po of workspace\.pos \|\| \[\]\)/);
    assert.match(html, /for \(const pre of workspace\.pres \|\| \[\]\)/);
    assert.match(html, /for \(const expense of workspace\.expenses \|\| \[\]\)/);

    // 两个新建表单结构不变
    const forms = html.match(/<form id="(?:pr|pre)-form">[\s\S]*?<\/form>/g) ?? [];
    assert.equal(forms.length, 2);
    const [prForm, preForm] = forms;
    assert.match(prForm ?? "", /id="pr-form"/);
    assert.match(preForm ?? "", /id="pre-form"/);
    const itemAt = (prForm ?? "").indexOf('name="itemName"');
    const categoryAt = (prForm ?? "").indexOf('name="category"');
    assert.ok(itemAt >= 0 && categoryAt > itemAt);
    assert.match(prForm ?? "", /贴图/);
    assert.match(prForm ?? "", /name="purchaseUrl"/);
    assert.match(prForm ?? "", /币种固定为 CNY/);
  } finally {
    await app.close();
  }
});
