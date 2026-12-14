import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

function extractFn(html: string, name: string): string {
  const marker = `function ${name}(`;
  const start = html.indexOf(marker);
  assert.ok(start >= 0, name);
  const open = html.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < html.length; i += 1) {
    const ch = html[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > open, name);
  return html.slice(start, end + 1);
}

test("预估单价等金额输入框按千分位显示，聚焦回到纯数字", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = String(page.body);

    // 输入框标记 + 聚焦去逗号 / 失焦补千分位
    assert.match(html, /function moneyInput\(el\) \{/);
    assert.match(html, /el\.dataset\.money = "1";/);
    assert.match(html, /document\.addEventListener\("focusin", \(event\) => \{/);
    assert.match(html, /document\.addEventListener\("focusout", \(event\) => \{/);

    // 发起申请：预估单价框显示 1,500，提交前去掉逗号
    assert.match(html, /<input name="estUnitPrice" value="1,500" inputmode="decimal" data-money="1" required \/>/);
    assert.match(html, /estUnitPrice: plainMoney\(form\.get\("estUnitPrice"\)\)/);

    // 请购/事前的预估单价、报销新建与编辑的发票金额都走 money 输入框
    assert.equal(
      (html.match(/textControl\(line\.estUnitPrice[^\n]*money: true/g) || []).length,
      4,
      "请购/事前单价与报销发票金额共 4 处都要 money: true",
    );
    assert.match(html, /appendField\(fields, "预付金额", textControl\(doc\.amount, \{ field: "amount", required: true, money: true \}\)\);/);

    // 单据卡里的预付金额、发票金额输入框
    assert.match(html, /moneyInput\(amount\);/);
    // 比价单价
    assert.match(html, /moneyInput\(fieldInput\("rfq-price-" \+ index \+ "-" \+ lineIndex, pr\.id, "单价", vendor\.price\[lineIndex\]\)\)/);
    assert.match(html, /vendor\.price\[lineIndex\] = plainMoney\(price\.value\);/);
    assert.match(html, /const price = Number\(plainMoney\(row\.price\.value\)\);/);
    // 设置里的金额阈值
    assert.match(html, /moneyInput\(input\);\s*\n\s*wrap\.append\(lab, code, input\);/);

    // 读值一律去逗号：fieldValue / editValue / 行同步 / 报文
    assert.match(html, /return el\.dataset\.money === "1" \? plainMoney\(el\.value\) : el\.value;/);
    assert.match(html, /return node\.dataset\.money === "1" \? plainMoney\(node\.value\) : node\.value;/);
    assert.equal(html.includes('line.estUnitPrice = plainMoney(read("estUnitPrice"));'), true);
    assert.equal(html.includes('line.estUnitPrice = plainMoney(block.querySelector("[data-field=estUnitPrice]").value);'), true);
    assert.equal(html.includes("estUnitPrice: String(line.estUnitPrice)"), false);
    assert.match(html, /const amount = plainMoney\(editValue\("amount"\)\);/);
    assert.match(html, /const text = plainMoney\(input\.value\);/);
  } finally {
    await app.close();
  }
});

test("plainMoney 只去分隔符，不动数字本身", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    const plainMoney = new Function(`${extractFn(html, "plainMoney")}\nreturn plainMoney;`)() as (v: unknown) => string;
    assert.equal(plainMoney("55,555,556"), "55555556");
    assert.equal(plainMoney("1,234.50"), "1234.50");
    assert.equal(plainMoney(" 12,800 "), "12800");
    assert.equal(plainMoney("900"), "900");
    assert.equal(plainMoney(""), "");
    assert.equal(plainMoney(null), "");
  } finally {
    await app.close();
  }
});
