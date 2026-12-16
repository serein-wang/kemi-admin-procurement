# 05 · SoD 与审批矩阵

## 1. SoD 规则（忠实源稿）

| 代号 | 规则 | 系统落点建议 |
|------|------|----------------|
| S1 | 下单人 ≠ 验收人 | `PO.issuer_id ≠ GRN.accepter_id`；保存/确认时硬校验 |
| S2 | 记账人 ≠ 付款人 | 付款过账：`voucher.creator_id ≠ payment.payer_id`（①-13 / ②-8） |
| S3 | 申请人 ≠ 部门审批人（禁自批） | 所有部门审批节点：`applicant_id ≠ dept_approver_id` |
| S4 | 固资建卡与保管职责分离 | `AssetCard.creator_id ≠ custodian_id`。建卡与之后的调拨都硬校验。违反则 409，`sodViolationCode=S4`，不改卡、不改采购单处置。无管理员绕过（阶段 4 落定；源稿曾标细则待定） |
| S5 | 预付申请人 ≠ 预付审批人 ≠ 预付付款人 | `PREPAY.applicant_id ≠ payment_approver_id ≠ payer_id` |

违反 SoD：拒绝状态迁移，记录 `sod_violation_code`，不提供管理员一键绕过（若需紧急例外，另开「例外审批单」——**建议，待 Rock 确认，非源稿原文**）。

## 2. 审批矩阵骨架（金额阈值全部 TBD）

源稿表格结构如下；数值用占位符，**禁止写入臆造金额**。

### 2.1 占位符命名

| 占位符 | 含义 |
|--------|------|
| `THR_CNY_FIN` | 请购：达此额需财务加签（中额下沿） |
| `THR_CNY_CEO` | 请购：达此额需总经理（高额下沿） |
| `THR_HKD_FIN` / `THR_HKD_CEO` | 港币平行 |
| `THR_CNY_RFQ` / `THR_HKD_RFQ` | 三家比价门槛 D3 |
| `THR_CNY_CAPEX` / `THR_HKD_CAPEX` | 固资资本化 D4 |
| `THR_CNY_PREPAY_FIN` / `_CEO` | 预付加签/总经理 |
| `THR_HKD_PREPAY_FIN` / `_CEO` | 预付港币 |
| `PREPAY_RATIO_MAX` | 预付占 PO 比例上限 |
| `THR_CNY_PAY` / `THR_HKD_PAY` | 付款审批总经理档（①-12） |
| `THR_CNY_REIM` / `THR_HKD_REIM` | 事前超额财务加签（②-2b，部门批后判） |
| `THR_CNY_REIM_CEO` / `THR_HKD_REIM_CEO` | 报销总经理档（②-7；审票后判） |
| `PREPAY_OVERDUE_DAYS` | ①-E1 超期天数 |

低额：< `THR_*_FIN`；中额：`THR_*_FIN` ≤ x &lt; `THR_*_CEO`；高额：≥ `THR_*_CEO`。

### 2.2 路径① 请购

| 场景 | 部门负责人 | 财务负责人 | 总经理 | 路径摘要 |
|------|------------|------------|--------|----------|
| 低额 | 必审 | — | — | ①-2 → 跳过 ①-3/①-4 |
| 中额 | 必审 | 必签 | — | ①-2 → ①-3 → 跳过 ①-4 |
| 高额 | 必审 | 必签 | 必审 | ①-2 → ①-3 → ①-4 |

### 2.3 比价 / 货到付款

| 场景 | 说明 |
|------|------|
| 比价 | D3 / ①-5；门槛 `THR_*_RFQ` |
| 货到付款 | ①-11 → ①-12（财务）→ [付款额 ≥ `THR_*_PAY` 时总经理] → ①-13；财务批准后未达档跳过并留审计，达档未批不能付款 |

### 2.4 路径① 预付

| 场景 | 部门 | 财务 | 总经理 | 摘要 |
|------|------|------|--------|------|
| 低额 | ①-P2 必审 | — | — | → 跳过 P3/P4 → P5→P6 |
| 中额 | 必审 | ①-P3 必签 | — | 阈值 TBD |
| 高额 | 必审 | 必签 | ①-P4 必审 | 超阈 TBD |

另：①-P5 为预付款审批（财务），与加签分层——源稿分列，实现时保留两节点，低额可配置「P3 与 P5 合并」——**建议，待确认**。

### 2.5 路径② 报销

