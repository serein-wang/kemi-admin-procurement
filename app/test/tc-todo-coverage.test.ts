import assert from "node:assert/strict";
import test from "node:test";
import { FIXTURE_THRESHOLDS, boot, call, createSubmitted, issueTermsPo, loginActors } from "./helpers.js";

type App = Awaited<ReturnType<typeof boot>>["app"];
type Session = Awaited<ReturnType<typeof loginActors>>["finance"];

interface TodoRow {
  entity: string;
  id: string;
  docNo: string;
  queue: string;
  step: string;
  action?: string;
}

async function todosOf(app: App, who: Session): Promise<TodoRow[]> {
  const res = await call(app, who, "GET", "/api/todos");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.todos as TodoRow[];
}

function find(rows: TodoRow[], id: string): TodoRow | undefined {
  return rows.find((row) => row.id === id);
}

test("预付到财务：①-P3 必审进财务待办；小额跳过加签后由 ①-P5 批准预付进财务待办", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);

    // 中额预付（≥ THR_*_PREPAY_FIN 3000）：①-P3 财务加签
    const poMid = await issueTermsPo(app, people, { unitPrice: "5000.00", paymentTerms: "prepay", purpose: "中额预付待办" });
    const mid = await call(app, people.admin, "POST", "/api/prepay", { poId: poMid.id, amount: "4000.00", contractNo: "HT-MID" });
    assert.equal(mid.status, 200, JSON.stringify(mid.body));
    await call(app, people.admin, "POST", `/api/prepay/${mid.body.id}/submit`);
    await call(app, people.dept, "POST", `/api/prepay/${mid.body.id}/dept-approve`);

    const financeTodos = await todosOf(app, people.finance);
    const midTodo = find(financeTodos, mid.body.id);
    assert.ok(midTodo, "中额预付必须在财务待办里");
    assert.equal(midTodo.queue, "finance");
    assert.match(midTodo.step, /财务加签/);
    assert.equal(midTodo.action, "prepay-fin");

    // 小额预付（< 3000）：①-P3 按矩阵跳过，但 ①-P5 批准预付仍然是财务的活
    const poSmall = await issueTermsPo(app, people, { unitPrice: "2000.00", paymentTerms: "prepay", purpose: "小额预付待办" });
    const small = await call(app, people.admin, "POST", "/api/prepay", { poId: poSmall.id, amount: "1000.00", contractNo: "HT-SMALL" });
    assert.equal(small.status, 200, JSON.stringify(small.body));
    await call(app, people.admin, "POST", `/api/prepay/${small.body.id}/submit`);
    const afterDept = await call(app, people.dept, "POST", `/api/prepay/${small.body.id}/dept-approve`);
    assert.equal(afterDept.body.status, "dept_approved");
    assert.equal(afterDept.body.financeGate, "skipped");

    const financeAfterSmall = await todosOf(app, people.finance);
    const smallTodo = find(financeAfterSmall, small.body.id);
    assert.ok(smallTodo, "小额预付跳过加签后必须出现在财务待办（①-P5）");
    assert.equal(smallTodo.queue, "finance");
    assert.match(smallTodo.step, /批准预付待付/);
    assert.equal(smallTodo.action, "prepay-pay-approve");

    // 财务批准待付 → 出纳待办 ①-P6
    const approved = await call(app, people.finance, "POST", `/api/prepay/${small.body.id}/payment-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "finance_payment_approved");
    assert.equal(find(await todosOf(app, people.finance), small.body.id), undefined, "批准后不该再留在财务待办");
    const cashierTodo = find(await todosOf(app, people.cashier), small.body.id);
    assert.ok(cashierTodo, "批准待付后必须进 ①-P6 出纳待办");
    assert.equal(cashierTodo.queue, "cashier");
    assert.match(cashierTodo.step, /出纳付预付款/);

    // 出纳付完 → 财务 ①-P7 记预付账款
    const paid = await call(app, people.cashier, "POST", `/api/prepay/${small.body.id}/pay`, { bankRef: "BANK-TODO-1" });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(find(await todosOf(app, people.cashier), small.body.id), undefined);
    const accrueTodo = find(await todosOf(app, people.finance), small.body.id);
    assert.ok(accrueTodo, "付款后财务要看到 ①-P7 记账");
    assert.match(accrueTodo.step, /记预付账款/);
  } finally {
    await app.close();
  }
});

test("①-12 / ①-13 付款单：财务批准、总经理、出纳付款都进各自待办", async () => {
  // 把付款总经理档压到 1000，避免撞上资本化门槛（≥8000 要建卡）
  const { app } = await boot({ thresholds: { ...FIXTURE_THRESHOLDS, THR_CNY_PAY: "1000.00", THR_HKD_PAY: "1000.00" } });
  try {
    const people = await loginActors(app);
    // 货到付款：验收 → 费用化 → 发票 → 匹配 → 发起付款
    const po = await issueTermsPo(app, people, { unitPrice: "2000.00", paymentTerms: "after_delivery", purpose: "付款待办" });
    await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" });
    await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id });
    await call(app, people.finance, "POST", "/api/invoices", { poId: po.id, invoiceNo: "INV-TODO-1", invoiceType: "special", amount: "2000.00", tax: "0.00" });
    await call(app, people.finance, "POST", "/api/matches", { poId: po.id });
    const pay = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.equal(pay.body.status, "submitted");

    const financeTodo = find(await todosOf(app, people.finance), pay.body.id);
    assert.ok(financeTodo, "付款单必须在财务待办里（①-12）");
    assert.equal(financeTodo.entity, "PAY");
    assert.equal(financeTodo.action, "pay-approve");

    // 40000 ≥ THR_*_PAY 30000 → 财务批完还要总经理
    const approved = await call(app, people.finance, "POST", `/api/payments/${pay.body.id}/finance-approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(find(await todosOf(app, people.finance), pay.body.id), undefined);
    const ceoTodo = find(await todosOf(app, people.ceo), pay.body.id);
    assert.ok(ceoTodo, "达到付款阈值后必须进总经理待办");
    assert.equal(ceoTodo.queue, "ceo");

    const ceoOk = await call(app, people.ceo, "POST", `/api/payments/${pay.body.id}/ceo-approve`);
    assert.equal(ceoOk.status, 200, JSON.stringify(ceoOk.body));
    const cashierTodo = find(await todosOf(app, people.cashier), pay.body.id);
    assert.ok(cashierTodo, "总经理批完必须进出纳待办（①-13）");
    assert.match(cashierTodo.step, /出纳付款/);
  } finally {
    await app.close();
  }
});

