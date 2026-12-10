import assert from "node:assert/strict";
import test from "node:test";
import { boot } from "./helpers.js";

test("①-10 三单匹配在页面上写清是哪三单、卡在哪一步", async () => {
  const { app } = await boot();
  try {
    const page = await app.inject({ method: "GET", url: "/" });
    const html = String(page.body);

    // 标题直接点名三张单据
    assert.match(html, /三单匹配：采购单、收货单、进项发票三张单据核对一致后才能付款/);

    // 三行逐条列出，缺哪张就标红
    assert.match(html, /item\("①", "采购单", po\.docNo/);
    assert.match(html, /"②",\s*\n\s*"收货单"/);
    assert.match(html, /item\("③", "进项发票", invoice\.invoiceNo/);
    assert.match(html, /还没有正式进项发票（形式发票不算，需财务先「登记正式发票」）/);
    assert.match(html, /已确认收货单有 " \+ grns\.length \+ " 张，匹配只认 1 张/);

    // 每种卡点都有明确下一步
    assert.match(html, /还差一步：行政先完成建卡，或费用化 \/ 低值入库/);
    assert.match(html, /还差一步：需要恰好 1 张已确认收货单/);
    assert.match(html, /还差一步：财务先登记正式进项发票/);
    assert.match(html, /还差一步：预付单要处于「待到货」/);

    // 结论：一致 / 金额不符 / 已匹配 / 预付核对
    assert.match(html, /三单一致（数量 " \+ grns\[0\]\.qtyReceived \+ " 件、金额/);
    assert.match(html, /金额对不上：采购单 " \+ moneyText\(po\.amount, po\.currency\)/);
    assert.match(html, /已匹配（" \+ match\.docNo \+ " · 记账人/);
    assert.match(html, /三单齐了：核对预付 " \+ prepay\.docNo/);

    // 卡片在已验收和已匹配两种状态下都挂这块说明，且排在按钮上方
    assert.match(html, /if \(po\.status === "fully_received" \|\| po\.status === "matched"\) actions\.prepend\(threeWayPanel\(po\)\);/);

    // 三行对齐用的样式在
    assert.match(html, /\.three-way-item \{/);
    assert.match(html, /\.three-way-foot\.ok/);
  } finally {
    await app.close();
  }
});
