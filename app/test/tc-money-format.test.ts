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

function loadMoney(html: string) {
  const source = ["money", "moneyText"].map((name) => extractFn(html, name)).join("\n");
  return new Function(`${source}\nreturn { money, moneyText };`)() as {
    money: (value: unknown) => string;
    moneyText: (value: unknown, currency?: string | null) => string;
  };
}

test("金额按千分位分节（从右往左三位一分），整元不补零，占位与非数字原样返回", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = String(page.body);
    const { money, moneyText } = loadMoney(html);

    // 页面上的金额都用这个函数格式化
    assert.match(html, /function money\(value\)/);
    assert.ok(html.includes('replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",")'), "千分位正则");

    // 从右往左三位一分：千分位、百万、十亿
    assert.equal(money("900"), "900");
    assert.equal(money("1500"), "1,500");
    assert.equal(money("12800.00"), "12,800");
    assert.equal(money("55555556"), "55,555,556");
    assert.equal(money("1234567.89"), "1,234,567.89");
    assert.equal(money(12700), "12,700");

    // 有角分才带两位小数
    assert.equal(money("1200.5"), "1,200.50");
    assert.equal(money("1234.05"), "1,234.05");
    assert.equal(money("1234567.891"), "1,234,567.89");

    // 负数、零、进位
    assert.equal(money("-9876.5"), "-9,876.50");
    assert.equal(money("0"), "0");
    assert.equal(money("0.00"), "0");
    assert.equal(money("0.005"), "0.01");

    // 占位与空值不报错
    assert.equal(money(""), "");
    assert.equal(money(null), "");
    assert.equal(money(undefined), "");
    assert.equal(money("待填"), "待填");
    assert.equal(money("—"), "—");

    // 币种跟在数字后面，空金额仍然显示占位
    assert.equal(moneyText("2900.00", "CNY"), "2,900 CNY");
    assert.equal(moneyText("12800.00", "CNY"), "12,800 CNY");
    assert.equal(moneyText("1234.50", "HKD"), "1,234.50 HKD");
    assert.equal(moneyText("", "CNY"), "—");
    assert.equal(moneyText(null, "CNY"), "—");
    assert.equal(moneyText("80.00", null), "80");
  } finally {
    await app.close();
  }
});

test("分隔符只是展示：库里存纯数字串，输入框先放原始值再格式化", async () => {
  const { app, handle } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);
    // 输入框的初值是原始数字串，随后交给 moneyInput() 做显示格式；读值再 plainMoney() 去逗号
    assert.match(html, /amount\.value = po\.amount;\s*\n\s*amount\.dataset\.field = "invoice-amount";/);
    assert.match(html, /if \(opts\.money\) moneyInput\(input\);/);
    assert.equal(html.includes('money(po.amount);'), true);
    // 服务端存的是不带逗号的金额
    const amounts = [...handle.store.prs.values()].map((pr) => pr.amount);
    for (const amount of amounts) {
      assert.equal(amount.includes(","), false, amount);
      assert.match(amount, /^\d+\.\d{2}$/);
    }
  } finally {
    await app.close();
  }
});
