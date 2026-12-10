import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

interface El {
  tag: string;
  className: string;
  textContent: string;
  dataset: Record<string, string>;
  children: El[];
  append: (...nodes: El[]) => void;
}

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

function installDocument(): () => void {
  const previous = (globalThis as { document?: unknown }).document;
  function ElNode(this: El, tag: string) {
    this.tag = tag;
    this.className = "";
    this.textContent = "";
    this.dataset = {};
    this.children = [];
    this.append = (...nodes: El[]) => {
      for (const node of nodes) this.children.push(node);
    };
  }
  (globalThis as { document?: unknown }).document = {
    createElement(tag: string) {
      return new (ElNode as unknown as new (tag: string) => El)(tag);
    },
  };
  return () => {
    (globalThis as { document?: unknown }).document = previous;
  };
}

function flatText(el: El): string {
  return [el.textContent, ...el.children.map(flatText)].filter(Boolean).join("\n");
}

type Panel = (report: Record<string, unknown>) => El;

function loadPanel(html: string): Panel {
  const source = ["shortMoment", "statusLabel", "money", "moneyText", "renderOverduePanel"]
    .map((name) => extractFn(html, name))
    .join("\n");
  return new Function(`${source}\nreturn renderOverduePanel;`)() as Panel;
}

test("①-E1 超期清单面板：空清单写清阈值与口径，不留白", async () => {
  const { app } = await boot();
  const restore = installDocument();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const panel = loadPanel(String(page.body));
    const empty = panel({ overdueDays: 30, asOf: "2026-12-06T07:26:40.307Z", items: [], flagged: [] });
    const text = flatText(empty);
    assert.match(text, /超期清单 · 阈值 30 天 · 超期 0 张/);
    assert.match(text, /扫描时间 2026-12-06 07:26/);
    assert.match(text, /口径：已付款超过 30 天仍未验收/);
    assert.match(text, /没有超期预付。已付款且超过 30 天未验收的预付单会列在这里。/);
    assert.equal(empty.dataset.panel, "overdue");
  } finally {
    restore();
    await app.close();
  }
});

test("①-E1 超期清单面板：每张单列出单号、金额、已付天数、采购单与标记", async () => {
  const { app } = await boot();
  const restore = installDocument();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const panel = loadPanel(String(page.body));
    const filled = panel({
      overdueDays: 30,
      asOf: "2026-12-06T07:26:40.307Z",
      flagged: ["PPY-0001"],
      items: [
        {
          prepayId: "PPY-0001",
          docNo: "PPY-0001",
          poId: "PO-0009",
          companyCode: "SZ",
          currency: "CNY",
          amount: "400.00",
          paidAt: "2026-10-01T02:00:00.000Z",
          ageDays: 66,
          overdueDays: 30,
          status: "overdue_flagged",
          flagged: true,
        },
        {
          prepayId: "PPY-0002",
          docNo: "PPY-0002",
          poId: "PO-0012",
          companyCode: "SZ",
          currency: "CNY",
          amount: "1200.00",
          paidAt: "2026-11-01T02:00:00.000Z",
          ageDays: 35,
          overdueDays: 30,
          status: "paid",
          flagged: false,
        },
      ],
    });
    const text = flatText(filled);
    assert.match(text, /超期清单 · 阈值 30 天 · 超期 2 张/);
    assert.match(text, /本次新标记 1 张/);
    assert.match(text, /PPY-0001 · 400.00 CNY · 已付 66 天（阈值 30 天）/);
    assert.match(text, /采购单 PO-0009 · 付款日 2026-10-01 · 状态 已超期 · 本次已标记超期/);
    assert.match(text, /PPY-0002 · 1,200.00 CNY · 已付 35 天（阈值 30 天）/);
    assert.match(text, /采购单 PO-0012 · 付款日 2026-11-01 · 状态 已付款/);
    assert.doesNotMatch(text, /PPY-0002[\s\S]*本次已标记超期/);
    const list = filled.children.find((child) => child.className === "overdue-list");
    assert.ok(list, "超期清单要有 .overdue-list");
    assert.equal(list?.children.length, 2);
    assert.equal(list?.children[0].dataset.prepay, "PPY-0001");
  } finally {
    restore();
    await app.close();
  }
});

test("①-E1 按钮点下去把扫描结果留在页面上，并给出摘要提示", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 扫描结果存进页面状态，刷新后仍在
    assert.match(html, /let overdueReport = null;/);
    assert.match(html, /overdueReport = report;/);
    assert.match(html, /if \(overdueReport\) wrap\.append\(renderOverduePanel\(overdueReport\)\);/);

    // 按钮带说明，点完给摘要，不再是笼统的「已完成」
    assert.match(html, /运行超期清单/);
    assert.match(html, /扫描已付款超过约定天数仍未验收的预付单/);
    assert.match(html, /"超期清单：阈值 " \+ report\.overdueDays \+ " 天，超期 " \+ report\.items\.length/);
    assert.match(html, /await refresh\(\);\s*\n\s*return;/);

    // 阈值没配置时给可操作的提示，而不是一句占位符报错
    assert.match(html, /PREPAY_OVERDUE_DAYS/);
    assert.match(html, /超期天数阈值/);
  } finally {
    await app.close();
  }
});
