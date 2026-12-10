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

test("金额按会计标准分段：千分位 + 两位小数，占位与非数字原样返回", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = String(page.body);
    const { money, moneyText } = loadMoney(html);

    // 页面上的金额都用这个函数格式化
    assert.match(html, /function money\(value\)/);
    assert.ok(html.includes('replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",")'), "千分位正则");

    // 千分位：整千、百万、小数
    assert.equal(money("900"), "900.00");
    assert.equal(money("1500"), "1,500.00");
    assert.equal(money("2000.00"), "2,000.00");
    assert.equal(money("1200.5"), "1,200.50");
    assert.equal(money("1234567.891"), "1,234,567.89");
    assert.equal(money(1234.5), "1,234.50");

    // 负数、零、进位
    assert.equal(money("-9876.5"), "-9,876.50");
    assert.equal(money("0"), "0.00");
    assert.equal(money("0.005"), "0.01");

    // 占位与空值不留破折号错误，也不报错
    assert.equal(money(""), "");
    assert.equal(money(null), "");
    assert.equal(money(undefined), "");
    assert.equal(money("待填"), "待填");
    assert.equal(money("—"), "—");

    // 币种跟在数字后面，空金额仍然显示占位
    assert.equal(moneyText("2900.00", "CNY"), "2,900.00 CNY");
    assert.equal(moneyText("90", "HKD"), "90.00 HKD");
    assert.equal(moneyText("", "CNY"), "—");
    assert.equal(moneyText(null, "CNY"), "—");
    assert.equal(moneyText("80.00", null), "80.00");
  } finally {
    await app.close();
  }
});