test("采购单与请购的办理步骤也在待办里：比价、下单、收货、建卡/入库、发票、匹配、发起付款", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);

    // 请购走到 sourcing：行政专员待办 ①-5
    const pr = await createSubmitted(app, people.applicant, { qty: 1, estUnitPrice: "2000.00", purpose: "办理步骤待办" });
    await call(app, people.dept, "POST", `/api/pr/${pr.id}/dept-approve`);
    const sourcingTodo = find(await todosOf(app, people.admin), pr.id);
    assert.ok(sourcingTodo, "比价步骤必须进行政专员待办");
    assert.match(sourcingTodo.step, /询价比价/);

    // 比价完 → 待下单 ①-6
    await call(app, people.admin, "POST", `/api/pr/${pr.id}/rfq`, {
      quotes: [1, 2, 3].map((i) => ({ vendorName: `供应商${i}`, leadTimeDays: 3, selected: i === 1, lines: [{ qty: 1, unitPrice: "2000.00" }] })),
    });
    const readyTodo = find(await todosOf(app, people.admin), pr.id);
    assert.ok(readyTodo, "待下单必须进行政专员待办");
    assert.match(readyTodo.step, /下采购单/);

    const po = await call(app, people.admin, "POST", `/api/pr/${pr.id}/issue-po`, { paymentTerms: "after_delivery", vendorName: "夹具供应商" });
    assert.equal(po.status, 200, JSON.stringify(po.body));

    // 下单后 → 申请人 ①-7 收货验收
    const receiveTodo = find(await todosOf(app, people.applicant), po.body.id);
    assert.ok(receiveTodo, "下单后必须进申请人收货待办");
    assert.match(receiveTodo.step, /收货验收/);
    assert.equal(receiveTodo.entity, "PO");

    // 收齐但没处置 → 行政专员 ①-8
    await call(app, people.applicant, "POST", `/api/po/${po.body.id}/receive`, { result: "accepted" });
    const disposeTodo = find(await todosOf(app, people.admin), po.body.id);
    assert.ok(disposeTodo, "收齐后必须进 ①-8 建卡/入库待办");
    assert.match(disposeTodo.step, /建卡/);

    // 处置完没发票 → 财务 ①-9
    await call(app, people.admin, "POST", `/api/po/${po.body.id}/expense`, { recipientId: people.admin.user.id });
    const invoiceTodo = find(await todosOf(app, people.finance), po.body.id);
    assert.ok(invoiceTodo, "处置完必须进财务 ①-9 登记发票待办");
    assert.match(invoiceTodo.step, /登记进项发票/);

    // 有发票没匹配 → 财务 ①-10
    await call(app, people.finance, "POST", "/api/invoices", { poId: po.body.id, invoiceNo: "INV-TODO-2", invoiceType: "special", amount: "2000.00", tax: "0.00" });
    const matchTodo = find(await todosOf(app, people.finance), po.body.id);
    assert.ok(matchTodo, "有发票必须进财务 ①-10 匹配待办");
    assert.match(matchTodo.step, /三单匹配/);

    // 匹配完 → 行政专员 ①-11 发起付款
    await call(app, people.finance, "POST", "/api/matches", { poId: po.body.id });
    const payRequestTodo = find(await todosOf(app, people.admin), po.body.id);
    assert.ok(payRequestTodo, "匹配完必须进 ①-11 发起付款待办");
    assert.match(payRequestTodo.step, /发起付款/);
  } finally {
    await app.close();
  }
});