| 场景 | 部门 | 行政 | 财务 | 总经理 | 摘要 |
|------|------|------|------|--------|------|
| 事前低额 | 必审（②-2） | 跳过比价 | 跳过加签 | — | ②-2 → ②-3 |
| 事前达 `THR_*_RFQ` | 必审（②-2） | ②-2a 比价 | 按 `THR_*_REIM` 判 | — | ②-2 → ②-2a → [②-2b] → ②-3 |
| 事前超 `THR_*_REIM`（未达比价门槛） | 必审（②-2） | 跳过比价 | ②-2b 加签 | — | ②-2 → ②-2b → ②-3 |
| 报销未达总经理档 | 必审（②-5） | — | 审票（②-6） | 跳过 | ②-5 → ②-6 → ②-8 |
| 报销达 `THR_*_REIM_CEO` | 必审（②-5） | — | 审票（②-6） | 必审（②-7） | ②-5 → ②-6 → ②-7 → ②-8 |

比价与财务加签都只在事前一侧：部门批完先按 `THR_*_RFQ` 过行政比价（②-2a，未达门槛跳过），比价登记完再按 `THR_*_REIM` 决定要不要财务加签（②-2b）；报销一侧只有审票（②-6）一次财务动作，不再比价、不再有第二次加签。未达总经理档时审计记 `skipped=below_threshold` 并直接到 `payment_approved`；达档则停在 `ticket_checked`，总经理批准后才到 `payment_approved`。

## 3. 配置表示意（非最终 schema）

```text
approval_threshold
  company_code | currency | scene | thr_fin | thr_ceo | thr_rfq | thr_capex | thr_reim | updated_by | updated_at
```

`scene` 例：`pr` / `prepay` / `reim` / `pay`。

## 4. 关卡开关（2026-12-02 增补）

金额阈值只回答「到不到」，开关回答「这一步要不要」。六个自动把关节点各有一个三档开关：

| key | 节点 | auto（默认） | always | skip |
|-----|------|--------------|--------|------|
| `GATE_PR_FINANCE` | ①-3 请购财务加签 | 中额及以上要 | 一律要 | 一律跳过 |
| `GATE_PR_CEO` | ①-4 请购总经理 | 高额要 | 一律要 | 一律跳过 |
| `GATE_RFQ` | ①-5 三家比价 | 达到 `THR_*_RFQ` 要 | 一律要 | 一律跳过，填原因码后下单 |
| `GATE_PAY_CEO` | ①-12 付款总经理 | 达到 `THR_*_PAY` 要 | 一律要 | 一律跳过 |
| `GATE_REIM_COSIGN` | ②-2b 事前超额财务加签 | 达到 `THR_*_REIM` 要 | 一律要 | 一律跳过，部门批完即已批准 |
| `GATE_REIM_CEO` | ②-7 报销总经理 | 审票后达到 `THR_*_REIM_CEO` 要 | 一律要 | 一律跳过 |

规则：

- `always` 不需要先配金额阈值；`skip` 也不再读阈值。`auto` 缺阈值仍 `422 THRESHOLD_NOT_CONFIGURED`。
- 开关只决定自动把关节点，不绕过 SoD、角色权限和固定规则（事前申请强制、三单金额相等、S3/S1/S2）。
- 低值易耗仍按简化低额矩阵跳过 ①-3/①-4，不受 `always` 影响。
- 跳过时审计记 `skipped=true`，手动关掉的节点 `skippedReason=policy_skip`，按金额未达的还是 `below_threshold`。

## 5. 谁改限额与开关

| 方式 | 说明 |
|------|------|
| `.env` | 部署基线。金额空值或 `PLACEHOLDER` 都算未配置；开关留空按 `auto` |
| 页面「系统设置 · 审批规则」 | 只有 `settings`（系统管理员）角色可见。金额与开关一起保存，写 `SETTINGS_PATH` 指向的 JSON 文件，重启保留，文件值覆盖 `.env` |
| `GET/PUT /api/settings/thresholds` | 页面用的同一接口，供以后接后台或 ERP |

限额只接受正数金额，最多两位小数；留空等于未配置，该步审批直接 `422 THRESHOLD_NOT_CONFIGURED`，不套默认值。开关只接受 `auto` / `always` / `skip`。任一字段不合法整单拒绝，不会只写一半。每次改动写一条 `SETTING` 审计，记录 key、原值和新值。

设置文件（v2）：

```json
{
  "thresholds": { "THR_CNY_PAY": "30000.00" },
  "policies": { "GATE_PR_FINANCE": "always", "GATE_RFQ": "skip" }
}
```

v1 的扁平 `{ "THR_CNY_PAY": "30000.00" }` 仍能读，按金额阈值处理。

## 审计角色（只读）

- `audit` 只读角色：只能按单号查单据流转，不进入任何审批矩阵，不产生待办。
- 审计页在页面顶部单独成页（「审计」页签），只对 `audit` / `admin` / `settings` 显示；采购办理页不再放审计卡片。
