import type { AdminCategory } from "./categories.js";
import type { ImageMime } from "./images.js";
import type { Role } from "./roles.js";
import type { CurrencyCode } from "./thresholds.js";

export type CompanyCode = "SZ" | "HK";
export type { CurrencyCode, Role, AdminCategory };

/** D6。prepay 走 ①-P*，到货后复用 ①-7 / ①-9 / ①-10。 */
export type PaymentTerms = "after_delivery" | "monthly" | "prepay";

export type PrStatus =
  | "draft"
  | "submitted"
  | "dept_approved"
  | "finance_approved"
  | "ceo_approved"
  | "sourcing"
  | "ready_for_po"
  | "closed_converted"
  | "rejected"
  | "cancelled";

export type PoStatus =
  | "issued"
  | "awaiting_prepay"
  | "awaiting_receipt"
  | "partially_received"
  | "receipt_rejected"
  | "after_sales"
  | "fully_received"
  | "matched"
  | "payment_pending"
  | "paid"
  | "closed"
  | "cancelled";

export type Gate = "pending" | "required" | "skipped" | "approved";
export type Dp2Result = "equal" | "short" | "over";
export type PrepayStatus =
  | "draft"
  | "submitted"
  | "dept_approved"
  | "finance_cosigned"
  | "ceo_approved"
  | "finance_payment_approved"
  | "paid"
  | "accrued"
  | "awaiting_delivery"
  | "settling"
  | "settled_equal"
  | "settled_with_balance"
  | "settled_with_refund"
  | "overdue_flagged"
  | "chasing"
  | "reclaim_requested"
  | "reclaimed"
  | "disputed"
  | "rejected"
  | "cancelled";
export type ChaseOutcome = "promised" | "no_result";
export type ReclaimStatus = "requested" | "reclaimed" | "disputed" | "rejected";
export type PreStatus =
  | "draft"
  | "submitted"
  /** 部门已批，金额达比价门槛：等行政专员登记市场报价。 */
  | "rfq_pending"
  /** 行政已登记市场报价：等申请人看报价、选定按哪家买。 */
  | "rfq_done"
  /** 部门已批；金额超报销限额时等财务加签，加签后才 approved。 */
  | "dept_approved"
  | "approved"
  | "consumed_by_expense"
  | "rejected"
  | "cancelled"
  | "expired";
export type ExpenseStatus =
  | "draft"
  | "submitted"
  | "dept_approved"
  | "ticket_checked"
  | "payment_approved"
  | "paid"
  | "rejected"
  | "cancelled";
export type RefundMode = "refund" | "suspense";
export type RefundStatus = "requested" | "finance_approved" | "executed" | "rejected";
export type ReserveStatus = "none" | "soft" | "hard" | "released";
export type RfqWaiverKind = "below_threshold" | "low_value" | "policy_skip";
/** Q7。低值易耗仍走路径①，不另开第三路径。 */
export type PrDocType = "standard" | "low_value";
export type AssetStatus = "active" | "transferred" | "retired";
export type BudgetHoldKind = "soft" | "hard";
export type BudgetHoldStatus = "open" | "released" | "converted";
export type BudgetReleaseReason =
  | "pr_rejected"
  | "pr_cancelled"
  | "converted_to_hard"
  | "po_cancelled"
  | "po_closed"
  | "po_returned";

export interface User {
  id: string;
  /** 对应 OIDC userinfo.sub，唯一。 */
  ucUserId: string;
  displayName: string;
  email: string | null;
  username: string | null;
  status: "active" | "pending";
  createdAt: string;
  updatedAt: string;
}

/** 角色表。权限只存在本模块，不写回 KEMI。 */
export interface RoleAssignment {
  id: string;
  userId: string;
  role: Role;
  assignedBy: string | null;
  assignedAt: string;
}

export interface PublicUser {
  id: string;
  ucUserId: string;
  displayName: string;
  email: string | null;
  username: string | null;
  status: "active" | "pending";
  roles: Role[];
}

/** 请购行贴图。字节在仓储里，接口只带元数据，页面用附件路由取图。 */
export interface PrLineImage {
  id: string;
  /** 报销的发票附件允许 PDF；请购和事前贴图只收图片。 */
  mime: ImageMime | "application/pdf";
  name: string;
  byteLength: number;
}