test("报销②-8 与事前②-4：出纳打款和提报销都在待办里", async () => {
  const { app } = await boot();
  try {
    const people = await loginActors(app);
    // 事前申请 → 部门通过 → 申请人待办 ②-4
    const pre = await call(app, people.applicant, "POST", "/api/pre", {
      currency: "CNY",
      deptId: "D-ADMIN",
      purpose: "事前待办",
      lines: [{ itemName: "高铁票", qty: 1, estUnitPrice: "300.00", category: "service" }],
    });
    await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/submit`);
    await call(app, people.dept, "POST", `/api/pre/${pre.body.id}/dept-approve`);
    const preTodo = find(await todosOf(app, people.applicant), pre.body.id);
    assert.ok(preTodo, "事前批准后申请人先看到「审批通过，可以安排采购」");
    assert.equal(preTodo.step, "审批通过，可以安排采购");
    await call(app, people.applicant, "POST", `/api/pre/${pre.body.id}/arrange-purchase`, {});
    const reimburseTodo = find(await todosOf(app, people.applicant), pre.body.id);
    assert.ok(reimburseTodo, "确认安排采购后申请人要看到 ②-4 提报销");
    assert.match(reimburseTodo.step, /提报销/);

    // 报销：部门 → 审票 → 加签 → 出纳 ②-8
    const exp = await call(app, people.applicant, "POST", "/api/exp", {
      preApprovalId: pre.body.id,
      purpose: "报销待办",
      employeeAccount: "62220001",
      lines: [{ itemName: "高铁票", qty: 1, estUnitPrice: "300.00", category: "service", invoiceNo: "INV-EXP-TODO", images: [] }],
    });
    assert.equal(exp.status, 200, JSON.stringify(exp.body));
    await call(app, people.applicant, "POST", `/api/exp/${exp.body.id}/submit`);
    await call(app, people.dept, "POST", `/api/exp/${exp.body.id}/dept-approve`);
    await call(app, people.finance, "POST", `/api/exp/${exp.body.id}/ticket-check`);
    const afterTicket = await call(app, people.finance, "GET", `/api/exp/${exp.body.id}`);
    if (afterTicket.body.status === "ticket_checked" && afterTicket.body.ceoGate === "required") {
      await call(app, people.finance, "POST", `/api/exp/${exp.body.id}/finance-cosign`);
      const afterCosign = await call(app, people.finance, "GET", `/api/exp/${exp.body.id}`);
      if (afterCosign.body.ceoGate === "required") {
        await call(app, people.ceo, "POST", `/api/exp/${exp.body.id}/ceo-approve`);
      }
    }
    const finalState = await call(app, people.finance, "GET", `/api/exp/${exp.body.id}`);
    assert.equal(finalState.body.status, "payment_approved", JSON.stringify(finalState.body));
    const cashierTodo = find(await todosOf(app, people.cashier), exp.body.id);
    assert.ok(cashierTodo, "报销批完必须进出纳 ②-8 待办");
    assert.match(cashierTodo.step, /打款给员工/);
  } finally {
    await app.close();
  }
});

/** 预付走到「待到货」：货到付款前的那一段由出纳+财务记完账。 */
async function prepayAwaitingDelivery(app: App, suffix: string) {
  const people = await loginActors(app);
  const po = await issueTermsPo(app, people, {
    unitPrice: "100.00",
    paymentTerms: "prepay",
    purpose: `核销待办 ${suffix}`,
  });
  const created = await call(app, people.admin, "POST", "/api/prepay", {
    poId: po.id,
    amount: "40.00",
    proforma: { invoiceNo: `PF-${suffix}`, amount: "40.00", tax: "0.00" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const prepayId = created.body.id as string;
  assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/submit`)).status, 200);
  assert.equal((await call(app, people.dept, "POST", `/api/prepay/${prepayId}/dept-approve`)).status, 200);
  assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/payment-approve`)).status, 200);
  assert.equal(
    (await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/pay`, { bankRef: `BANK-${suffix}` })).status,
    200,
  );
  assert.equal(
    (await call(app, people.finance, "POST", `/api/prepay/${prepayId}/accrue`, { voucherRef: `VCH-${suffix}` })).status,
    200,
  );
  return { people, po, prepayId };
}

