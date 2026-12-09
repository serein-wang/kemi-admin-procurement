import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { boot, call, loginActors } from "./helpers.js";

/**
 * 流程图上的环节编号（①-8b、②-7 …）只是给讨论稿对表用的标记，不能出现在用户看到的文字里。
 * 用户看到的应该是这一步在做什么（「处理选项（二选一）」「财务加签」），而不是节点编号。
 */

const MARKER = /[①②][-－](?:P|E)?\d+/u;

/** 去掉块注释与行注释，只看真正会显示的代码与字符串。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");
}

async function readSource(relative: string): Promise<string> {
  return readFile(new URL(relative, import.meta.url), "utf8");
}

function markersIn(text: string): string[] {
  return (text.match(new RegExp(MARKER, "gu")) || []).slice(0, 10);
}

test("页面与审批意见里都不出现流程图编号", async () => {
  const web = stripComments(await readSource("../src/web/index.html"));
  assert.deepEqual(markersIn(web), [], "页面文案里还有环节编号");

  const service = stripComments(await readSource("../src/procurement/service.ts"));
  assert.deepEqual(markersIn(service), [], "审计意见/报错文案里还有环节编号");

  for (const file of ["../src/domain/policies.ts", "../src/domain/thresholds.ts"]) {
    const source = stripComments(await readSource(file));
    assert.deepEqual(markersIn(source), [], file + " 的标签里还有环节编号");
  }
});

test("三单匹配保留 ①②③ 只用于「三张单据」的顺序编号", async () => {
  const web = await readSource("../src/web/index.html");
  // ①② 只允许出现在三单匹配的列标题与历史数据清洗里
  assert.match(web, /item\("①", "采购单"/);
  assert.match(web, /text\.replace\(\/\^\[①②\]/);
});

test("待办环节名给的是这一步在做什么，不是节点编号", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    for (const who of [people.applicant, people.dept, people.finance, people.ceo, people.admin, people.cashier]) {
      const res = await call(app, who, "GET", "/api/todos");
      assert.equal(res.status, 200);
      for (const row of res.body.todos as Array<{ step?: string; actionLabel?: string }>) {
        assert.equal(MARKER.test(row.step || ""), false, "待办环节名带编号：" + row.step);
        assert.equal(MARKER.test(row.actionLabel || ""), false, "待办按钮带编号：" + row.actionLabel);
      }
    }
  } finally {
    await app.close();
  }
});