export interface PrLine {
  itemName: string;
  spec: string;
  /** 购买链接。可空。 */
  purchaseUrl: string;
  qty: number;
  estUnitPrice: string;
  estAmount: string;
  category: AdminCategory;
  images: PrLineImage[];
}

/** 申请品类与资本化档不一致时，申请人确认的处理方式（以申请人的意见为准）。 */
export type CapexChoice = "asset" | "expense";

export interface CapexConflict {
  /** 所选品类清单（用于醒目提示里显示品类）。 */
  categories: string[];
  /** 品类判定：任一行为固定资产品类。 */
  categoryAsset: boolean;
  /** 金额判定：金额达到 THR_*_CAPEX。 */
  amountAsset: boolean;
  /** 申请时的资本化档（快照，审批与办理环节据此醒目提示）。 */
  threshold: string;
  amount: string;
  currency: CurrencyCode;
  /** 申请人确认：asset 按固资建卡；expense 按费用化 / 低值入库。 */
  choice: CapexChoice;
  confirmedById: string;
  confirmedAt: string;
}

export interface PurchaseRequisition {
  id: string;
  docNo: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  status: PrStatus;
  applicantId: string;
  deptId: string;
  purpose: string;
  /** 申请人勾选。D4 仍以品类与 THR_*_CAPEX 为准，不单独放行。 */
  capexHint: boolean;
  /** 品类与限额不一致时申请人的确认；无冲突或未确认为 null。 */
  capexConflict: CapexConflict | null;
  budgetId: string | null;
  reserveStatus: ReserveStatus;
  deptApproverId: string | null;
  financeApproverId: string | null;
  ceoApproverId: string | null;
  financeGate: Gate;
  ceoGate: Gate;
  rfqRequired: boolean | null;
  rfqWaiverKind: RfqWaiverKind | null;
  rfqWaived: boolean;
  waiveReason: string | null;
  /** 最近一次驳回理由。重新提交或取消后清空；已取消及其他终态不再展示。 */
  rejectReason: string | null;
  /** 行全部为 low_value 时为低值易耗单据（Q7）。 */
  docType: PrDocType;
  procurementClass: "admin_non_production";
  lines: PrLine[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Vendor {
  id: string;
  name: string;
}

export interface QuoteLine {
  itemName: string;
  /** 该供应商对这条请购行的报价数量。 */
  qty: number;
  unitPrice: string;
  /** qty × unitPrice，金额由服务端计算，不让人另填。 */
  amount: string;
}

export interface VendorQuote {
  vendorName: string;
  /** 该供应商报价合计 = 各行 amount 之和。 */
  amount: string;
  leadTimeDays: number;
  selected: boolean;
  /** 报价单 / 报价邮件 / 截图等佐证，按家挂。 */
  files: DocFile[];
  lines: QuoteLine[];
}

export interface QuoteCompare {
  id: string;
  prId: string;
  quotes: VendorQuote[];
  selectedVendorId: string;
  comparerId: string;
  createdAt: string;
  /** 少于 3 家比价时必填的原因；满 3 家为 null。 */
  shortQuoteReason: string | null;
  /** 选定的不是最低价时必填的原因；选中最低价为 null。 */
  nonLowestReason: string | null;
}

export interface PurchaseOrder {
  id: string;
  docNo: string;
  prId: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  status: PoStatus;
  applicantId: string;
  /** S1：下单人。 */
  issuerId: string;
  vendorId: string;
  paymentTerms: PaymentTerms;
  paymentTermsDays: number | null;
  lines: PrLine[];
  /** 请购申请时品类与限额不一致及申请人的确认，下单时带入。 */
  capexConflict: CapexConflict | null;
  /** D4。unset 表示尚未收齐。 */
  disposition: "unset" | "asset" | "expense";
  /** ①-8 实际选定：①-8a 建卡、①-8b 费用化或低值入库。未办为 null。 */
  dispositionMode: "asset" | "expense" | "inventory" | null;
  dispositionDone: boolean;
  /** 费用化 / 低值入库都必须记领用人：谁拿走、谁在用。 */
  dispositionRecipientId: string | null;
  /** ①-8b stub 回执。无真实 erp-pro 调用。 */
  erpInboundRefs: string[];
  reserveStatus: ReserveStatus;
  /** 最近一次退回理由。取消或退回后展示；重新下单不继承。 */
  rejectReason: string | null;
  /** 验收不合格的原因，行政据此决定退回供应商还是转售后。 */
  receiptIssueReason: string | null;
  /** 售后跟进说明：维修 / 换货进展或结论。 */
  afterSalesNote: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Grn {
  id: string;
  docNo: string;
  poId: string;
  accepterId: string | null;
  proxyReceiverId: string | null;
  receivedAt: string | null;
  result: "accepted" | "concession" | "rejected" | null;
  status: "draft" | "confirmed" | "rejected";
  qtyReceived: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Warehouse {
  id: string;
  name: string;
  /** 仓库所在地点，如「3F 东侧」。 */
  location: string;
  companyCode: CompanyCode;
  active: boolean;
  createdAt: string;
}

export type InventoryStatus = "in_stock" | "partially_issued" | "issued" | "cancelled";

export interface InventoryIssue {
  id: string;
  qty: number;
  recipientId: string;
  issuedById: string;
  issuedAt: string;
  returnedAt: string | null;
  returnReason: string | null;
  note: string | null;
}

/** ①-8b 低值入库后的实物台账。费用化不产生记录。 */
export interface InventoryItem {
  id: string;
  docNo: string;
  /** 公司采购来源采购单；员工垫付来源报销单时为 null。 */
  poId: string | null;
  /** 员工垫付来源报销单；公司采购时为 null。 */
  expenseId: string | null;
  grnId: string | null;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  warehouseId: string;
  itemName: string;
  spec: string;
  category: AdminCategory;
  qty: number;
  issuedQty: number;
  unitPrice: string;
  amount: string;
  /** 仓库内的货架位，可空；仓库本身见 warehouseId。 */
  location: string;
  /** 入库登记人，默认也是未领用时的保管人。 */
  keeperId: string;
  status: InventoryStatus;
  issues: InventoryIssue[];
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceRegister {
  id: string;
  docNo: string;
  invoiceNo: string;
  /** special/general 为正式进项票。proforma 只能启动预付（Q13）。 */
  invoiceType: "special" | "general" | "proforma";
  kind: "formal" | "proforma";
  /** 正式票替换形式票时保留关联。无形式票则为 null。 */
  formalOf: string | null;
  amount: string;
  tax: string;
  poId: string;
  /** 作废后不再参与匹配，发票号可重新登记。 */
  status: "registered" | "cancelled";
  cancelReason: string | null;
  createdBy: string;
  createdAt: string;
  /** 发票附件：电子发票 PDF、扫描件或照片。 */
  files: DocFile[];
}

export interface MatchSheet {
  id: string;
  docNo: string;
  poId: string;
  grnId: string;
  invoiceId: string;
  prepayId: string | null;
  /** 匹配时核对的已付预付额。非预付为 null。 */
  prepayAmount: string | null;
  matchResult: "matched";
  /** 记账人，供 S2：voucher.creator ≠ payment.payer。 */
  matchedBy: string;
  status: "matched" | "reset";
  resetReason: string | null;
  createdAt: string;
}

export interface Payment {
  id: string;
  docNo: string;
  sourceType: "po_balance" | "prepay_tail";
  poId: string;
  matchId: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  status: "submitted" | "finance_approved" | "ceo_approved" | "paid" | "rejected";
  requestedBy: string;
  financeApproverId: string | null;
  /** ①-12 总经理档。required 时财务批准后先待总经理，不能付款。 */
  ceoGate: Gate;
  ceoApproverId: string | null;
  payerId: string | null;
  voucherCreatorId: string;
  paidAt: string | null;
  bankRef: string | null;
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /** 银行回单：出纳付款时上传的凭证。 */
  files: DocFile[];
}

/**
 * docs/06 资产卡草案字段，加单据公共头。
 * S4：creatorId 不得等于 custodianId。基本流转为 active → transferred → retired。
 */
export interface AssetCard {
  id: string;
  docNo: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  /** 公共头金额，等于 capitalizedAmount。 */
  amount: string;
  status: AssetStatus;
  /** 请购申请人。 */
  applicantId: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  assetNo: string;
  name: string;
  /** 规格名称，取自请购行规格，建卡时可改。 */
  spec: string;
  /** 保管部门。 */
  deptId: string;
  /** 购入日期 YYYY-MM-DD，默认取收货日期（员工垫付取打款日）。 */
  purchaseDate: string;
  /** 公司采购来源采购单；员工垫付来源报销单时为 null。 */
  poId: string | null;
  /** 员工垫付来源报销单；公司采购时为 null。 */
  expenseId: string | null;
  grnId: string | null;
  custodianId: string;
  location: string;
  /** S4 建卡人，必须与保管人分离。 */
  creatorId: string;
  capitalizedAmount: string;
}

/** Q8。请购软占用、采购单硬占用。驳回、取消或关闭时释放。不是金蝶预算。 */
export interface BudgetHold {
  id: string;
  budgetId: string | null;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  kind: BudgetHoldKind;
  status: BudgetHoldStatus;
  sourceEntity: "PR" | "PO";
  sourceId: string;
  linkedPrId: string;
  releasedAt: string | null;
  releaseReason: BudgetReleaseReason | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrepayAttachment {
  kind: "po" | "contract" | "proforma";
  ref: string;
}

/** 票据附件：合同、发票、形式发票、银行回单。只存元数据，字节在仓储里。 */
export interface DocFile {
  id: string;
  mime: string;
  name: string;
  byteLength: number;
  /** 这份附件属于哪个环节，界面按它分组显示。 */
  kind: "contract" | "invoice" | "proforma" | "receipt" | "proof" | "quote";
}

/** 旧名保留：预付上的合同附件就是通用票据附件。 */
export type PrepayFile = DocFile;

export interface PrepayRequest {
  id: string;
  docNo: string;
  poId: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  /** 占 PO 的比例，提交时写入。 */
  ratio: string | null;
  status: PrepayStatus;
  applicantId: string;
  deptApproverId: string | null;
  financeCosignerId: string | null;
  ceoApproverId: string | null;
  /** S5 预付审批人（①-P5），不是 ①-P3 加签人。 */
  paymentApproverId: string | null;
  /** S5 预付付款人（①-P6）。 */
  payerId: string | null;
  bankRef: string | null;
  paidAt: string | null;
  overdueFlag: boolean;
  promisedDeliveryDate: string | null;
  accrualBy: string | null;
  /** 本地预付挂账凭证号。不回写金蝶。 */
  accrualVoucherRef: string | null;
  financeGate: Gate;
  ceoGate: Gate;
  /** Q10：金额等于 PO 且允许全额时为 true，D-P1 强制高额档。 */
  fullPrepay: boolean;
  attachments: PrepayAttachment[];
  /** 合同附件、银行回单等（上传的扫描件 / PDF）。合同号只是文字，附件才是凭证。 */
  files: PrepayFile[];
  contractNo: string | null;
  proformaInvoiceId: string | null;
  /** 最近一次驳回理由。重新提交或取消后清空；已取消及其他终态不再展示。 */
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface PrepaySettle {
  id: string;
  docNo: string;
  prepayId: string;
  invoiceId: string;
  matchId: string;
  dp2Result: Dp2Result;
  tailPayId: string | null;
  refundId: string | null;
  /** 撤销核销后置为 reset，同一预付可以重新核销。 */
  status: "active" | "reset";
  resetReason: string | null;
  createdAt: string;
  createdBy: string;
}

export interface PrepayRefund {
  id: string;
  docNo: string;
  prepayId: string;
  settleId: string;
  mode: RefundMode;
  amount: string;
  status: RefundStatus;
  requestedBy: string;
  financeApproverId: string | null;
  executorId: string | null;
  reasonCode: string | null;
  bankRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OverdueListItem {
  prepayId: string;
  docNo: string;
  poId: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  paidAt: string;
  ageDays: number;
  overdueDays: number;
  status: PrepayStatus;
  flagged: boolean;
}

export interface OverdueChase {
  id: string;
  docNo: string;
  prepayId: string;
  outcome: ChaseOutcome;
  note: string;
  promisedDeliveryDate: string | null;
  actorId: string;
  createdAt: string;
}

export interface PrepayReclaim {
  id: string;
  docNo: string;
  prepayId: string;
  amount: string;
  status: ReclaimStatus;
  requestedBy: string;
  executorId: string | null;
  bankRef: string | null;
  /** ①-E3b 本地冲预付凭证号。不回写金蝶。 */
  reversalVoucherRef: string | null;
  disputeReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PreApproval {
  id: string;
  docNo: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  status: PreStatus;
  applicantId: string;
  deptId: string;
  purpose: string;
  deptApproverId: string | null;
  /** 品类与限额不一致时申请人的确认；后续审批与报销办理据此醒目提示。 */
  capexConflict: CapexConflict | null;
  /** 部门批后是否需财务加签：金额达报销限额 required，否则 skipped 直接 approved。 */
  financeGate: Gate;
  financeCosignerId: string | null;
  /**
   * 部门批后先过行政比价（金额达 THR_*_RFQ）：达门槛 required 停在 rfq_pending，
   * 行政登记完市场报价才轮到财务加签（要加签的话）。
   */
  rfqRequired: boolean | null;
  rfqDone: boolean;
  rfqQuotes: PreQuote[];
  /** 不足 3 家时的原因。 */
  rfqShortReason: string | null;
  rfqCheckedById: string | null;
  rfqCheckedAt: string | null;
  /** 申请人看完报价后选定按哪家买（对应 rfqQuotes[].id）。 */
  rfqSelectedQuoteId: string | null;
  rfqSelectedById: string | null;
  rfqSelectedAt: string | null;
  /** 申请人选定的不是最低价时必填的原因；选中最低价为 null。 */
  rfqNonLowestReason: string | null;
  /** 审批通过后申请人确认已安排采购的时间；未确认前不进入提报销。 */
  purchaseArrangedAt: string | null;
  consumedByExpenseId: string | null;
  /** 最近一次驳回理由。重新提交或取消后清空；已取消及其他终态不再展示。 */
  rejectReason: string | null;
  /**
   * 与请购行相同的项次。传入 lines 时金额为各栏数量 × 预估单价之和。
   * 只传金额的旧接口为 []。
   */
  lines: PrLine[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

/**
 * 报销的一栏。一栏对应一张发票号码。
 * images 是发票附件；itemImages 是品项贴图。两者都用请购贴图的类型和大小规则。
 * 只传发票号码的旧接口品名为空、数量为 0，金额仍用抬头。
 */
export interface ExpenseLine {
  invoiceNo: string;
  images: PrLineImage[];
  itemName: string;
  spec: string;
  purchaseUrl: string;
  qty: number;
  estUnitPrice: string;
  estAmount: string;
  category: AdminCategory;
  itemImages: PrLineImage[];
}

/** 事前比价：员工垫付前，行政按市场报价核对申请金额是否合理，每家可挂报价单。 */
export interface PreQuote {
  id: string;
  vendorName: string;
  amount: string;
  note: string | null;
  files: DocFile[];
}

export interface ExpenseClaim {
  id: string;
  docNo: string;
  companyCode: CompanyCode;
  currency: CurrencyCode;
  amount: string;
  status: ExpenseStatus;
  applicantId: string;
  deptId: string;
  purpose: string;
  /** Q5。提交时必须指向已批准 PRE。 */
  preApprovalId: string;
  /** 与 lines 的发票号码一致。未取消前占用，取消后释放。 */
  invoiceNos: string[];
  lines: ExpenseLine[];
  employeeAccount: string;
  deptApproverId: string | null;
  ticketCheckerId: string | null;
  /** 审票后是否再上总经理（报销金额达总经理档）。财务加签在事前单上，不在这里。 */
  ceoGate: Gate;
  ceoApproverId: string | null;
  payerId: string | null;
  paidAt: string | null;
  bankRef: string | null;
  /** 最近一次驳回理由。重新提交或取消后清空；已取消及其他终态不再展示。 */
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /** 打款回单：出纳转账给员工后的凭证。 */
  files: DocFile[];
  /** 证明材料：付款记录、订单截图、聊天记录等申请人提交的补充凭证。 */
  proofFiles: DocFile[];
  /**
   * 员工预付：事前批准的垫付金额。付款口径按「员工预付 − 报销」记，
   * 差额为正表示员工垫得多、需退回；为负表示报销超预付、公司补付。
   */
  advanceAmount: string;
  /** 打款时算出的差额（员工预付 − 报销），带负号表示公司补付。 */
  advanceDiff: string;
  /** 申请（事前或报销）时品类与限额不一致及申请人的确认。 */
  capexConflict: CapexConflict | null;
  /** 收货后处理与公司采购一致：unset 未判定；asset 需建卡；expense 费用化或低值入库二选一。 */
  disposition: "unset" | "asset" | "expense";
  dispositionMode: "asset" | "expense" | "inventory" | null;
  dispositionDone: boolean;
  /** 费用化 / 低值入库都必须记领用人：谁拿走、谁在用。 */
  dispositionRecipientId: string | null;
  /** 低值入库 stub 回执。无真实 erp-pro 调用。 */
  erpInboundRefs: string[];
}

export interface AuditLog {
  id: string;
  entity:
    | "PR"
    | "PO"
    | "GRN"
    | "INV"
    | "MATCH"
    | "PAY"
    | "ASSET"
    | "INVT"
    | "WH"
    | "USER"
    | "PREPAY"
    | "SETTLE"
    | "REFUND"
    | "CHASE"
    | "RECLAIM"
    | "PRE"
    | "EXP"
    | "BUDGET"
    | "SETTING";
  entityId: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorId: string;
  at: string;
  comment: string;
  skipped: boolean;
  skippedReason?: string;
  sodViolationCode?: "S1" | "S2" | "S3" | "S4" | "S5";
}

/**
 * 当前用户的待办。驳回后单据进入申请人队列，不再留在驳回人的审批队列。
 * 每一步都要能落到某个角色的待办里，否则单据会卡在没人看见的状态。
 */
export interface TodoItem {
  entity: "PR" | "PREPAY" | "PRE" | "EXP" | "PO" | "PAY";
  id: string;
  docNo: string;
  status: string;
  applicantId: string;
  title: string;
  amount: string;
  currency: CurrencyCode;
  rejectReason: string | null;
  /** applicant：申请人处理；dept / finance / ceo：待该角色审批；admin / cashier：待办理。 */
  queue: "applicant" | "dept" | "finance" | "ceo" | "admin" | "cashier";
  /** 这一步在流程里的名字，如「①-P5 批准预付」。 */
  step: string;
  /** 能一键办完的动作键；没有就由页面跳到单据卡片里填表。 */
  action?: string;
  actionLabel?: string;
  /** 退回/驳回动作键，需要填理由。 */
  rejectAction?: string;
}

export interface CreatePrInput {
  /** 省略时按币种推导：CNY→SZ，HKD→HK。 */
  companyCode?: string;
  currency: string;
  deptId: string;
  purpose: string;
  capexHint?: boolean;
  /** 品类与资本化档不一致时申请人的确认：asset 按固资建卡 / expense 按费用化与低值入库。 */
  capexChoice?: unknown;
  budgetId?: string | null;
  lines: Array<{
    itemName: string;
    spec?: string;
    purchaseUrl?: string;
    qty: number;
    estUnitPrice: string;
    category: string;
    images?: Array<{ id?: string; name?: string; dataUrl?: string }>;
  }>;
}

export interface QuoteInput {
  vendorName: string;
  /** 兼容旧调用：给了也以行项数量 × 单价计算为准。 */
  amount?: string;
  leadTimeDays: number;
  selected: boolean;
  /** 逐行报价数量与单价，行数必须与请购行一致。 */
  lines: Array<{ qty: number; unitPrice: string }>;
  /** 报价单附件：报价单 PDF、报价邮件截图、聊天记录等，最多 3 个。 */
  files?: unknown;
}