test("核销预付必须进财务待办；核销出溢付后，退款与挂账各自有人办", async () => {
  const { app } = await boot();
  try {
    const { people, po, prepayId } = await prepayAwaitingDelivery(app, "SETTLE");

    // 货还没到、票还没匹配：核销还算不清，这一单不在财务待办里占位
    assert.equal(find(await todosOf(app, people.finance), prepayId), undefined, "三单匹配前不该出现核销待办");

    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 200);
    assert.equal(
      (await call(app, people.finance, "POST", "/api/invoices", {
        poId: po.id,
        invoiceNo: "INV-SETTLE",
        invoiceType: "special",
        amount: "25.00",
        tax: "0.00",
      })).status,
      200,
    );
    assert.equal((await call(app, people.finance, "POST", "/api/matches", { poId: po.id })).status, 200);

    // 三单匹配完，财务待办里就该是「核销预付」
    const settleTodo = find(await todosOf(app, people.finance), prepayId);
    assert.ok(settleTodo, "三单匹配后核销预付必须进财务待办");
    assert.equal(settleTodo.entity, "PREPAY");
    assert.equal(settleTodo.queue, "finance");
    assert.match(settleTodo.step, /核销预付/);

    // 预付 40 / 票 25 → 溢付 15：行政申请退款、财务挂账各看自己那一步
    const settled = await call(app, people.finance, "POST", `/api/prepay/${prepayId}/settle`);
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.status, "settling");
    assert.match(find(await todosOf(app, people.admin), prepayId)?.step ?? "", /申请退款/);
    assert.match(find(await todosOf(app, people.finance), prepayId)?.step ?? "", /挂账/);

    // 行政申请退款 → 财务批准退款；批完轮到出纳执行
    assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/refund`, { mode: "refund" })).status, 200);
    assert.match(find(await todosOf(app, people.finance), prepayId)?.step ?? "", /批准退款/);
    assert.equal(find(await todosOf(app, people.admin), prepayId), undefined, "发起退款后行政这一步就办完了");
    assert.equal((await call(app, people.finance, "POST", `/api/prepay/${prepayId}/refund/approve`)).status, 200);
    assert.equal(find(await todosOf(app, people.finance), prepayId), undefined);
    assert.match(find(await todosOf(app, people.cashier), prepayId)?.step ?? "", /执行退款/);
    assert.equal(
      (await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/refund/execute`, { bankRef: "BANK-RF" })).status,
      200,
    );
    assert.equal(find(await todosOf(app, people.cashier), prepayId), undefined, "退款执行完不该再挂待办");
  } finally {
    await app.close();
  }
});

