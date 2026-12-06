import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("登录后不拦在选路径：默认公司采购，顶部用路径开关切换", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;

    // 不再有登录第一步的路径选择卡
    assert.equal(html.includes('id="path-chooser"'), false);
    assert.equal(html.includes("第一步 · 选择办理路径"), false);
    assert.match(html, /id="login-gate"/);
    assert.match(html, /要新建就点「＋ 发起请购」，下一步选公司采购或员工垫付/);

    // 工作区默认就在，路径开关在公司采购
    assert.match(html, /id="path-workspace"[^>]*hidden/);
    assert.match(html, /if \(loggedIn && !selectedPath\) selectedPath = "company";/);
    assert.match(html, /id="choose-company"/);
    assert.match(html, /id="choose-reimburse"/);
    assert.match(html, /aria-label="查看哪条路径的单据"/);
    assert.match(html, /btn\.classList\.toggle\("selected", on\);/);
    assert.match(html, /btn\.setAttribute\("aria-pressed", String\(on\)\);/);

    // 单据仍按路径过滤
    assert.match(html, /selectedPath === "company" \? workspace\.prs : \[\]/);
    assert.match(html, /selectedPath === "reimburse" \? \(workspace\.pres \|\| \[\]\) : \[\]/);
    assert.match(html, /selectedPath === "reimburse" \? \(workspace\.expenses \|\| \[\]\) : \[\]/);
    assert.match(html, /\/auth\/dev-login/);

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
