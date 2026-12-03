import type { ImageMime } from "../domain/images.js";
import type { Role } from "../domain/roles.js";
import type {
  AssetCard,
  AuditLog,
  BudgetHold,
  ExpenseClaim,
  Grn,
  InventoryItem,
  InvoiceRegister,
  MatchSheet,
  OverdueChase,
  Payment,
  PreApproval,
  PrepayReclaim,
  PrepayRefund,
  PrepayRequest,
  PrepaySettle,
  PurchaseOrder,
  PurchaseRequisition,
  QuoteCompare,
  RoleAssignment,
  User,
  Vendor,
  Warehouse,
} from "../domain/types.js";

/** 进程内存储。嵌入宿主时可以换成同一套仓储接口，不绑定 Canvas。 */
export class MemoryStore {
  readonly users = new Map<string, User>();
  readonly userIdByUc = new Map<string, string>();
  readonly prs = new Map<string, PurchaseRequisition>();
  readonly pos = new Map<string, PurchaseOrder>();
  readonly grns = new Map<string, Grn>();
  readonly invoices = new Map<string, InvoiceRegister>();
  readonly matches = new Map<string, MatchSheet>();
  readonly payments = new Map<string, Payment>();
  readonly prepays = new Map<string, PrepayRequest>();
  readonly settles = new Map<string, PrepaySettle>();
  readonly refunds = new Map<string, PrepayRefund>();
  readonly chases = new Map<string, OverdueChase>();
  readonly reclaims = new Map<string, PrepayReclaim>();
  readonly pres = new Map<string, PreApproval>();
  readonly expenses = new Map<string, ExpenseClaim>();
  readonly assets = new Map<string, AssetCard>();
  readonly inventory = new Map<string, InventoryItem>();
  readonly budgetHolds = new Map<string, BudgetHold>();
  readonly vendors = new Map<string, Vendor>();
  readonly quotes = new Map<string, QuoteCompare>();
  readonly warehouses = new Map<string, Warehouse>();
  /** 请购行贴图字节。单据上只保存 id 与元数据。 */
  readonly images = new Map<string, { mime: ImageMime; bytes: Buffer; name: string }>();
  readonly audits: AuditLog[] = [];
  roleAssignments: RoleAssignment[] = [];
  private seq = 0;

  constructor() {
    // 仓库是主数据，先给一组可选的默认仓；不影响单据的进程内存储约定。
    const seeded: Array<Omit<Warehouse, "createdAt">> = [
      { id: "WH-001", name: "行政仓库", location: "3F 东侧", companyCode: "SZ", active: true },
      { id: "WH-002", name: "前台备品柜", location: "1F 前台", companyCode: "SZ", active: true },
      { id: "WH-003", name: "实验室工具柜", location: "5F 实验室", companyCode: "SZ", active: true },
      { id: "WH-004", name: "香港行政仓", location: "HK Office", companyCode: "HK", active: true },
    ];
    for (const row of seeded) {
      this.warehouses.set(row.id, { ...row, createdAt: "2026-12-01T00:00:00.000Z" });
    }
  }

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${String(this.seq).padStart(4, "0")}`;
  }

  addUser(user: User): void {
    if (this.userIdByUc.has(user.ucUserId)) {
      throw new Error(`duplicate uc_user_id ${user.ucUserId}`);
    }
    this.users.set(user.id, user);
    this.userIdByUc.set(user.ucUserId, user.id);
  }

  replaceRoles(userId: string, roles: Role[], assignedBy: string | null, at: string): void {
    this.roleAssignments = this.roleAssignments.filter((row) => row.userId !== userId);
    for (const role of roles) {
      this.roleAssignments.push({
        id: this.nextId("ROLE"),
        userId,
        role,
        assignedBy,
        assignedAt: at,
      });
    }
  }

  rolesOf(userId: string): Role[] {
    return this.roleAssignments.filter((row) => row.userId === userId).map((row) => row.role);
  }

  upsertVendor(name: string): Vendor {
    for (const vendor of this.vendors.values()) {
      if (vendor.name === name) return vendor;
    }
    const vendor = { id: this.nextId("VEN"), name };
    this.vendors.set(vendor.id, vendor);
    return vendor;
  }

  quoteByPr(prId: string): QuoteCompare | undefined {
    for (const quote of this.quotes.values()) {
      if (quote.prId === prId) return quote;
    }
    return undefined;
  }

  grnsByPo(poId: string): Grn[] {
    return [...this.grns.values()].filter((row) => row.poId === poId);
  }

  /** 正式进项票。形式发票不在这里返回。 */
  invoiceByPo(poId: string): InvoiceRegister | undefined {
    for (const invoice of this.invoices.values()) {
      if (invoice.poId === poId && invoice.kind === "formal" && invoice.status !== "cancelled") return invoice;
    }
    return undefined;
  }

  matchByPo(poId: string): MatchSheet | undefined {
    for (const match of this.matches.values()) {
      if (match.poId === poId && match.status !== "reset") return match;
    }
    return undefined;
  }

  paymentByPo(poId: string): Payment | undefined {
    for (const payment of this.payments.values()) {
      if (payment.poId === poId) return payment;
    }
    return undefined;
  }

  /** 已驳回的付款不阻止同一采购单重新发起。 */
  activePaymentByPo(poId: string): Payment | undefined {
    for (const payment of this.payments.values()) {
      if (payment.poId === poId && payment.status !== "rejected") return payment;
    }
    return undefined;
  }

  /** 未驳回、未取消的预付。一单 PO 同时只允许一张。 */
  livePrepayByPo(poId: string): PrepayRequest | undefined {
    for (const prepay of this.prepays.values()) {
      if (prepay.poId === poId && prepay.status !== "rejected" && prepay.status !== "cancelled") return prepay;
    }
    return undefined;
  }

  settleByPrepay(prepayId: string): PrepaySettle | undefined {
    for (const settle of this.settles.values()) {
      if (settle.prepayId === prepayId && settle.status !== "reset") return settle;
    }
    return undefined;
  }

  refundByPrepay(prepayId: string): PrepayRefund | undefined {
    for (const refund of this.refunds.values()) {
      if (refund.prepayId === prepayId && refund.status !== "rejected") return refund;
    }
    return undefined;
  }

  chasesByPrepay(prepayId: string): OverdueChase[] {
    return [...this.chases.values()]
      .filter((row) => row.prepayId === prepayId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  }

  budgetHoldsFor(sourceEntity: "PR" | "PO", sourceId: string): BudgetHold[] {
    return [...this.budgetHolds.values()].filter(
      (row) => row.sourceEntity === sourceEntity && row.sourceId === sourceId,
    );
  }

  assetByPo(poId: string): AssetCard | undefined {
    for (const card of this.assets.values()) {
      if (card.poId === poId) return card;
    }
    return undefined;
  }

  reclaimByPrepay(prepayId: string): PrepayReclaim | undefined {
    for (const reclaim of this.reclaims.values()) {
      if (reclaim.prepayId === prepayId && reclaim.status !== "rejected") return reclaim;
    }
    return undefined;
  }
}