test("超期未到货：跟催、追索、追索入账都进各自待办", async () => {
  const state = { at: new Date("2026-01-01T00:00:00.000Z") };
  const { app } = await boot({ clock: () => new Date(state.at.getTime()) });
  try {
    const { people, prepayId } = await prepayAwaitingDelivery(app, "OVERDUE");
    state.at = new Date(state.at.getTime() + 31 * 86_400_000);

    const scan = await call(app, people.finance, "POST", "/api/prepay-overdue/scan");
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.deepEqual(scan.body.flagged, [prepayId]);
    assert.match(find(await todosOf(app, people.admin), prepayId)?.step ?? "", /跟催供应商/);

    // 跟催无果后，行政这边就从「跟催」变成「申请追索」
    assert.equal(
      (await call(app, people.admin, "POST", `/api/prepay/${prepayId}/chase`, {
        outcome: "no_result",
        note: "供应商未回复",
      })).status,
      200,
    );
    assert.match(find(await todosOf(app, people.admin), prepayId)?.step ?? "", /申请追索/);
    assert.equal((await call(app, people.admin, "POST", `/api/prepay/${prepayId}/reclaim`)).status, 200);
    assert.match(find(await todosOf(app, people.cashier), prepayId)?.step ?? "", /追索入账/);
    assert.equal(
      (await call(app, people.cashier, "POST", `/api/prepay/${prepayId}/reclaim/execute`, {
        outcome: "reclaimed",
        bankRef: "BANK-RCL",
        reversalVoucherRef: "REV-RCL",
      })).status,
      200,
    );
    assert.equal(find(await todosOf(app, people.cashier), prepayId), undefined);
  } finally {
    await app.close();
  }
});

test("付完款最后一步也在待办里：行政关闭采购单并释放预算", async () => {
  const { app, handle } = await boot();
  try {
    const people = await loginActors(app);
    const po = await issueTermsPo(app, people, { unitPrice: "2000.00", paymentTerms: "after_delivery", purpose: "关单待办" });
    assert.equal((await call(app, people.applicant, "POST", `/api/po/${po.id}/receive`, { result: "accepted" })).status, 200);
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/expense`, { recipientId: people.admin.user.id })).status, 200);
    assert.equal(
      (await call(app, people.finance, "POST", "/api/invoices", {
        poId: po.id,
        invoiceNo: "INV-CLOSE",
        invoiceType: "special",
        amount: "2000.00",
        tax: "0.00",
      })).status,
      200,
    );
    assert.equal((await call(app, people.finance, "POST", "/api/matches", { poId: po.id })).status, 200);
    const pay = await call(app, people.admin, "POST", "/api/payments", { poId: po.id });
    assert.equal(pay.status, 200, JSON.stringify(pay.body));

    // 付款还在走的时候，行政这一单没有活
    assert.equal(find(await todosOf(app, people.admin), po.id), undefined);
    assert.equal((await call(app, people.finance, "POST", `/api/payments/${pay.body.id}/finance-approve`)).status, 200);
    assert.equal((await call(app, people.cashier, "POST", `/api/payments/${pay.body.id}/pay`, { bankRef: "BANK-CLOSE" })).status, 200);
    assert.equal(handle.store.pos.get(po.id)?.status, "paid");

    // 付完钱，行政待办出现「关闭采购单并释放预算」，财务/出纳都不该看到
    const closeTodo = find(await todosOf(app, people.admin), po.id);
    assert.ok(closeTodo, "付完款后行政要看到关闭采购单这一步");
    assert.equal(closeTodo.entity, "PO");
    assert.equal(closeTodo.queue, "admin");
    assert.match(closeTodo.step, /关闭采购单并释放预算/);
    assert.equal(find(await todosOf(app, people.finance), po.id), undefined);
    assert.equal(find(await todosOf(app, people.cashier), po.id), undefined);

    // 关掉之后采购单进入已关闭，待办不再挂着
    assert.equal((await call(app, people.admin, "POST", `/api/po/${po.id}/close`)).status, 200);
    assert.equal(handle.store.pos.get(po.id)?.status, "closed");
    assert.equal(find(await todosOf(app, people.admin), po.id), undefined);
  } finally {
    await app.close();
  }
});
