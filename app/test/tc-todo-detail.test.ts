import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

interface El {
  tag: string;
  className: string;
  textContent: string;
  dataset: Record<string, string>;
  children: El[];
  href?: string;
  src?: string;
  alt?: string;
  rel?: string;
  target?: string;
  append: (...nodes: El[]) => void;
}

interface TodoRow {
  entity: string;
  id: string;
  docNo: string;
  title: string;
  amount: string;
  currency: string;
  status: string;
  applicantId: string;
  rejectReason: string | null;
  queue: string;
  step?: string;
  action?: string;
  actionLabel?: string;
  rejectAction?: string;
}

interface View {
  renderTodoCard: (row: TodoRow) => El;
  renderCompactDoc: (kind: string, doc: Record<string, unknown>) => El;
  appendPurchaseDetail: (parent: El, doc: Record<string, unknown>, notes?: string[]) => void;
  appendExpenseDetail: (parent: El, doc: Record<string, unknown>, notes?: string[]) => void;
  appendPrepayDetail: (parent: El, doc: Record<string, unknown>, po: Record<string, unknown> | null, notes?: string[]) => void;
  appendPayDetail: (parent: El, doc: Record<string, unknown>, po: Record<string, unknown> | null, notes?: string[]) => void;
  quoteDetailLines: (
    quote: { quotes: Array<{ vendorName: string; amount: string; leadTimeDays: number; selected: boolean }> } | null,
    currency: string,
  ) => Array<{ text: string; picked: boolean }>;
  setWorkspace: (value: Record<string, unknown> | null) => void;
  setMe: (value: { id: string }) => void;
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

function loadView(html: string): View {
  const names = [
    "statusLabel",
    "rejectReasonVisible",
    "appendRejectReason",
    "button",
    "quoteDetailLines",
    "prLineDetail",
    "compactDocLine",
    "renderCompactDoc",
    "blank",
    "categoryLabel",
    "workspaceDoc",
    "appendMetaLine",
    "httpUrl",
    "appendPurchaseLink",
    "validShots",
    "appendLineImages",
    "appendItemImages",
    "appendThumbGroup",
    "appendItemThumb",
    "money",
    "moneyText",
    "appendPurchaseLine",
    "appendExpenseLine",
    "expenseDetailLines",
    "docFileSize",
    "attachmentChip",
    "appendDocFiles",
    "appendPrepayFiles",
    "appendPrepayFacts",
    "liveFormalInvoice",
    "tailCalcText",
    "fillDocLines",
    "appendRichDetail",
    "appendPurchaseDetail",
    "appendExpenseDetail",
    "appendPrepayDetail",
    "appendPayDetail",
    "appendTodoDetail",
    "userName",
    "capexExplain",
    "capexChoiceLabel",
    "capexAlertNode",
    "appendCapexAlert",
    "preExpenseActions",
    "renderPreExpenseTodo",
    "renderTodoCard",
  ];
  const source = names.map((name) => extractFn(html, name)).join("\n");
  return new Function(`
    const PREFIX = "/p";
    let me = { id: "dept-user" };
    let workspace = null;
    const DOC_RENDERERS = { PR: () => null, PO: () => null, PREPAY: () => null, PAY: () => null, PRE: () => null, EXP: () => null };
    const DOC_KIND_LABEL = { contract: "合同附件", invoice: "发票附件", proforma: "形式发票附件", receipt: "银行回单" };
    ${source}
    return {
      renderTodoCard,
      quoteDetailLines,
      renderCompactDoc,
      appendPurchaseDetail,
      appendExpenseDetail,
      appendPrepayDetail,
      appendPayDetail,
      setWorkspace(value) { workspace = value; },
      setMe(value) { me = value; },
    };
  `)() as View;
}

function installDocument(): () => void {
  const previous = (globalThis as { document?: unknown }).document;
  function ElNode(this: El, tag: string) {
    this.tag = tag;
    this.className = "";
    this.textContent = "";
    this.dataset = {};
    this.children = [];
  }
  ElNode.prototype.append = function append(this: El, ...nodes: El[]) {
    for (const node of nodes) {
      if (node) this.children.push(node);
    }
  };
  Object.defineProperty(ElNode.prototype, "childElementCount", {
    get() {
      return this.children.length;
    },
  });
  (globalThis as { document?: unknown }).document = {
    createElement(tag: string) {
      return new (ElNode as unknown as new (tag: string) => El)(tag);
    },
  };
  return () => {
    (globalThis as { document?: unknown }).document = previous;
  };
}

function walk(node: El, visit: (el: El) => void) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function texts(node: El): string {
  const found: string[] = [];
  walk(node, (el) => {
    if (el.textContent) found.push(el.textContent);
  });
  return found.join("\n");
}

function tagged(node: El, tag: string): El[] {
  const found: El[] = [];
  walk(node, (el) => {
    if (el.tag === tag) found.push(el);
  });
  return found;
}

function acts(node: El): string[] {
  return tagged(node, "button").map((el) => el.dataset.act);
}

function purchaseLine(partial: Record<string, unknown> = {}) {
  return {
    itemName: "打印纸",
    spec: "A4 70g",
    purchaseUrl: "https://example.com/paper",
    qty: 2,
    estUnitPrice: "15.50",
    category: "consumable",
    images: [{ id: "IMG-7", name: "paper.png" }],
    ...partial,
  };
}

function todoRow(partial: Partial<TodoRow>): TodoRow {
  return {
    entity: "PRE",
    id: "PRE-1",
    docNo: "PRE-0013",
    title: "垫付办公耗材",
    amount: "31.00",
    currency: "CNY",
    status: "submitted",
    applicantId: "applicant",
    rejectReason: null,
    queue: "dept",
    ...partial,
  };
}

test("各路径的待办和后段办理都挂详情，动作按钮仍在", async () => {
  const { app } = await boot();
  const restore = installDocument();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    const html = page.body;
    assert.match(html, /appendTodoDetail\(block, row\)/);
    assert.match(html, /button\(row\.actionLabel \|\| "通过", row\.action, row\.id\)/);
    assert.match(html, /button\("驳回", row\.rejectAction, row\.id, "danger"\)/);
    assert.match(html, /summary\.textContent = "详情"/);
    assert.match(html, /appendPurchaseDetail\(compact, pr\)/);
    assert.match(html, /appendPurchaseDetail\(compact, pre\)/);
    assert.match(html, /appendPurchaseDetail\(block, pr, approvalDetail\(pr\)\)/);
    assert.match(html, /appendPurchaseDetail\(block, po, poDetail\)/);
    assert.match(html, /appendPrepayDetail\(compact, prepay, workspaceDoc\("PO", prepay\.poId\)\)/);
    assert.match(html, /appendPrepayDetail\(block, prepay, workspaceDoc\("PO", prepay\.poId\), prepayDetail\)/);
    assert.match(html, /appendPayDetail\(block, pay, workspaceDoc\("PO", pay\.poId\)/);
    assert.match(html, /appendExpenseDetail\(compact, expense\)/);
    assert.match(html, /appendExpenseDetail\(block, expense, expenseDetail\)/);
    assert.match(html, /button\("财务审票", "exp-ticket", expense\.id\)/);
    assert.match(html, /button\("财务驳回", "exp-ticket-reject", expense\.id, "danger"\)/);
    assert.match(html, /button\(isTail \? "出纳付尾款" : "出纳付款", "pay", pay\.id\)/);
    assert.match(html, /button\("三单匹配", "match", po\.id\)/);
    assert.match(html, /button\("提交验收", "receive", po\.id\)/);
    assert.match(html, /<option value='rejected'>验收不合格<\/option>/);
    assert.match(html, /button\(isTail \? "批准尾款" : "批准付款", "pay-approve", pay\.id\)/);
    assert.match(html, /button\("退回采购单", "po-return", po\.id, "danger"\)/);
    assert.match(html, /button\("退回比价", "pr-return-sourcing", pr\.id, "ghost"\)/);
    assert.match(html, /button\("退回申请人", "pr-return-applicant", pr\.id, "danger"\)/);
    assert.match(html, /button\("撤销去向", "po-undo-disposition", po\.id, "ghost"\)/);
    assert.match(html, /处理选项（二选一）/);
    assert.match(html, /直接进当期费用，不入库存、不跟踪实物/);
    assert.match(html, /进低值易耗品台账，领用时摊销，管实物/);
    assert.match(html, /disposition-option/);
    assert.match(html, /function renderWarehouse\(\)/);
    assert.match(html, /allWarehouse\.textContent = "全部仓库"/);
    assert.match(html, /button\("确认去向", "disposition", po\.id\)/);
    assert.match(html, /button\("领用", "inventory-issue", item\.id\)/);
    assert.match(html, /"归还 · " \+ userName\(issue\.recipientId\) \+ " " \+ issue\.qty \+ " 件"/);
    assert.match(html, /back\.dataset\.issue = issue\.id;/);
    assert.match(html, /function inventoryStatusLabel\(status\)/);
    assert.match(html, /领用记录/);
    assert.match(html, /button\("作废发票", "invoice-cancel", formalInvoice\.id, "danger"\)/);
    assert.match(html, /button\("撤销匹配", "match-reset", po\.id, "ghost"\)/);
    assert.match(html, /button\("撤回申请", "pay-withdraw", pay\.id, "ghost"\)/);
    assert.match(html, /button\("出纳退回", "pay-cashier-reject", pay\.id, "danger"\)/);
    assert.match(html, /button\("退回预付", "prepay-payment-reject", prepay\.id, "danger"\)/);
    assert.match(html, /button\("撤销记账", "prepay-accrue-undo", prepay\.id, "ghost"\)/);
    assert.match(html, /button\("撤销核销", "prepay-settle-undo", prepay\.id, "ghost"\)/);
    assert.match(html, /button\("财务驳回", "pre-cosign-reject", pre\.id, "danger"\)/);
    assert.match(html, /button\("出纳退回", "exp-pay-reject", expense\.id, "danger"\)/);
    const compactSrc = extractFn(html, "renderCompactDoc");
    assert.match(compactSrc, /处理请用上方待办/);
    assert.equal(compactSrc.includes("button("), false);
    assert.equal(compactSrc.includes("appendRejectReason"), false);
    const cardSrc = extractFn(html, "renderTodoCard");
    assert.equal(cardSrc.includes("financeGate"), false);
    assert.equal(cardSrc.includes("ceoGate"), false);

    const view = loadView(html);
    view.setWorkspace({
      pres: [{ id: "PRE-1", currency: "CNY", lines: [purchaseLine()] }],
    });
    const pre = view.renderTodoCard(todoRow({ step: "②-2 部门审批", action: "pre-dept", rejectAction: "pre-dept-reject" }));
    const preText = texts(pre);
    assert.match(preText, /PRE-0013 · 垫付办公耗材 · 31 CNY/);
    assert.match(preText, /事前 · 待审批 · ②-2 部门审批/);
    assert.match(preText, /详情/);
    assert.match(preText, /项次 1/);
    assert.match(preText, /品名 打印纸/);
    assert.match(preText, /品类 耗材/);
    assert.match(preText, /规格 A4 70g/);
    assert.match(preText, /数量 2/);
    assert.match(preText, /预估单价 15\.50 CNY/);
    assert.match(preText, /购买链接/);
    assert.equal(tagged(pre, "details").length, 1);
    assert.equal(tagged(pre, "a")[0]?.href, "https://example.com/paper");
    assert.equal(tagged(pre, "a")[0]?.target, "_blank");
    assert.equal(tagged(pre, "a")[0]?.rel, "noopener noreferrer");
    assert.equal(tagged(pre, "img")[0]?.src, "/p/api/attachments/IMG-7");
    assert.equal(tagged(pre, "img")[0]?.alt, "paper.png");
    assert.deepEqual(acts(pre), ["pre-dept", "pre-dept-reject"]);

    // ①-5：比价结果按行展开，选定的那家加粗并打勾
    assert.deepEqual(
      view.quoteDetailLines(
        {
          quotes: [
            { vendorName: "供应商甲", amount: "2900.00", leadTimeDays: 7, selected: false },
            { vendorName: "供应商乙", amount: "3000.00", leadTimeDays: 5, selected: true },
          ],
        },
        "CNY",
      ),
      [
        { text: "供应商甲 · 2,900 CNY · 交期 7 天", picked: false },
        { text: "供应商乙 · 3,000 CNY · 交期 5 天", picked: true },
      ],
    );
    assert.match(html, /比价结果 · " \+ quote.quotes.length \+ " 家 · 选定/);
    assert.match(html, /供应商 " \+ \(quotedVendor \|\| "—"\) \+ "（取自比价选定）/);

    // 办理类待办（没有一键动作）直接把单据卡片搬进待办，办完和单据一起刷新
    assert.match(html, /const DOC_RENDERERS = \{/);
    assert.match(html, /if \(!row\.action && doc && renderer\) \{/);
    assert.match(html, /inline\.dataset\.inline = "todo"/);
    assert.match(html, /inline\.insertBefore\(stepLine, inline\.firstChild\)/);
    assert.equal(tagged(pre, "button").find((el) => el.dataset.act === "pre-dept-reject")?.className, "danger");

    view.setWorkspace({
      expenses: [{
        id: "EXP-1",
        currency: "HKD",
        lines: [{
          invoiceNo: "INV-9",
          itemName: "出租车",
          spec: "夜间",
          purchaseUrl: "https://example.com/taxi",
          qty: 1,
          estUnitPrice: "90.00",
          category: "service",
          images: [{ id: "IMG-2", name: "invoice.png" }],
          itemImages: [{ id: "IMG-4", name: "receipt.png" }],
        }],
      }],
    });
    const expense = view.renderTodoCard(todoRow({
      entity: "EXP",
      id: "EXP-1",
      docNo: "EXP-0004",
      title: "夜间出租",
      amount: "90.00",
      currency: "HKD",
      action: "exp-dept",
      rejectAction: "exp-dept-reject",
    }));
    const expenseText = texts(expense);
    assert.match(expenseText, /报销 · 待审批 · 待你审批/);
    assert.match(expenseText, /发票号码 INV-9/);
    assert.match(expenseText, /品名 出租车/);
    assert.match(expenseText, /品类 服务/);
    assert.match(expenseText, /规格 夜间/);
    assert.match(expenseText, /数量 1/);
    assert.match(expenseText, /预估单价 90 HKD/);
    assert.match(expenseText, /发票附件/);
    assert.match(expenseText, /贴图/);
    assert.deepEqual(tagged(expense, "img").map((img) => img.src), [
      "/p/api/attachments/IMG-2",
      "/p/api/attachments/IMG-4",
    ]);
    assert.deepEqual(tagged(expense, "img").map((img) => img.alt), ["invoice.png", "receipt.png"]);
    assert.equal(tagged(expense, "a")[0]?.href, "https://example.com/taxi");
    assert.deepEqual(acts(expense), ["exp-dept", "exp-dept-reject"]);

    view.setWorkspace({
      prs: [{ id: "PR-1", currency: "CNY", lines: [purchaseLine({ itemName: "显示器", category: "fixed_asset", qty: 1, estUnitPrice: "1500.00" })] }],
    });
    const pr = view.renderTodoCard(todoRow({
      entity: "PR",
      id: "PR-1",
      docNo: "PR-0008",
      title: "会议室显示器",
      amount: "1500.00",
      queue: "finance",
      action: "finance-approve",
      rejectAction: "finance-reject",
    }));
    assert.match(texts(pr), /品名 显示器/);
    assert.match(texts(pr), /品类 固资/);
    assert.match(texts(pr), /数量 1/);
    assert.match(texts(pr), /预估单价 1,500 CNY/);
    assert.equal(tagged(pr, "img").length, 1);
    assert.deepEqual(acts(pr), ["finance-approve", "finance-reject"]);

    view.setWorkspace({
      prepays: [{
        id: "PP-1",
        currency: "CNY",
        poId: "PO-1",
        contractNo: "CT-9",
        ratio: "0.50",
        fullPrepay: false,
        attachments: [
          { kind: "po", ref: "PO-0008" },
          { kind: "contract", ref: "CT-9" },
          { kind: "proforma", ref: "PF-1" },
        ],
      }],
      pos: [{
        id: "PO-1",
        docNo: "PO-0008",
        currency: "CNY",
        lines: [purchaseLine({ itemName: "投影仪", category: "fixed_asset", images: [{ id: "IMG-3", name: "beam.png" }] })],
      }],
    });
    const prepay = view.renderTodoCard(todoRow({
      entity: "PREPAY",
      id: "PP-1",
      docNo: "PP-0002",
      title: "预付申请",
      amount: "40.00",
      action: "prepay-dept",
      rejectAction: "prepay-dept-reject",
    }));
    const prepayText = texts(prepay);
    assert.match(prepayText, /预付 · 待审批 · 待你审批/);
    assert.match(prepayText, /采购单 PO-0008/);
    assert.match(prepayText, /合同 CT-9/);
    assert.match(prepayText, /预付比例 0\.50/);
    assert.match(prepayText, /形式发票 PF-1/);
    assert.equal(prepayText.split("采购单 PO-0008").length - 1, 1);
    assert.equal(prepayText.split("合同 CT-9").length - 1, 1);
    assert.match(prepayText, /采购单项次/);
    assert.match(prepayText, /品名 投影仪/);
    assert.match(prepayText, /品类 固资/);
    assert.equal(tagged(prepay, "img")[0]?.src, "/p/api/attachments/IMG-3");
    assert.deepEqual(acts(prepay), ["prepay-dept", "prepay-dept-reject"]);

    view.setMe({ id: "applicant" });
    view.setWorkspace({
      pres: [{ id: "PRE-1", currency: "CNY", lines: [purchaseLine()] }],
    });
    const held = view.renderTodoCard(todoRow({
      status: "rejected",
      queue: "applicant",
      applicantId: "applicant",
      rejectReason: "规格不清",
    }));
    assert.match(texts(held), /驳回理由：规格不清/);
    assert.match(texts(held), /品名 打印纸/);
    assert.deepEqual(acts(held), ["edit", "pre-submit", "pre-cancel"]);

    view.setWorkspace(null);
    const missing = view.renderTodoCard(todoRow({ action: "pre-dept", rejectAction: "pre-dept-reject" }));
    assert.equal(tagged(missing, "details").length, 0);
    assert.deepEqual(acts(missing), ["pre-dept", "pre-dept-reject"]);

    const parent = (globalThis as { document: { createElement: (tag: string) => El } }).document.createElement("div");
    view.appendPurchaseDetail(parent, {
      currency: "CNY",
      lines: [purchaseLine({ purchaseUrl: "javascript:alert(1)", images: [] })],
    });
    assert.match(texts(parent), /购买链接 javascript:alert\(1\)/);
    assert.equal(tagged(parent, "a").length, 0);
    assert.match(texts(parent), /详情/);

    const poCard = (globalThis as { document: { createElement: (tag: string) => El } }).document.createElement("div");
    view.appendPurchaseDetail(poCard, {
      currency: "CNY",
      lines: [purchaseLine({ itemName: "白板", qty: 3, estUnitPrice: "80.00" })],
    }, ["下单 行政专员丙", "发票 INV-FORMAL"]);
    const poText = texts(poCard);
    assert.match(poText, /品名 白板/);
    assert.match(poText, /数量 3/);
    assert.match(poText, /预估单价 80 CNY/);
    assert.match(poText, /下单 行政专员丙/);
    assert.match(poText, /发票 INV-FORMAL/);
    assert.equal(acts(poCard).length, 0);

    const payCard = (globalThis as { document: { createElement: (tag: string) => El } }).document.createElement("div");
    view.appendPayDetail(payCard, { amount: "200.00", currency: "CNY" }, {
      docNo: "PO-0008",
      currency: "CNY",
      lines: [purchaseLine({ itemName: "插座", category: "low_value" })],
    }, ["记账人 财务丁"]);
    const payText = texts(payCard);
    assert.match(payText, /金额 200 CNY/);
    assert.match(payText, /采购单 PO-0008/);
    assert.match(payText, /品名 插座/);
    assert.match(payText, /品类 低值/);
    assert.match(payText, /记账人 财务丁/);
    assert.equal(acts(payCard).length, 0);

    const compact = view.renderCompactDoc("PRE", {
      id: "PRE-1",
      docNo: "PRE-0013",
      purpose: "垫付办公耗材",
      amount: "31.00",
      currency: "CNY",
      status: "submitted",
      lines: [purchaseLine()],
    });
    view.appendPurchaseDetail(compact, {
      currency: "CNY",
      lines: [purchaseLine()],
    });
    const compactText = texts(compact);
    assert.match(compactText, /处理请用上方待办/);
    assert.match(compactText, /品名 打印纸/);
    assert.match(compactText, /贴图/);
    assert.equal(tagged(compact, "img").length, 1);
    assert.equal(acts(compact).length, 0);
    assert.equal(compactText.includes("驳回理由"), false);

    const legacy = (globalThis as { document: { createElement: (tag: string) => El } }).document.createElement("div");
    view.appendExpenseDetail(legacy, { currency: "CNY", invoiceNos: ["INV-PLAIN"], lines: [] });
    assert.match(texts(legacy), /发票号码 INV-PLAIN/);
    assert.match(texts(legacy), /品名 —/);
  } finally {
    restore();
    await app.close();
  }
});

test("事前通过后申请人的待办只给摘要，点提报销才展开表格", async () => {
  const { app } = await boot();
  const restore = installDocument();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const view = loadView(page.body);
    view.setMe({ id: "applicant-1" });
    view.setWorkspace({
      pres: [{
        id: "PRE-0100",
        docNo: "PRE-0100",
        status: "approved",
        applicantId: "applicant-1",
        amount: "800.00",
        currency: "CNY",
        purpose: "垫付办公耗材",
        purchaseArrangedAt: "2026-12-18T09:00:00.000Z",
        consumedByExpenseId: null,
        lines: [{ itemName: "打印纸", qty: 2, estUnitPrice: "50.00", category: "consumable" }],
      }],
    });
    const card = view.renderTodoCard({
      entity: "PRE",
      id: "PRE-0100",
      docNo: "PRE-0100",
      title: "垫付办公耗材",
      amount: "800.00",
      currency: "CNY",
      status: "approved",
      applicantId: "applicant-1",
      rejectReason: null,
      queue: "applicant",
      step: "提报销（事前已批准）",
    });
    assert.deepEqual(acts(card), ["exp-create-toggle", "pre-cancel"]);
    const text = texts(card);
    assert.match(text, /PRE-0100/);
    assert.match(text, /800 CNY/);
    assert.match(text, /垫付办公耗材/);
    assert.match(text, /待办 · 提报销（事前已批准）/);
    assert.match(text, /提报销/);
    // 收起时仍能点「详情」看概要
    const details = tagged(card, "details");
    assert.equal(details.length, 1);
    assert.match(texts(details[0]), /详情/);
    // 一进来不铺报销表格：表格挂在默认隐藏的容器里，点按钮才展开
    assert.equal(text.includes("发票号码"), false);
    const host = tagged(card, "div").find((el) => el.dataset.expCreateHost === "PRE-0100");
    assert.ok(host, "缺少提报销的可展开容器");
    assert.equal((host as unknown as { hidden?: boolean }).hidden, true);
  } finally {
    restore();
    await app.close();
  }
});

test("事前审批通过后先显示反馈卡片「审批通过，可以安排采购」，确认后才给提报销", async () => {
  const { app } = await boot();
  const restore = installDocument();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const view = loadView(page.body);
    view.setMe({ id: "applicant-1" });
    view.setWorkspace({
      pres: [{
        id: "PRE-0101",
        docNo: "PRE-0101",
        status: "approved",
        applicantId: "applicant-1",
        amount: "800.00",
        currency: "CNY",
        purpose: "垫付办公耗材",
        purchaseArrangedAt: null,
        consumedByExpenseId: null,
        lines: [{ itemName: "打印纸", qty: 2, estUnitPrice: "50.00", category: "consumable" }],
      }],
    });
    const card = view.renderTodoCard({
      entity: "PRE",
      id: "PRE-0101",
      docNo: "PRE-0101",
      title: "垫付办公耗材",
      amount: "800.00",
      currency: "CNY",
      status: "approved",
      applicantId: "applicant-1",
      rejectReason: null,
      queue: "applicant",
      step: "审批通过，可以安排采购",
    });
    const text = texts(card);
    assert.match(text, /待办 · 审批通过，可以安排采购/);
    assert.match(text, /审批通过，可以安排采购/);
    assert.match(text, /已安排采购，去提报销/);
    assert.deepEqual(acts(card), ["pre-arrange-purchase", "pre-cancel"]);
    assert.equal(text.includes("提报销"), true);
    assert.equal(text.includes("发票号码"), false);
    const feedback = tagged(card, "p").find((el) => el.dataset.purchaseFeedback === "PRE-0101");
    assert.ok(feedback, "缺少审批通过的反馈提示");
    const host = tagged(card, "div").find((el) => el.dataset.expCreateHost === "PRE-0101");
    assert.equal(host, undefined, "确认安排采购之前不铺提报销表单");
  } finally {
    restore();
    await app.close();
  }
});
