import { parseCategory, type AdminCategory } from "../domain/categories.js";
import {
  decodeDocFiles,
  docFileExtension,
  MAX_DOC_FILES,
  type DecodedDocFile,
} from "../domain/doc-files.js";
import { DomainError } from "../domain/errors.js";
import {
  decodeLineImages,
  imageExtension,
  MAX_LINE_IMAGES,
  type DecodedLineImage,
  type ImageMime,
} from "../domain/images.js";
import {
  addAmount,
  compareAmount,
  formatAmount,
  formatRatio,
  lineAmount,
  parseAmount,
  parseQty,
  subtractAmount,
  withinRatio,
} from "../domain/money.js";
import {
  emptyPolicies,
  GATE_POLICY_LABELS,
  isGatePolicy,
  isPolicyKey,
  POLICY_LABELS,
  type GatePolicy,
  type PolicyConfig,
  type PolicyKey,
} from "../domain/policies.js";
import { canManageWarehouse, isRole, type Role } from "../domain/roles.js";
import {
  approvalBand,
  companyForCurrency,
  isThresholdKey,
  THRESHOLD_LABELS,
  currencyForCompany,
  prepayThresholdKey,
  reimburseCeoThresholdKey,
  reimburseThresholdKey,
  paymentCeoThresholdKey,
  thresholdKey,
  type ApprovalBand,
  type CurrencyCode,
  type PrepayPolicy,
  type PrepayThresholdKind,
  type ThresholdConfig,
  type ThresholdKey,
  type ThresholdKind,
} from "../domain/thresholds.js";
import type {
  AssetCard,
  AuditLog,
  BudgetHold,
  BudgetReleaseReason,
  CapexChoice,
  CapexConflict,
  ChaseOutcome,
  CompanyCode,
  CreatePrInput,
  Dp2Result,
  ExpenseClaim,
  ExpenseLine,
  Grn,
  InventoryItem,
  InventoryIssue,
  InvoiceRegister,
  MatchSheet,
  OverdueChase,
  OverdueListItem,
  Payment,
  PaymentTerms,
  PreApproval,
  DocFile,
  PrepayAttachment,
  PrepayFile,
  PrepayReclaim,
  PrepayRefund,
  PrepayRequest,
  PrepaySettle,
  PrLine,
  PrLineImage,
  PublicUser,
  PurchaseOrder,
  PurchaseRequisition,
  QuoteCompare,
  QuoteInput,
  QuoteLine,
  VendorQuote,
  TodoItem,
  User,
  Vendor,
  Warehouse,
} from "../domain/types.js";
import type { ErpProInboundPort } from "../erp/inbound.js";
import { displayNameFromProfile, type OidcUserProfile } from "../oidc/client.js";
import { MemoryStore } from "../store/memory.js";

export interface ServiceDeps {
  store: MemoryStore;
  thresholds: ThresholdConfig;
  /** 审批关卡开关。缺省全部 auto，与只按阈值判断时一致。 */
  policies?: PolicyConfig;
  prepayPolicy: PrepayPolicy;
  erp: ErpProInboundPort;
  clock?: () => Date;
  /** 设置管理员保存阈值或开关后由宿主持久化。抛错就不落内存，保持旧值。 */
  persistSettings?: (state: { thresholds: ThresholdConfig; policies: PolicyConfig }) => void;
  /** 旧宿主兼容：只关心阈值变更时用这个。 */
  persistThresholds?: (config: ThresholdConfig) => void;
}

interface ExpenseLineDraft {
  invoiceNo: string;
  images: unknown;
  itemized: boolean;
  itemName?: unknown;
  spec?: unknown;
  purchaseUrl?: unknown;
  qty?: unknown;
  estUnitPrice?: unknown;
  category?: unknown;
  itemImages?: unknown;
}

/** 去向与预付核销结果在审计意见里说人话，不甩内部代码。 */
const DISPOSITION_TEXT: Record<string, string> = {
  asset: "固定资产",
  expense: "费用化",
  unset: "未定",
};

const DP2_TEXT: Record<string, string> = {
  equal: "预付等于票额，直接关闭",
  short: "预付小于票额，差额待付尾款",
  over: "预付大于票额，差额待退款或挂账",
};

const EXPENSE_ITEM_KEYS = [
  "itemName",
  "spec",
  "purchaseUrl",
  "qty",
  "estUnitPrice",
  "category",
  "itemImages",
] as const;

/**
 * 路径①货到付款 / 月结 / 预付（①-P*）/ 例外（①-E*）与路径②报销。
 * 状态以 docs/02、docs/03、docs/04、docs/06 为准。
 * SoD 在迁移前拒绝，不提供绕过。
 * Q5：require_pre_approval 固定为 true，没有配置开关。
 * Q7：低值易耗仍走路径①。Q8：请购软占用，PO 硬占用，驳回/取消/关闭释放。
 * S4：资产卡建卡人不得担任保管人。
 * 不做金蝶回写。入库仍走行政物资 stub。
 */
export class ProcurementService {
  private readonly store: MemoryStore;
  private thresholds: ThresholdConfig;
  private readonly prepayPolicy: PrepayPolicy;
  private readonly erp: ErpProInboundPort;
  private readonly clock: () => Date;
  private policies: PolicyConfig;
  private readonly persistSettings: ((state: { thresholds: ThresholdConfig; policies: PolicyConfig }) => void) | null;

  constructor(deps: ServiceDeps) {
    this.store = deps.store;
    this.thresholds = deps.thresholds;
    this.policies = deps.policies ?? emptyPolicies();
    this.prepayPolicy = deps.prepayPolicy;
    this.erp = deps.erp;
    this.clock = deps.clock ?? (() => new Date());
    this.persistSettings = deps.persistSettings
      ?? (deps.persistThresholds
        ? (state) => deps.persistThresholds?.(state.thresholds)
        : null);
  }

  upsertFromOidc(profile: OidcUserProfile): User {
    const ucUserId = String(profile.sub ?? "").trim();
    if (!ucUserId) this.fail("OIDC_INVALID_SUBJECT", "userinfo 缺少 sub", 400);
    const existingId = this.store.userIdByUc.get(ucUserId);
    const now = this.now();
    if (existingId) {
      const existing = this.store.users.get(existingId)!;
      existing.displayName = displayNameFromProfile(profile);
      existing.email = profile.email ?? existing.email;
      existing.username = profile.username ?? profile.preferred_username ?? existing.username;
      existing.updatedAt = now;
      return existing;
    }
    const user: User = {
      id: this.store.nextId("USR"),
      ucUserId,
      displayName: displayNameFromProfile(profile),
      email: profile.email ?? null,
      username: profile.username ?? profile.preferred_username ?? null,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    this.store.addUser(user);
    this.audit({
      entity: "USER",
      entityId: user.id,
      fromStatus: null,
      toStatus: "pending",
      actorId: user.id,
      comment: "OIDC 首次登录，等待应用内授予角色",
      skipped: false,
    });
    return user;
  }

  setRoles(actorId: string, targetUserId: string, roles: string[]): PublicUser {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const target = this.store.users.get(targetUserId);
    if (!target) this.fail("NOT_FOUND", "用户不存在", 404);
    const unique: Role[] = [];
    for (const role of roles) {
      if (!isRole(role)) this.fail("INVALID_ROLE", `未知角色 ${role}`);
      if (!unique.includes(role)) unique.push(role);
    }
    const now = this.now();
    this.store.replaceRoles(target.id, unique, actor.id, now);
    target.status = unique.length > 0 ? "active" : "pending";
    target.updatedAt = now;
    this.audit({
      entity: "USER",
      entityId: target.id,
      fromStatus: null,
      toStatus: target.status,
      actorId: actor.id,
      comment: `更新角色：${unique.join(",") || "（清空）"}`,
      skipped: false,
    });
    return this.publicUser(target);
  }

  /** 当前生效的阈值快照。设置页与 /api/meta 都读这里，避免启动时快照过期。 */
  thresholdSnapshot(): ThresholdConfig {
    return { ...this.thresholds };
  }

  /** 当前生效的审批关卡开关。 */
  policySnapshot(): PolicyConfig {
    return { ...this.policies };
  }

  /** 设置管理员读整页规则：金额阈值 + 关卡开关。 */
  settingsView(actorId: string): {
    thresholds: ThresholdConfig;
    labels: Record<ThresholdKey, string>;
    policies: PolicyConfig;
    policyLabels: Record<PolicyKey, string>;
    gatePolicyLabels: Record<GatePolicy, string>;
  } {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "settings");
    return {
      thresholds: this.thresholdSnapshot(),
      labels: { ...THRESHOLD_LABELS },
      policies: this.policySnapshot(),
      policyLabels: { ...POLICY_LABELS },
      gatePolicyLabels: { ...GATE_POLICY_LABELS },
    };
  }

  /** 兼容旧接口名。 */
  thresholdSettings(actorId: string): ReturnType<ProcurementService["settingsView"]> {
    return this.settingsView(actorId);
  }

  /**
   * 系统管理员改限额。null 或空串表示恢复「未配置」，不套默认金额。
   * 先持久化成功再换内存值，写文件失败就保持旧值。
   */
  updateThresholds(actorId: string, input: Record<string, unknown>): ThresholdConfig {
    return this.updateSettings(actorId, { values: input }).thresholds;
  }

  /** 系统管理员改关卡开关（auto / always / skip）。不改金额，只决定这一步要不要走。 */
  updatePolicies(actorId: string, input: Record<string, unknown>): PolicyConfig {
    return this.updateSettings(actorId, { policies: input }).policies;
  }

  /**
   * 设置页一次保存金额与开关。两部分分别校验，任何一项不合法都整单拒绝，
   * 避免出现「金额写进去了、开关没写」的半套规则。
   */
  updateSettings(
    actorId: string,
    input: { values?: Record<string, unknown>; policies?: Record<string, unknown> },
  ): { thresholds: ThresholdConfig; policies: PolicyConfig } {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "settings");
    const before = { thresholds: this.thresholds, policies: this.policies };
    const nextThresholds: ThresholdConfig = { ...before.thresholds };
    const nextPolicies: PolicyConfig = { ...before.policies };
    const changedThresholds: ThresholdKey[] = [];
    const changedPolicies: PolicyKey[] = [];

    const values = input.values ?? {};
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      this.fail("INVALID_INPUT", "values 必须是对象");
    }
    for (const [key, raw] of Object.entries(values)) {
      if (!isThresholdKey(key)) this.fail("INVALID_THRESHOLD_KEY", `未知限额 ${key}`);
      const cleared = raw == null || (typeof raw === "string" && raw.trim() === "");
      if (cleared) {
        if (nextThresholds[key] !== null) {
          nextThresholds[key] = null;
          changedThresholds.push(key);
        }
        continue;
      }
      if (typeof raw !== "string" && typeof raw !== "number") {
        this.fail("INVALID_AMOUNT", `${key} 必须是金额`);
      }
      const text = String(raw).trim();
      let minor: bigint;
      try {
        minor = parseAmount(text);
      } catch {
        this.fail("INVALID_AMOUNT", `${key} 金额格式无效`);
      }
      if (minor <= 0n) this.fail("INVALID_AMOUNT", `${key} 必须大于 0`);
      const normalized = formatAmount(minor);
      if (nextThresholds[key] !== normalized) {
        nextThresholds[key] = normalized;
        changedThresholds.push(key);
      }
    }

    const policies = input.policies ?? {};
    if (!policies || typeof policies !== "object" || Array.isArray(policies)) {
      this.fail("INVALID_INPUT", "policies 必须是对象");
    }
    for (const [key, raw] of Object.entries(policies)) {
      if (!isPolicyKey(key)) this.fail("INVALID_POLICY_KEY", `未知开关 ${key}`);
      const text = String(raw ?? "").trim();
      if (!isGatePolicy(text)) {
        this.fail("INVALID_POLICY", `${key} 只能是 auto / always / skip`);
      }
      if (nextPolicies[key] !== text) {
        nextPolicies[key] = text;
        changedPolicies.push(key);
      }
    }

    if (!changedThresholds.length && !changedPolicies.length) {
      return { thresholds: this.thresholdSnapshot(), policies: this.policySnapshot() };
    }
    this.persistSettings?.({ thresholds: nextThresholds, policies: nextPolicies });
    this.thresholds = nextThresholds;
    this.policies = nextPolicies;
    for (const key of changedThresholds) {
      this.audit({
        entity: "SETTING",
        entityId: key,
        fromStatus: before.thresholds[key] ?? "unset",
        toStatus: nextThresholds[key] ?? "unset",
        actorId: actor.id,
        comment: `限额变更 ${THRESHOLD_LABELS[key]}（${key}）：${before.thresholds[key] ?? "未配置"} → ${nextThresholds[key] ?? "未配置"}`,
        skipped: false,
      });
    }
    for (const key of changedPolicies) {
      this.audit({
        entity: "SETTING",
        entityId: key,
        fromStatus: before.policies[key],
        toStatus: nextPolicies[key],
        actorId: actor.id,
        comment: `审批开关变更 ${POLICY_LABELS[key]}（${key}）：${GATE_POLICY_LABELS[before.policies[key]]} → ${GATE_POLICY_LABELS[nextPolicies[key]]}`,
        skipped: false,
      });
    }
    return { thresholds: this.thresholdSnapshot(), policies: this.policySnapshot() };
  }

  publicUser(user: User): PublicUser {
    return {
      id: user.id,
      ucUserId: user.ucUserId,
      displayName: user.displayName,
      email: user.email,
      username: user.username,
      status: user.status,
      roles: this.store.rolesOf(user.id),
    };
  }

  listUsers(): PublicUser[] {
    return [...this.store.users.values()].map((user) => this.publicUser(user));
  }

  userByUc(ucUserId: string): User {
    const id = this.store.userIdByUc.get(ucUserId);
    if (!id) this.fail("NOT_FOUND", "本地用户不存在", 404);
    return this.store.users.get(id)!;
  }

  createPr(actorId: string, input: CreatePrInput): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "applicant");
    const currency = this.currency(input.currency);
    const companyCode = this.companyFromInput(input.companyCode, currency);
    this.assertCompanyCurrency(companyCode, currency);
    const deptId = this.requiredText(input.deptId, "部门");
    const purpose = this.requiredText(input.purpose, "事由");
    const budgetId = this.budgetId(input.budgetId);
    const lines = this.buildPrLines(input.lines, new Map());
    let amount = "0.00";
    for (const line of lines) amount = addAmount(amount, line.estAmount);
    // 申请人确认按固资建卡：品类同步改成固资，之后按固资规则走，不再重复提示。
    const capex = this.resolveCapexForLines({
      actor,
      currency,
      amount,
      rawChoice: input.capexChoice,
      previous: null,
      lines,
    });
    const capexConflict = capex.conflict;
    const docType = lines.every((line) => line.category === "low_value") ? "low_value" : "standard";
    const now = this.now();
    const id = this.store.nextId("PR");
    const pr: PurchaseRequisition = {
      id,
      docNo: id,
      companyCode,
      currency,
      amount,
      status: "draft",
      applicantId: actor.id,
      deptId,
      purpose,
      capexHint: Boolean(input.capexHint),
      capexConflict,
      budgetId,
      reserveStatus: "none",
      deptApproverId: null,
      financeApproverId: null,
      ceoApproverId: null,
      financeGate: "pending",
      ceoGate: "pending",
      rfqRequired: null,
      rfqWaiverKind: null,
      rfqWaived: false,
      waiveReason: null,
      rejectReason: null,
      docType,
      procurementClass: "admin_non_production",
      lines,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.prs.set(pr.id, pr);
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: null,
      toStatus: "draft",
      actorId: actor.id,
      comment: "创建请购草稿" + capex.note,
      skipped: false,
    });
    return clone(pr);
  }

  /**
   * 申请人修改草稿或已驳回请购。金额、品类、关卡和占用按创建时的初值重算，
   * 驳回理由保留到重新提交成功。
   */
  updatePr(
    actorId: string,
    prId: string,
    input: {
      companyCode?: string;
      currency?: string;
      deptId: string;
      purpose: string;
      capexHint?: boolean;
      capexChoice?: unknown;
      budgetId?: string | null;
      lines: CreatePrInput["lines"];
    },
  ): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertDocOwner(actor, pr.applicantId, "请购");
    this.assertDraftOrRejected(pr.status, "请购");
    this.assertSameCompanyCurrency(pr.companyCode, pr.currency, input.companyCode, input.currency);
    const deptId = this.requiredText(input.deptId, "部门");
    const purpose = this.requiredText(input.purpose, "事由");
    const budgetId = input.budgetId === undefined ? pr.budgetId : this.budgetId(input.budgetId);
    const retainable = this.imageIndex(pr.lines);
    const previousIds = [...retainable.keys()];
    const lines = this.buildPrLines(input.lines, retainable);
    let amount = "0.00";
    for (const line of lines) amount = addAmount(amount, line.estAmount);
    const capex = this.resolveCapexForLines({
      actor,
      currency: pr.currency,
      amount,
      rawChoice: input.capexChoice,
      previous: pr.capexConflict,
      lines,
    });
    const capexConflict = capex.conflict;
    pr.deptId = deptId;
    pr.purpose = purpose;
    pr.capexHint = input.capexHint === undefined ? pr.capexHint : Boolean(input.capexHint);
    pr.budgetId = budgetId;
    pr.capexConflict = capexConflict;
    pr.lines = lines;
    pr.amount = amount;
    pr.docType = lines.every((line) => line.category === "low_value") ? "low_value" : "standard";
    this.resetPrFinanceSnapshot(pr);
    pr.updatedAt = this.now();
    this.forgetImages(previousIds);
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: pr.status,
      toStatus: pr.status,
      actorId: actor.id,
      comment: (pr.status === "rejected" ? "按驳回意见修改请购，尚未重新提交" : "修改请购草稿") + capex.note,
      skipped: false,
    });
    return clone(pr);
  }

  submitPr(actorId: string, prId: string, input: { capexChoice?: unknown } = {}): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertApplicant(actor, pr);
    const from = pr.status;
    this.assertDraftOrRejected(from, "请购");
    const capex = this.resolveCapexForLines({
      actor,
      currency: pr.currency,
      amount: pr.amount,
      rawChoice: input.capexChoice,
      previous: pr.capexConflict,
      lines: pr.lines,
    });
    const capexConflict = capex.conflict;
    // 按固资建卡确认后品类已改成固资，低值单据随之变成标准单据。
    pr.docType = pr.lines.every((line) => line.category === "low_value") ? "low_value" : "standard";
    this.openHold(actor, {
      budgetId: pr.budgetId,
      companyCode: pr.companyCode,
      currency: pr.currency,
      amount: pr.amount,
      kind: "soft",
      sourceEntity: "PR",
      sourceId: pr.id,
      linkedPrId: pr.id,
    });
    if (from === "rejected") this.clearPrApproval(pr);
    pr.capexConflict = capexConflict;
    pr.rejectReason = null;
    pr.status = "submitted";
    pr.reserveStatus = "soft";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: from,
      toStatus: "submitted",
      actorId: actor.id,
      comment: (from === "rejected" ? "驳回后重新提交；Q8 软占用" : "提交请购；Q8 软占用") + capex.note,
      skipped: false,
    });
    return clone(pr);
  }

  approveDept(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "submitted", "请购");
    this.requireRole(actor, "dept");
    if (actor.id === pr.applicantId) {
      this.sod(actor, "PR", pr.id, pr.status, "S3", "申请人不得担任部门审批人");
    }
    const lowValue = pr.docType === "low_value";
    const financePolicy = this.policies.GATE_PR_FINANCE;
    const ceoPolicy = this.policies.GATE_PR_CEO;
    // 只有「按金额」的关卡才需要读阈值；全强制或全跳过时不要求先配数字。
    const needBand = !lowValue && (financePolicy === "auto" || ceoPolicy === "auto");
    const band = needBand
      ? approvalBand(
          pr.amount,
          this.readThreshold(pr.currency, "fin"),
          this.readThreshold(pr.currency, "ceo"),
          thresholdKey(pr.currency, "fin"),
          thresholdKey(pr.currency, "ceo"),
        )
      : null;
    const financeRequired = lowValue ? false : this.gateRequired(financePolicy, band, "fin");
    const ceoRequired = lowValue ? false : this.gateRequired(ceoPolicy, band, "ceo");
    // 没有后续审批就会立刻进入比价判断，阈值缺失时不能先改状态。低值单据不读这三档。
    if (
      !lowValue
      && !financeRequired
      && !ceoRequired
      && this.policies.GATE_RFQ === "auto"
    ) {
      this.readThreshold(pr.currency, "rfq");
    }
    pr.deptApproverId = actor.id;
    pr.status = "dept_approved";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "submitted",
      toStatus: "dept_approved",
      actorId: actor.id,
      comment: this.note("部门审批通过", comment),
      skipped: false,
    });
    if (lowValue) {
      pr.financeGate = "skipped";
      pr.ceoGate = "skipped";
      this.skipGate(
        pr,
        actor,
        "dept_approved",
        "finance_approved",
        "低值易耗按简化低额矩阵跳过财务加签",
        "low_value_matrix",
      );
      this.skipGate(
        pr,
        actor,
        "finance_approved",
        "ceo_approved",
        "低值易耗按简化低额矩阵跳过总经理",
        "low_value_matrix",
      );
      this.enterSourcing(pr, actor, "dept_approved");
      return clone(pr);
    }
    if (financeRequired) {
      pr.financeGate = "required";
      pr.ceoGate = ceoRequired ? "required" : "skipped";
      return clone(pr);
    }
    pr.financeGate = "skipped";
    this.skipGate(
      pr,
      actor,
      "dept_approved",
      "finance_approved",
      financePolicy === "skip" ? "系统设置关闭财务加签，跳过" : "未达财务阈，跳过",
      financePolicy === "skip" ? "policy_skip" : "below_threshold",
    );
    if (ceoRequired) {
      pr.ceoGate = "required";
      return clone(pr);
    }
    pr.ceoGate = "skipped";
    this.skipGate(
      pr,
      actor,
      "finance_approved",
      "ceo_approved",
      ceoPolicy === "skip" ? "系统设置关闭总经理审批，跳过" : "未达总经理阈，跳过",
      ceoPolicy === "skip" ? "policy_skip" : "below_threshold",
    );
    this.enterSourcing(pr, actor, "dept_approved");
    return clone(pr);
  }

  rejectDept(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "submitted", "请购");
    this.requireRole(actor, "dept");
    if (actor.id === pr.applicantId) {
      this.sod(actor, "PR", pr.id, pr.status, "S3", "申请人不得担任部门审批人");
    }
    const reason = this.rejectReasonText(comment);
    this.releaseSoft(actor, pr, "pr_rejected");
    pr.status = "rejected";
    pr.rejectReason = reason;
    pr.deptApproverId = actor.id;
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "submitted",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("部门驳回；释放软占用", reason),
      skipped: false,
    });
    return clone(pr);
  }

  rejectFinance(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "dept_approved", "请购");
    if (pr.financeGate !== "required") this.fail("INVALID_STATE", "当前请购不需要财务加签", 409);
    this.requireRole(actor, "finance");
    const reason = this.rejectReasonText(comment);
    this.releaseSoft(actor, pr, "pr_rejected");
    pr.status = "rejected";
    pr.rejectReason = reason;
    pr.financeApproverId = actor.id;
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "dept_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务驳回；释放软占用", reason),
      skipped: false,
    });
    return clone(pr);
  }

  rejectCeo(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "finance_approved", "请购");
    if (pr.ceoGate !== "required") this.fail("INVALID_STATE", "当前请购不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    const reason = this.rejectReasonText(comment);
    this.releaseSoft(actor, pr, "pr_rejected");
    pr.status = "rejected";
    pr.rejectReason = reason;
    pr.ceoApproverId = actor.id;
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "finance_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("总经理驳回；释放软占用", reason),
      skipped: false,
    });
    return clone(pr);
  }

  cancelPr(actorId: string, prId: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertApplicant(actor, pr);
    const open = [
      "draft",
      "submitted",
      "dept_approved",
      "finance_approved",
      "ceo_approved",
      "sourcing",
      "ready_for_po",
      "rejected",
    ];
    if (!open.includes(pr.status)) {
      this.fail("INVALID_STATE", `请购状态是 ${pr.status}，不能取消`, 409);
    }
    const from = pr.status;
    if (pr.reserveStatus === "soft") this.releaseSoft(actor, pr, "pr_cancelled");
    pr.status = "cancelled";
    pr.rejectReason = null;
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: from === "draft"
        ? "取消草稿"
        : from === "rejected"
          ? "申请人取消已驳回请购"
          : "请购取消；释放软占用",
      skipped: false,
    });
    return clone(pr);
  }

  /** ①-6 前退回比价：已选完价但还没下单，行政可以退回去重选供应商。 */
  returnPrToSourcing(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.requireRole(actor, "admin");
    this.assertStatus(pr.status, "ready_for_po", "请购");
    const reason = this.rejectReasonText(comment);
    pr.status = "sourcing";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "ready_for_po",
      toStatus: "sourcing",
      actorId: actor.id,
      comment: this.note("退回比价，可重新比价或免比价", reason),
      skipped: false,
    });
    return clone(pr);
  }

  /** ①-5 退回申请人：比价阶段认为需求要改，退回后申请人可改单再交。 */
  returnPrToApplicant(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.requireRole(actor, "admin");
    if (pr.status !== "sourcing" && pr.status !== "ready_for_po") {
      this.fail("INVALID_STATE", `请购状态是 ${pr.status}，不能从比价退回申请人`, 409);
    }
    const reason = this.rejectReasonText(comment);
    const from = pr.status;
    this.releaseSoft(actor, pr, "pr_rejected");
    pr.status = "rejected";
    pr.rejectReason = reason;
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: from,
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("退回申请人；释放软占用", reason),
      skipped: false,
    });
    return clone(pr);
  }

  approveFinance(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "dept_approved", "请购");
    if (pr.financeGate !== "required") this.fail("INVALID_STATE", "当前请购不需要财务加签", 409);
    this.requireRole(actor, "finance");
    if (pr.ceoGate === "skipped" && this.policies.GATE_RFQ === "auto") {
      this.readThreshold(pr.currency, "rfq");
    }
    pr.financeApproverId = actor.id;
    pr.financeGate = "approved";
    pr.status = "finance_approved";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "dept_approved",
      toStatus: "finance_approved",
      actorId: actor.id,
      comment: this.note("财务加签通过", comment),
      skipped: false,
    });
    if (pr.ceoGate === "skipped") {
      this.skipGate(pr, actor, "finance_approved", "ceo_approved", "未达总经理阈，跳过");
      this.enterSourcing(pr, actor, "finance_approved");
    } else if (pr.ceoGate !== "required") {
      this.fail("INVALID_STATE", "总经理关卡状态异常", 409);
    }
    return clone(pr);
  }

  approveCeo(actorId: string, prId: string, comment?: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.assertStatus(pr.status, "finance_approved", "请购");
    if (pr.ceoGate !== "required") this.fail("INVALID_STATE", "当前请购不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    this.readThreshold(pr.currency, "rfq");
    pr.ceoApproverId = actor.id;
    pr.ceoGate = "approved";
    pr.status = "ceo_approved";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "finance_approved",
      toStatus: "ceo_approved",
      actorId: actor.id,
      comment: this.note("总经理审批通过", comment),
      skipped: false,
    });
    this.enterSourcing(pr, actor, "ceo_approved");
    return clone(pr);
  }

  recordRfq(
    actorId: string,
    prId: string,
    quotes: QuoteInput[],
    shortQuoteReason?: string,
    nonLowestReason?: string,
  ): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.requireRole(actor, "admin");
    this.assertStatus(pr.status, "sourcing", "请购");
    if (pr.rfqRequired !== true) this.fail("INVALID_STATE", "未达比价门槛，请填写免比价原因码", 409);
    if (this.store.quoteByPr(pr.id)) this.fail("INVALID_STATE", "比价已登记", 409);
    if (!Array.isArray(quotes) || quotes.length < 1) {
      this.fail("RFQ_QUOTES", "至少要登记 1 家报价", 422);
    }
    if (quotes.length > 10) {
      this.fail("RFQ_QUOTES", "最多登记 10 家报价", 422);
    }
    // 少于 3 家也能采购，但必须写清为什么（唯一供应商 / 指定品牌 / 市场只此一家…）。
    const shortReason = typeof shortQuoteReason === "string" ? shortQuoteReason.trim() : "";
    if (quotes.length < 3) {
      if (!shortReason) {
        this.fail(
          "RFQ_SHORT_REASON_REQUIRED",
          `只登记 ${quotes.length} 家报价时，必须说明为什么不足 3 家（如唯一供应商、指定品牌、市场只有这几家）`,
          422,
        );
      }
      if (shortReason.length > 200) {
        this.fail("RFQ_SHORT_REASON_REQUIRED", "不足 3 家的原因不要超过 200 字", 422);
      }
    }
    const names = new Set<string>();
    let selected = 0;
    let selectedName = "";
    let selectedQuote: VendorQuote | null = null;
    const seenFiles = new Set<string>();
    let fileCount = 0;
    const normalized = quotes.map((quote, quoteIndex) => {
      const vendorName = this.requiredText(quote.vendorName, "供应商");
      if (names.has(vendorName)) this.fail("RFQ_QUOTES", "供应商名称重复", 422);
      names.add(vendorName);
      if (!Number.isInteger(quote.leadTimeDays) || quote.leadTimeDays < 0) {
        this.fail("RFQ_QUOTES", "交期必须是非负整数天", 422);
      }
      // 比价必须按请购行逐行报数量与单价，行数不一致直接拒绝。
      if (!Array.isArray(quote.lines) || quote.lines.length !== pr.lines.length) {
        this.fail(
          "RFQ_LINES",
          `第 ${quoteIndex + 1} 家（${vendorName}）的比价明细要有 ${pr.lines.length} 行，与请购行数一致`,
          422,
        );
      }
      const lines: QuoteLine[] = pr.lines.map((line, index) => {
        const input = quote.lines[index];
        const qty = Number(input?.qty);
        if (!Number.isInteger(qty) || qty <= 0) {
          this.fail(
            "RFQ_QTY",
            `第 ${quoteIndex + 1} 家（${vendorName}）第 ${index + 1} 行数量必须是正整数`,
            422,
          );
        }
        const unitPrice = formatStored(input?.unitPrice);
        const amount = formatAmount(parseAmount(unitPrice) * BigInt(qty));
        return { itemName: line.itemName, qty, unitPrice, amount };
      });
      const amount = formatAmount(lines.reduce((sum, line) => sum + parseAmount(line.amount), 0n));
      // 报价佐证按家挂：报价单 PDF、邮件截图、聊天记录都收，最多 3 个。
      const files = this.resolveDocFiles(quote.files, new Map(), seenFiles, "quote");
      fileCount += files.length;
      if (quote.selected) {
        selected += 1;
        selectedName = vendorName;
        selectedQuote = {
          vendorName,
          amount,
          leadTimeDays: quote.leadTimeDays,
          selected: true,
          files,
          lines,
        };
      }
      return {
        vendorName,
        amount,
        leadTimeDays: quote.leadTimeDays,
        selected: Boolean(quote.selected),
        files,
        lines,
      };
    });
    if (selected !== 1) this.fail("RFQ_QUOTES", "必须且只能选定 1 家供应商", 422);
    // 选定的报价必须逐行对上申请数量，数量不符不许选定、更不许下推。
    const pickedQuote = selectedQuote as VendorQuote | null;
    const lowestAmount = normalized.reduce(
      (min, quote) => (parseAmount(quote.amount) < parseAmount(min) ? quote.amount : min),
      normalized[0]!.amount,
    );
    let keptNonLowestReason: string | null = null;
    if (pickedQuote) {
      for (const [index, line] of pr.lines.entries()) {
        const quoted = pickedQuote.lines[index];
        if (quoted.qty !== line.qty) {
          this.fail(
            "RFQ_QTY_MISMATCH",
            `选定供应商「${pickedQuote.vendorName}」第 ${index + 1} 行（${line.itemName}）报价数量 ${quoted.qty}，申请数量 ${line.qty}，数量必须一致`,
            422,
          );
        }
      }
      if (parseAmount(pickedQuote.amount) > parseAmount(pr.amount)) {
        this.fail(
          "RFQ_OVER_REQUEST",
          `选定报价 ${pickedQuote.amount} 超过申请金额 ${pr.amount}，请退回申请人调整申请金额后再比价`,
          422,
        );
      }
      // 不是选的最低价：必须写清为什么（如交期、指定品牌、售后、质量），否则不许登记。
      if (parseAmount(pickedQuote.amount) > parseAmount(lowestAmount)) {
        const text = typeof nonLowestReason === "string" ? nonLowestReason.trim() : "";
        if (!text) {
          this.fail(
            "RFQ_NON_LOWEST_REASON_REQUIRED",
            `选定的「${pickedQuote.vendorName}」报价 ${pickedQuote.amount} 不是最低价（最低 ${lowestAmount}），必须填写未选最低价的原因`,
            422,
          );
        }
        if (text.length > 200) {
          this.fail("RFQ_NON_LOWEST_REASON_REQUIRED", "未选最低价的原因不要超过 200 字", 422);
        }
        keptNonLowestReason = text;
      }
    }
    const vendor = this.store.upsertVendor(selectedName);
    const id = this.store.nextId("RFQ");
    this.store.quotes.set(id, {
      id,
      prId: pr.id,
      quotes: normalized,
      selectedVendorId: vendor.id,
      comparerId: actor.id,
      createdAt: this.now(),
      shortQuoteReason: quotes.length < 3 ? shortReason : null,
      nonLowestReason: keptNonLowestReason,
    });
    const from = pr.status;
    pr.status = "ready_for_po";
    pr.updatedAt = this.now();
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: from,
      toStatus: "ready_for_po",
      actorId: actor.id,
      comment: (quotes.length < 3
        ? `${quotes.length} 家比价（不足 3 家：${shortReason}），选定 ${selectedName}`
        : `${quotes.length} 家比价，选定 ${selectedName}`)
        + (keptNonLowestReason
          ? `（非最低价 ${lowestAmount}，原因：${keptNonLowestReason}）`
          : "")
        + (fileCount ? `；附报价单附件 ${fileCount} 个` : ""),
      skipped: false,
    });
    return clone(pr);
  }

  waiveRfq(actorId: string, prId: string, reasonCode: string): PurchaseRequisition {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.requireRole(actor, "admin");
    this.assertStatus(pr.status, "sourcing", "请购");
    if (pr.rfqRequired !== false || !pr.rfqWaiverKind) {
      this.fail("RFQ_REQUIRED", "已达比价门槛，不能免比价", 409);
    }
    const reason = this.requiredText(reasonCode, "免比价原因码");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(reason)) {
      this.fail("INVALID_REASON", "免比价原因码仅允许字母、数字、下划线和连字符");
    }
    pr.rfqWaived = true;
    pr.waiveReason = reason;
    const from = pr.status;
    pr.status = "ready_for_po";
    pr.updatedAt = this.now();
    const skippedReason = pr.rfqWaiverKind === "low_value"
      ? "low_value_waiver"
      : pr.rfqWaiverKind === "policy_skip"
        ? "policy_skip"
        : "below_threshold";
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: from,
      toStatus: "ready_for_po",
      actorId: actor.id,
      comment: `免比价，原因码 ${reason}`,
      skipped: true,
      skippedReason,
    });
    return clone(pr);
  }

  issuePo(
    actorId: string,
    prId: string,
    input: { paymentTerms: string; paymentTermsDays?: number | null; vendorName?: string },
  ): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const pr = this.pr(prId);
    this.requireRole(actor, "admin");
    this.assertStatus(pr.status, "ready_for_po", "请购");
    const soft = this.openHoldOf("PR", pr.id, "soft");
    if (!soft) this.fail("BUDGET_HOLD_MISSING", "请购没有可转为硬占用的软占用", 409);
    const terms = this.paymentTerms(input.paymentTerms);
    let days: number | null = null;
    if (terms === "monthly") {
      const value = input.paymentTermsDays;
      if (!Number.isInteger(value) || value! < 1 || value! > 365) {
        this.fail("INVALID_TERMS", "月结必须填写 1 到 365 的账期天数");
      }
      days = value!;
    } else if (input.paymentTermsDays != null) {
      this.fail("INVALID_TERMS", "只有月结填写账期天数");
    }
    const quote = this.store.quoteByPr(pr.id);
    const pickedQuote = quote?.quotes.find((row) => row.selected) ?? null;
    let vendorId: string;
    if (quote) {
      vendorId = quote.selectedVendorId;
      // 下推前再核一次：比价数量必须等于申请数量，历史数据也不放过。
      if (pickedQuote) {
        for (const [index, line] of pr.lines.entries()) {
          const quoted = pickedQuote.lines?.[index];
          if (!quoted) break;
          if (quoted.qty !== line.qty) {
            this.fail(
              "RFQ_QTY_MISMATCH",
              `比价数量与申请数量不符：第 ${index + 1} 行（${line.itemName}）报价 ${quoted.qty}，申请 ${line.qty}，请退回比价改正`,
              422,
            );
          }
        }
        if (parseAmount(pickedQuote.amount) > parseAmount(pr.amount)) {
          this.fail(
            "RFQ_OVER_REQUEST",
            `选定报价 ${pickedQuote.amount} 超过申请金额 ${pr.amount}，请退回申请人调整`,
            422,
          );
        }
      }
    } else {
      const vendorName = this.requiredText(input.vendorName ?? "", "供应商");
      vendorId = this.store.upsertVendor(vendorName).id;
    }
    const now = this.now();
    const id = this.store.nextId("PO");
    const poLines = pr.lines.map((line, index) => {
      const quoted = pickedQuote?.lines?.[index];
      if (!quoted) return { ...line };
      return {
        ...line,
        qty: quoted.qty,
        estUnitPrice: quoted.unitPrice,
        estAmount: quoted.amount,
      };
    });
    const po: PurchaseOrder = {
      id,
      docNo: id,
      prId: pr.id,
      companyCode: pr.companyCode,
      currency: pr.currency,
      amount: pickedQuote ? pickedQuote.amount : pr.amount,
      status: "issued",
      applicantId: pr.applicantId,
      issuerId: actor.id,
      vendorId,
      paymentTerms: terms,
      paymentTermsDays: days,
      lines: poLines,
      capexConflict: pr.capexConflict ? { ...pr.capexConflict } : null,
      disposition: "unset",
      dispositionMode: null,
      dispositionDone: false,
      dispositionRecipientId: null,
      erpInboundRefs: [],
      reserveStatus: "hard",
      rejectReason: null,
      receiptIssueReason: null,
      afterSalesNote: null,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.pos.set(po.id, po);
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: null,
      toStatus: "issued",
      actorId: actor.id,
      comment: pickedQuote
        ? `下行政采购单，按比价选定金额 ${pickedQuote.amount} ${po.currency}`
        : "下行政采购单",
      skipped: false,
    });
    const parked = terms === "prepay" ? "awaiting_prepay" : "awaiting_receipt";
    po.status = parked;
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: "issued",
      toStatus: parked,
      actorId: actor.id,
      comment: terms === "prepay" ? "先款后货，进入待预付" : `付款条件 ${terms === "monthly" ? "月结" : "货到付款"}，待收货`,
      skipped: false,
    });
    pr.status = "closed_converted";
    pr.reserveStatus = "hard";
    pr.updatedAt = now;
    this.convertSoftToHard(actor, pr, po, soft);
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus: "ready_for_po",
      toStatus: "closed_converted",
      actorId: actor.id,
      comment: "请购转采购单；软占用转硬占用",
      skipped: false,
    });
    return clone(po);
  }

  cancelPo(actorId: string, poId: string): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    if (po.status !== "awaiting_receipt" && po.status !== "awaiting_prepay") {
      this.fail("INVALID_STATE", "只有尚未收货、尚未付款的采购单可以取消", 409);
    }
    if (this.confirmedGrns(po).length > 0) this.fail("INVALID_STATE", "已有确认收货，不能取消采购单", 409);
    if (this.livePrepay(po.id)) this.fail("PREPAY_OPEN", "已有预付申请，不能取消采购单", 409);
    this.releaseHard(actor, po, "po_cancelled");
    const from = po.status;
    po.status = "cancelled";
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: "采购单取消；释放硬占用",
      skipped: false,
    });
    return clone(po);
  }

  /**
   * ①-6 退回：尚未收货、未挂预付时，撤掉采购单并把请购退回待下单。
   * 与取消的区别是请购会重开软占用，可以改供应商或条款后重新下单。
   */
  returnPo(actorId: string, poId: string, comment?: string): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    if (po.status !== "awaiting_receipt" && po.status !== "awaiting_prepay") {
      this.fail("INVALID_STATE", "只有尚未收货、尚未付款的采购单可以退回", 409);
    }
    if (this.confirmedGrns(po).length > 0) this.fail("INVALID_STATE", "已有确认收货，不能退回采购单；请先走验退或售后", 409);
    if (this.livePrepay(po.id)) this.fail("PREPAY_OPEN", "已有预付申请，先取消或退回预付", 409);
    const reason = this.rejectReasonText(comment);
    const pr = this.pr(po.prId);
    const from = po.status;
    this.releaseHard(actor, po, "po_returned");
    po.status = "cancelled";
    po.rejectReason = reason;
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: this.note("退回：采购单作废，释放硬占用", reason),
      skipped: false,
    });
    if (pr.status === "closed_converted") {
      const prFrom = pr.status;
      this.openHold(actor, {
        budgetId: pr.budgetId,
        companyCode: pr.companyCode,
        currency: pr.currency,
        amount: pr.amount,
        kind: "soft",
        sourceEntity: "PR",
        sourceId: pr.id,
        linkedPrId: pr.id,
      });
      pr.status = "ready_for_po";
      pr.reserveStatus = "soft";
      pr.updatedAt = po.updatedAt;
      this.audit({
        entity: "PR",
        entityId: pr.id,
        fromStatus: prFrom,
        toStatus: "ready_for_po",
        actorId: actor.id,
        comment: "采购单退回，请购回到待下单；重新占用软预算",
        skipped: false,
      });
    }
    return clone(po);
  }

  closePaidPo(actorId: string, poId: string): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    this.assertStatus(po.status, "paid", "采购单");
    this.closePo(po, actor, "采购单关闭；释放硬占用");
    return clone(po);
  }

  receive(
    actorId: string,
    poId: string,
    input: { result: string; qtyReceived?: number; comment?: string },
  ): Grn {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.assertReceivable(po);
    if (actor.id === po.issuerId) {
      this.sod(actor, "PO", po.id, po.status, "S1", "下单人不得验收（PO.issuer ≠ GRN.accepter）");
    }
    if (actor.id !== po.applicantId) {
      this.fail("FORBIDDEN_ROLE", "默认由请购申请人验收", 403);
    }
    const qty = this.qtyOrRemaining(po, input.qtyReceived);
    const result = this.receiptResult(input.result);
    if (result !== "rejected") this.readThreshold(po.currency, "capex");
    const issueReason = result === "rejected" ? this.rejectReasonText(input.comment) : null;
    const note = result === "rejected"
      ? this.note("验收不合格", issueReason ?? undefined)
      : this.note(result === "concession" ? "让步接收" : "验收合格", input.comment);
    return this.confirmNewGrn(actor, po, qty, result, null, note, issueReason);
  }

  /** Q7。低值易耗一次收完未收数量。仍是①-7，不是第三条路径。 */
  receiveBatch(actorId: string, poId: string, input: { result: string; comment?: string }): Grn {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    const pr = this.pr(po.prId);
    if (pr.docType !== "low_value") {
      this.fail("LOW_VALUE_ONLY", "批量收货只用于低值易耗单据；固定资产请按单件收货后建卡", 409);
    }
    this.assertReceivable(po);
    if (actor.id === po.issuerId) {
      this.sod(actor, "PO", po.id, po.status, "S1", "下单人不得验收（PO.issuer ≠ GRN.accepter）");
    }
    if (actor.id !== po.applicantId) {
      this.fail("FORBIDDEN_ROLE", "默认由请购申请人验收", 403);
    }
    const result = this.receiptResult(input.result);
    if (result !== "rejected") this.readThreshold(po.currency, "capex");
    const qty = this.qtyOrRemaining(po, undefined);
    const issueReason = result === "rejected" ? this.rejectReasonText(input.comment) : null;
    const note = result === "rejected"
      ? this.note("低值批量收货不合格", issueReason ?? undefined)
      : this.note(result === "concession" ? "低值批量收货让步接收" : "低值批量收货合格", input.comment);
    return this.confirmNewGrn(actor, po, qty, result, null, note, issueReason);
  }

  /**
   * 验收不合格后的一条路：取消申购，把货退回供应商。
   * 采购单与请购单一并取消，释放硬占用；不再生成资产卡或费用化。
   */
  returnVendorForReject(actorId: string, poId: string, comment?: string): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    if (po.status !== "receipt_rejected" && po.status !== "after_sales") {
      this.fail("INVALID_STATE", "只有验收不合格待处理的采购单才能退回供应商", 409);
    }
    const reason = this.rejectReasonText((comment ?? "").trim() || po.receiptIssueReason || "");
    const livePrepay = this.livePrepay(po.id);
    if (livePrepay && livePrepay.status !== "rejected" && livePrepay.status !== "cancelled") {
      this.fail("PREPAY_OPEN", "这张采购单还有预付在流程中，先处理预付（核销或追索）再退回供应商", 409);
    }
    const from = po.status;
    this.releaseHard(actor, po, "po_returned");
    po.status = "cancelled";
    po.rejectReason = reason;
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: this.note("验收不合格，取消申购并退回供应商", reason),
      skipped: false,
    });
    const pr = this.pr(po.prId);
    if (pr.status === "closed_converted") {
      const prFrom = pr.status;
      pr.status = "cancelled";
      pr.rejectReason = reason;
      pr.updatedAt = po.updatedAt;
      this.audit({
        entity: "PR",
        entityId: pr.id,
        fromStatus: prFrom,
        toStatus: "cancelled",
        actorId: actor.id,
        comment: this.note("采购单验收不合格退回供应商，请购一并取消", reason),
        skipped: false,
      });
    }
    return clone(po);
  }

  /** 验收不合格后的另一条路：转行政跟进售后维修或换货。 */
  startAfterSales(actorId: string, poId: string, input: { note?: string } = {}): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    this.assertStatus(po.status, "receipt_rejected", "采购单");
    const note = this.optionalText(input.note, "售后说明");
    const from = po.status;
    po.status = "after_sales";
    po.afterSalesNote = note;
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "after_sales",
      actorId: actor.id,
      comment: note ? `验收不合格，转售后跟进：${note}` : "验收不合格，转售后跟进维修或换货",
      skipped: false,
    });
    return clone(po);
  }

  /** 售后完成（已修复或已换货），回到待验收继续走后面的流程。 */
  resolveAfterSales(actorId: string, poId: string, input: { note?: string } = {}): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    this.assertStatus(po.status, "after_sales", "采购单");
    const note = (input.note ?? "").trim();
    if (note.length > 200) this.fail("INVALID_INPUT", "售后说明过长");
    const ordered = po.lines.reduce((sum, line) => sum + line.qty, 0);
    const received = this.confirmedGrns(po).reduce((sum, row) => sum + row.qtyReceived, 0);
    if (received >= ordered) this.fail("INVALID_STATE", "采购数量已收齐，无需再验收", 409);
    const from = po.status;
    po.status = received > 0 ? "partially_received" : "awaiting_receipt";
    po.afterSalesNote = note || "售后完成";
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: po.status,
      actorId: actor.id,
      comment: (note ? `售后完成：${note}` : "售后完成")
        + "；回到待验收，继续按正常验收流程办理",
      skipped: false,
    });
    return clone(po);
  }

  private markReceiptRejected(po: PurchaseOrder, actor: User, reason: string): void {
    const from = po.status;
    po.status = "receipt_rejected";
    po.receiptIssueReason = reason;
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "receipt_rejected",
      actorId: actor.id,
      comment: `验收不合格：${reason}；待行政选择退回供应商或转售后`,
      skipped: false,
    });
  }

  openProxyReceipt(actorId: string, poId: string, input: { qtyReceived?: number }): Grn {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.assertReceivable(po);
    if (actor.id === po.issuerId) {
      this.sod(actor, "PO", po.id, po.status, "S1", "代收人不得为下单人");
    }
    this.requireRole(actor, "admin");
    const qty = this.qtyOrRemaining(po, input.qtyReceived);
    const now = this.now();
    const id = this.store.nextId("GRN");
    const grn: Grn = {
      id,
      docNo: id,
      poId: po.id,
      accepterId: null,
      proxyReceiverId: actor.id,
      receivedAt: null,
      result: null,
      status: "draft",
      qtyReceived: qty,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.grns.set(grn.id, grn);
    this.audit({
      entity: "GRN",
      entityId: grn.id,
      fromStatus: null,
      toStatus: "draft",
      actorId: actor.id,
      comment: "行政代收登记，待申请人确认",
      skipped: false,
    });
    return clone(grn);
  }

  confirmGrn(actorId: string, grnId: string, input: { result: string }): Grn {
    const actor = this.requireUser(actorId);
    const grn = this.grn(grnId);
    if (grn.status !== "draft") this.fail("INVALID_STATE", "收货单不是待确认", 409);
    const po = this.po(grn.poId);
    this.assertReceivable(po);
    if (actor.id === po.issuerId) {
      this.sod(actor, "GRN", grn.id, grn.status, "S1", "下单人不得验收（PO.issuer ≠ GRN.accepter）");
    }
    if (actor.id !== po.applicantId) {
      this.fail("FORBIDDEN_ROLE", "须申请人确认验收", 403);
    }
    const result = this.receiptResult(input.result);
    if (result !== "rejected") this.readThreshold(po.currency, "capex");
    grn.accepterId = actor.id;
    grn.result = result;
    grn.receivedAt = this.now();
    grn.updatedAt = grn.receivedAt;
    if (result === "rejected") {
      grn.status = "rejected";
      this.audit({
        entity: "GRN",
        entityId: grn.id,
        fromStatus: "draft",
        toStatus: "rejected",
        actorId: actor.id,
        comment: "验收拒收",
        skipped: false,
      });
      this.markReceiptRejected(po, actor, "代收确认时验收拒收");
      return clone(grn);
    }
    grn.status = "confirmed";
    this.audit({
      entity: "GRN",
      entityId: grn.id,
      fromStatus: "draft",
      toStatus: "confirmed",
      actorId: actor.id,
      comment: `申请人确认代收，结果 ${result}`,
      skipped: false,
    });
    this.applyReceipt(po, actor);
    return clone(grn);
  }

  /**
   * ①-8b 费用化：买回来直接进当期费用，不进库存台账、不做实物跟踪。
   * 需要跟踪实物时走 postInventory（①-8b 低值入库）。
   */
  postExpense(actorId: string, poId: string, input: { recipientId?: string } = {}): PurchaseOrder {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireWarehouseManager(actor);
    if (po.status !== "fully_received") this.fail("INVALID_STATE", "须全部收货后才能费用化", 409);
    if (po.disposition !== "expense") this.fail("NEED_ASSET_CARD", "去向为固定资产，请建卡", 409);
    if (po.dispositionDone) this.fail("INVALID_STATE", "去向已办理", 409);
    const recipient = this.dispositionRecipient(input.recipientId);
    po.dispositionMode = "expense";
    po.dispositionDone = true;
    po.dispositionRecipientId = recipient.id;
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: po.status,
      toStatus: po.status,
      actorId: actor.id,
      comment: `费用化：直接进当期费用，不入库存、不做实物台账；领用人 ${recipient.displayName}`,
      skipped: false,
    });
    return clone(po);
  }

  /**
   * ①-8b 低值入库：进低值易耗品台账，领用时再摊销，记实物、领用与盘点。
   * 与费用化是同一节点的二选一，已办费用化或建卡时拒绝。
   */
  async postInventory(
    actorId: string,
    poId: string,
    input: { warehouseId?: string; location?: string; recipientId?: string } = {},
  ): Promise<{ po: PurchaseOrder; items: InventoryItem[] }> {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    if (po.status !== "fully_received") this.fail("INVALID_STATE", "须全部收货后才能入库", 409);
    if (po.disposition !== "expense") this.fail("NEED_ASSET_CARD", "去向为固定资产，请建卡", 409);
    if (po.dispositionDone) this.fail("INVALID_STATE", "去向已办理", 409);
    if (po.lines.length === 0) this.fail("INVALID_STATE", "采购单没有可入库的行项", 409);
    const warehouse = this.pickWarehouse(input.warehouseId);
    const recipient = this.dispositionRecipient(input.recipientId);
    const location = (input.location ?? "").trim();
    const grn = this.confirmedGrns(po).at(-1) ?? null;
    const ack = await this.erp.pushAdminInbound({
      sourceDocNo: po.docNo,
      companyCode: po.companyCode,
      lines: po.lines.map((line) => ({
        itemName: line.itemName,
        qty: line.qty,
        category: line.category,
      })),
      sessionKind: "admin_inbound",
    });
    po.erpInboundRefs.push(ack.ref);
    const now = this.now();
    const items: InventoryItem[] = po.lines.map((line) => {
      const id = this.store.nextId("INVT");
      const item: InventoryItem = {
        id,
        docNo: id,
        poId: po.id,
        expenseId: null,
        grnId: grn?.id ?? null,
        companyCode: po.companyCode,
        currency: po.currency,
        warehouseId: warehouse.id,
        itemName: line.itemName,
        spec: line.spec,
        category: line.category,
        qty: line.qty,
        issuedQty: 0,
        unitPrice: line.estUnitPrice,
        amount: line.estAmount,
        location,
        keeperId: actor.id,
        status: "in_stock",
        issues: [],
        note: null,
        createdAt: now,
        updatedAt: now,
      };
      // 入库即登记领用人：实物当场交给领用人，台账按领用记，归还仍走领用记录。
      this.issueOnInbound(item, recipient, actor, now);
      this.store.inventory.set(item.id, item);
      this.audit({
        entity: "INVT",
        entityId: item.id,
        fromStatus: null,
        toStatus: item.status,
        actorId: actor.id,
        comment: `低值入库并领用：${line.itemName} × ${line.qty} → ${warehouse.name}${location ? " " + location : ""}，领用人 ${recipient.displayName}`,
        skipped: false,
      });
      return item;
    });
    po.dispositionMode = "inventory";
    po.dispositionDone = true;
    po.dispositionRecipientId = recipient.id;
    po.updatedAt = now;
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: po.status,
      toStatus: po.status,
      actorId: actor.id,
      comment: `低值入库：生成 ${items.length} 条台账，领用人 ${recipient.displayName}，进入行政入库队列`,
      skipped: false,
    });
    return { po: clone(po), items: items.map((item) => clone(item)) };
  }

  /** ①-8b 领用：记谁领了、领了几件、什么时候领的，可分批。 */
  /** 低值入库当场交给领用人：整行数量记一条领用，状态按领用自动算。 */
  private issueOnInbound(item: InventoryItem, recipient: User, actor: User, now: string): void {
    if (item.qty <= 0) return;
    item.issues.push({
      id: this.store.nextId("ISSUE"),
      qty: item.qty,
      recipientId: recipient.id,
      issuedById: actor.id,
      issuedAt: now,
      returnedAt: null,
      returnReason: null,
      note: "入库即领用",
    });
    item.issuedQty = item.qty;
    item.status = this.inventoryStatus(item);
  }

  issueInventory(
    actorId: string,
    itemId: string,
    input: { recipientId: string; qty: number; note?: string | null },
  ): InventoryItem {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const item = this.inventoryItem(itemId);
    if (item.status === "cancelled") this.fail("INVALID_STATE", "台账已撤销，不能领用", 409);
    const remaining = item.qty - item.issuedQty;
    if (remaining <= 0) this.fail("INVENTORY_EMPTY", "该台账已全部领用", 409);
    const qty = input.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > remaining) {
      this.fail("INVALID_QTY", `领用数量须为 1 到 ${remaining} 的整数`, 422);
    }
    const recipient = this.requireCustodian(input.recipientId);
    const now = this.now();
    const issue: InventoryIssue = {
      id: this.store.nextId("ISSUE"),
      qty,
      recipientId: recipient.id,
      issuedById: actor.id,
      issuedAt: now,
      returnedAt: null,
      returnReason: null,
      note: (input.note ?? "").trim() || null,
    };
    item.issues.push(issue);
    item.issuedQty += qty;
    item.status = this.inventoryStatus(item);
    item.updatedAt = now;
    this.audit({
      entity: "INVT",
      entityId: item.id,
      fromStatus: "in_stock",
      toStatus: item.status,
      actorId: actor.id,
      comment: `领用：${item.itemName} × ${qty} 给 ${recipient.displayName}`,
      skipped: false,
    });
    return clone(item);
  }

  /**
   * 归还：哪条领用退的，就冲哪条——`issueId` 指定领用记录（谁领的、领多少、哪天领的），
   * 不指定才按最新领用记录先冲（批量归还）。审计意见里写明退回人。
   */
  returnInventory(
    actorId: string,
    itemId: string,
    input: { qty?: number; reason?: string | null; issueId?: string | null },
  ): InventoryItem {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const item = this.inventoryItem(itemId);
    if (item.status === "cancelled") this.fail("INVALID_STATE", "台账已撤销，不能归还", 409);
    const open = item.issues.filter((issue) => issue.returnedAt === null);
    const openQty = open.reduce((sum, issue) => sum + issue.qty, 0);
    if (openQty === 0) this.fail("INVENTORY_NOT_ISSUED", "该台账没有未归还的领用", 409);
    const target = input.issueId ? open.find((issue) => issue.id === input.issueId) : undefined;
    if (input.issueId && !target) {
      this.fail("ISSUE_NOT_OPEN", "这条领用记录不存在或已经归还，请刷新后再选", 409);
    }
    const limit = target ? target.qty : openQty;
    const qty = input.qty ?? limit;
    if (!Number.isInteger(qty) || qty < 1 || qty > limit) {
      this.fail("INVALID_QTY", `归还数量须为 1 到 ${limit} 的整数`, 422);
    }
    const reason = (input.reason ?? "").trim() || null;
    const now = this.now();
    const returnedBy = new Set<string>();
    if (target) {
      returnedBy.add(target.recipientId);
      if (qty === target.qty) {
        target.returnedAt = now;
        target.returnReason = reason;
      } else {
        // 部分归还：拆成一条已归还和一条仍在领用的记录，领用人与原领用时间都保留。
        const back: InventoryIssue = {
          id: this.store.nextId("ISSUE"),
          qty,
          recipientId: target.recipientId,
          issuedById: target.issuedById,
          issuedAt: target.issuedAt,
          returnedAt: now,
          returnReason: reason,
          note: target.note,
        };
        target.qty -= qty;
        item.issues.push(back);
      }
    } else {
      let left = qty;
      for (let index = open.length - 1; index >= 0 && left > 0; index -= 1) {
        const issue = open[index]!;
        returnedBy.add(issue.recipientId);
        if (issue.qty <= left) {
          issue.returnedAt = now;
          issue.returnReason = reason;
          left -= issue.qty;
        } else {
          const back: InventoryIssue = {
            id: this.store.nextId("ISSUE"),
            qty: left,
            recipientId: issue.recipientId,
            issuedById: issue.issuedById,
            issuedAt: issue.issuedAt,
            returnedAt: now,
            returnReason: reason,
            note: issue.note,
          };
          issue.qty -= left;
          item.issues.push(back);
          left = 0;
        }
      }
    }
    item.issuedQty -= qty;
    item.status = this.inventoryStatus(item);
    item.updatedAt = now;
    const who = [...returnedBy]
      .map((id) => this.store.users.get(id)?.displayName ?? id)
      .join("、");
    this.audit({
      entity: "INVT",
      entityId: item.id,
      fromStatus: "issued",
      toStatus: item.status,
      actorId: actor.id,
      comment: this.note(`归还：${item.itemName} × ${qty}（${who} 退回）`, reason ?? undefined),
      skipped: false,
    });
    return clone(item);
  }

  createAssetCard(
    actorId: string,
    poId: string,
    input: {
      custodianId: string;
      location: string;
      name?: string;
      spec?: string;
      deptId?: string;
      purchaseDate?: string;
      assetNo?: string;
    },
  ): AssetCard {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    if (po.status !== "fully_received") this.fail("INVALID_STATE", "须全部收货后才能建卡", 409);
    if (po.disposition !== "asset") this.fail("NOT_CAPEX", "去向为费用化，不建资产卡", 409);
    if (po.dispositionDone) this.fail("INVALID_STATE", "资产卡已建立", 409);
    const custodian = this.requireCustodian(input.custodianId);
    const location = this.requiredText(input.location, "存放位置");
    if (custodian.id === actor.id) {
      this.sod(actor, "PO", po.id, po.status, "S4", "固资建卡人不得担任保管人（creator ≠ custodian）");
    }
    const grn = this.confirmedGrns(po).at(-1);
    if (!grn) this.fail("INVALID_STATE", "缺少已确认收货单", 409);
    const now = this.now();
    const id = this.store.nextId("AST");
    const line = po.lines[0];
    const name = this.requiredText((input.name ?? "").trim() || (line?.itemName ?? "资产"), "资产名称");
    const spec = (input.spec ?? "").trim() || (line?.spec ?? "");
    const pr = this.store.prs.get(po.prId);
    const deptId = this.requiredText((input.deptId ?? "").trim() || (pr?.deptId ?? ""), "保管部门");
    const typedDate = (input.purchaseDate ?? "").trim();
    const purchaseDate = typedDate
      ? this.isoDate(typedDate, "购入日期")
      : String(grn.receivedAt ?? now).slice(0, 10);
    const typedNo = (input.assetNo ?? "").trim();
    const assetNo = typedNo || id;
    const duplicated = [...this.store.assets.values()].some(
      (row) => row.assetNo.toLowerCase() === assetNo.toLowerCase(),
    );
    if (duplicated) this.fail("ASSET_NO_DUPLICATE", `资产编号 ${assetNo} 已被占用`, 422);
    const card: AssetCard = {
      id,
      docNo: id,
      companyCode: po.companyCode,
      currency: po.currency,
      amount: po.amount,
      status: "active",
      applicantId: po.applicantId,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
      assetNo,
      name,
      spec,
      deptId,
      purchaseDate,
      poId: po.id,
      expenseId: null,
      grnId: grn.id,
      custodianId: custodian.id,
      location,
      creatorId: actor.id,
      capitalizedAmount: po.amount,
    };
    this.store.assets.set(card.id, card);
    po.dispositionDone = true;
    po.updatedAt = now;
    this.audit({
      entity: "ASSET",
      entityId: card.id,
      fromStatus: null,
      toStatus: "active",
      actorId: actor.id,
      comment: `固定资产建卡：${assetNo} ${name}（规格 ${spec || "未填"}，保管部门 ${deptId}，购入 ${purchaseDate}）。建卡人与保管人分离`,
      skipped: false,
    });
    return clone(card);
  }

  getAsset(id: string): AssetCard {
    const card = this.store.assets.get(id);
    if (!card) this.fail("NOT_FOUND", "资产卡不存在", 404);
    return clone(card);
  }

  getInventory(id: string): InventoryItem {
    return clone(this.inventoryItem(id));
  }

  listWarehouses(): Warehouse[] {
    return [...this.store.warehouses.values()]
      .filter((row) => row.active)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((row) => ({ ...row }));
  }

  /** 公共查询：任何登录用户都能看到全部低值台账（含已撤销，前端默认过滤）。 */
  listInventory(): InventoryItem[] {
    return [...this.store.inventory.values()]
      .sort((left, right) => left.docNo.localeCompare(right.docNo))
      .map((row) => clone(row));
  }

  /** 仓库管理员停用/启用仓库；仓内还有在用台账时不许停用。 */
  setWarehouseActive(actorId: string, id: string, active: boolean): Warehouse {
    const actor = this.requireUser(actorId);
    this.requireWarehouseManager(actor);
    const row = this.store.warehouses.get(id);
    if (!row) this.fail("WAREHOUSE_NOT_FOUND", "仓库不存在", 422);
    if (!active) {
      const live = [...this.store.inventory.values()].filter(
        (item) => item.warehouseId === row.id && item.status !== "cancelled",
      );
      if (live.length) this.fail("WAREHOUSE_IN_USE", "该仓库还有未撤销的低值台账，不能停用", 409);
    }
    const before = row.active;
    row.active = active === true;
    this.audit({
      entity: "WH",
      entityId: row.id,
      fromStatus: before ? "active" : "inactive",
      toStatus: row.active ? "active" : "inactive",
      actorId: actor.id,
      comment: "仓库 " + row.name + (row.active ? " 启用" : " 停用"),
      skipped: false,
    });
    return { ...row };
  }

  createWarehouse(
    actorId: string,
    input: { name: string; location?: string; companyCode?: string },
  ): Warehouse {
    const actor = this.requireUser(actorId);
    this.requireWarehouseManager(actor);
    const name = this.requiredText(input.name, "仓库名称");
    const companyCode = (input.companyCode ?? "SZ") as Warehouse["companyCode"];
    if (companyCode !== "SZ" && companyCode !== "HK") this.fail("INVALID_COMPANY", "公司只能是 SZ 或 HK");
    if ([...this.store.warehouses.values()].some((row) => row.name === name && row.active)) {
      this.fail("DUPLICATE_WAREHOUSE", "仓库名称已存在", 409);
    }
    const id = this.store.nextId("WH");
    const row: Warehouse = {
      id,
      name,
      location: (input.location ?? "").trim(),
      companyCode,
      active: true,
      createdAt: this.now(),
    };
    this.store.warehouses.set(row.id, row);
    return { ...row };
  }

  transferAsset(
    actorId: string,
    assetId: string,
    input: { custodianId: string; location: string },
  ): AssetCard {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const card = this.store.assets.get(assetId);
    if (!card) this.fail("NOT_FOUND", "资产卡不存在", 404);
    if (card.status === "retired") this.fail("INVALID_STATE", "已停用的资产卡不能调拨", 409);
    const custodian = this.requireCustodian(input.custodianId);
    const location = this.requiredText(input.location, "存放位置");
    if (custodian.id === card.custodianId && location === card.location) {
      this.fail("INVALID_STATE", "保管人与存放位置都没有变化", 409);
    }
    if (custodian.id === card.creatorId) {
      this.sod(actor, "ASSET", card.id, card.status, "S4", "固资建卡人不得担任保管人（creator ≠ custodian）");
    }
    const from = card.status;
    card.custodianId = custodian.id;
    card.location = location;
    card.status = "transferred";
    card.updatedAt = this.now();
    this.audit({
      entity: "ASSET",
      entityId: card.id,
      fromStatus: from,
      toStatus: "transferred",
      actorId: actor.id,
      comment: `资产调拨，保管人 ${custodian.id}，位置 ${location}`,
      skipped: false,
    });
    return clone(card);
  }

  retireAsset(actorId: string, assetId: string, comment?: string): AssetCard {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const card = this.store.assets.get(assetId);
    if (!card) this.fail("NOT_FOUND", "资产卡不存在", 404);
    if (card.status === "retired") this.fail("INVALID_STATE", "资产卡已停用", 409);
    const from = card.status;
    card.status = "retired";
    card.updatedAt = this.now();
    this.audit({
      entity: "ASSET",
      entityId: card.id,
      fromStatus: from,
      toStatus: "retired",
      actorId: actor.id,
      comment: this.note("资产卡停用", comment),
      skipped: false,
    });
    return clone(card);
  }

  /**
   * ①-8 撤销去向：还没登记正式发票时，行政可以撤销建卡或费用化，重新判定。
   * 已建的资产卡改为停用留档，不删记录。
   */
  undoDisposition(actorId: string, poId: string, comment?: string): PurchaseOrder {
    const actor = this.requireUser(actorId);
    this.requireWarehouseManager(actor);
    const po = this.po(poId);
    this.assertStatus(po.status, "fully_received", "采购单");
    if (!po.dispositionDone) this.fail("INVALID_STATE", "还没有做去向，无需撤销", 409);
    if (this.store.invoiceByPo(po.id)) this.fail("INVALID_STATE", "已登记正式发票，先作废发票", 409);
    if (this.store.matchByPo(po.id)) this.fail("INVALID_STATE", "已三单匹配，先撤销匹配", 409);
    const reason = this.rejectReasonText(comment);
    const inventory = [...this.store.inventory.values()].filter((row) => row.poId === po.id && row.status !== "cancelled");
    if (inventory.some((row) => row.issuedQty > 0)) {
      this.fail("INVENTORY_ISSUED", "台账还有已领用未归还的物品，先全部归还再撤销", 409);
    }
    for (const row of inventory) {
      const from = row.status;
      row.status = "cancelled";
      row.updatedAt = this.now();
      this.audit({
        entity: "INVT",
        entityId: row.id,
        fromStatus: from,
        toStatus: "cancelled",
        actorId: actor.id,
        comment: this.note("撤销低值入库，台账作废留档", reason),
        skipped: false,
      });
    }
    const card = [...this.store.assets.values()].find((row) => row.poId === po.id && row.status !== "retired");
    if (card) {
      card.status = "retired";
      card.updatedAt = this.now();
      this.audit({
        entity: "ASSET",
        entityId: card.id,
        fromStatus: "active",
        toStatus: "retired",
        actorId: actor.id,
        comment: this.note("撤销建卡，资产卡停用留档", reason),
        skipped: false,
      });
    }
    po.dispositionMode = null;
    po.dispositionDone = false;
    po.updatedAt = this.now();
    const modeLabel = po.disposition === "asset"
      ? "撤销固定资产建卡"
      : inventory.length > 0
        ? "撤销低值入库"
        : "撤销费用化";
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: po.status,
      toStatus: po.status,
      actorId: actor.id,
      comment: this.note(modeLabel, reason),
      skipped: false,
    });
    return clone(po);
  }

  registerInvoice(
    actorId: string,
    input: {
      poId: string;
      invoiceNo: string;
      invoiceType: string;
      amount: string;
      tax: string;
      files?: unknown;
    },
  ): InvoiceRegister {
    const actor = this.requireUser(actorId);
    const po = this.po(input.poId);
    this.requireRole(actor, "finance");
    if (po.status !== "fully_received") this.fail("INVALID_STATE", "须完成收货且尚未匹配才能登记发票", 409);
    if (!po.dispositionDone) this.fail("DISPOSITION_PENDING", "请先完成建卡或费用化", 409);
    if (this.store.invoiceByPo(po.id)) this.fail("INVALID_STATE", "该采购单已登记正式发票", 409);
    const invoiceNo = this.requiredText(input.invoiceNo, "发票号码");
    this.assertInvoiceNoFree(invoiceNo);
    if (input.invoiceType === "proforma") {
      this.fail("PROFORMA_NOT_FOR_SETTLEMENT", "形式发票只能用于启动预付，不能作为正式进项发票", 422);
    }
    const invoiceType = input.invoiceType === "special" || input.invoiceType === "general" ? input.invoiceType : null;
    if (!invoiceType) this.fail("INVALID_INVOICE", "发票类型仅为 special、general 或 proforma");
    parseAmount(input.tax);
    const amount = formatStored(input.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "发票金额必须大于 0");
    let formalOf: string | null = null;
    if (po.paymentTerms === "prepay") {
      const prepay = this.livePrepay(po.id);
      if (!prepay || prepay.status !== "awaiting_delivery") {
        this.fail("INVALID_STATE", "预付尚未挂账待到货，不能登记正式发票", 409);
      }
      formalOf = prepay.proformaInvoiceId;
    } else if (compareAmount(amount, po.amount) !== 0) {
      this.fail("MATCH_AMOUNT_MISMATCH", "发票金额必须等于采购单金额。本期不设容差阈值", 422);
    }
    const now = this.now();
    const id = this.store.nextId("INV");
    const files = this.resolveDocFiles(input.files, new Map(), new Set(), "invoice");
    const invoice: InvoiceRegister = {
      id,
      docNo: id,
      invoiceNo,
      invoiceType,
      kind: "formal",
      formalOf,
      amount,
      tax: formatStored(input.tax),
      poId: po.id,
      status: "registered",
      cancelReason: null,
      createdBy: actor.id,
      createdAt: now,
      files,
    };
    this.store.invoices.set(invoice.id, invoice);
    this.audit({
      entity: "INV",
      entityId: invoice.id,
      fromStatus: null,
      toStatus: "registered",
      actorId: actor.id,
      comment: (formalOf ? "登记正式进项发票，并保留形式发票关联" : "登记进项发票")
        + (files.length ? `；附发票附件 ${files.length} 个` : ""),
      skipped: false,
    });
    return clone(invoice);
  }

  matchThreeWay(actorId: string, poId: string): MatchSheet {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "finance");
    if (po.status !== "fully_received") this.fail("INVALID_STATE", "采购单尚未处于可匹配状态", 409);
    if (!po.dispositionDone) this.fail("DISPOSITION_PENDING", "请先完成建卡、费用化或低值入库", 409);
    const invoice = this.store.invoiceByPo(po.id);
    if (!invoice) {
      if (po.paymentTerms === "prepay" && this.livePrepay(po.id)?.proformaInvoiceId) {
        this.fail("FORMAL_INVOICE_REQUIRED", "三单匹配与核销必须以正式进项发票为准", 422);
      }
      this.fail("INVALID_STATE", "尚未登记发票", 409);
    }
    if (invoice.kind !== "formal") {
      this.fail("FORMAL_INVOICE_REQUIRED", "三单匹配与核销必须以正式进项发票为准", 422);
    }
    const grns = this.confirmedGrns(po);
    if (grns.length !== 1) this.fail("INVALID_STATE", "匹配需要恰好一张已确认收货单", 409);
    let prepayId: string | null = null;
    let prepayAmount: string | null = null;
    if (po.paymentTerms === "prepay") {
      const prepay = this.livePrepay(po.id);
      if (!prepay || prepay.status !== "awaiting_delivery") {
        this.fail("INVALID_STATE", "预付尚未挂账待到货，不能匹配", 409);
      }
      prepayId = prepay.id;
      prepayAmount = prepay.amount;
    } else if (compareAmount(invoice.amount, po.amount) !== 0) {
      this.fail("MATCH_AMOUNT_MISMATCH", "三单金额不一致", 422);
    }
    const now = this.now();
    const id = this.store.nextId("MAT");
    const match: MatchSheet = {
      id,
      docNo: id,
      poId: po.id,
      grnId: grns[0]!.id,
      invoiceId: invoice.id,
      prepayId,
      prepayAmount,
      matchResult: "matched",
      matchedBy: actor.id,
      status: "matched",
      resetReason: null,
      createdAt: now,
    };
    this.store.matches.set(match.id, match);
    const from = po.status;
    po.status = "matched";
    po.updatedAt = now;
    this.audit({
      entity: "MATCH",
      entityId: match.id,
      fromStatus: null,
      toStatus: "matched",
      actorId: actor.id,
      comment: prepayId
        ? "三单匹配通过；已核对预付额，正式发票。匹配人记为记账人"
        : "三单匹配通过；匹配人记为记账人",
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "matched",
      actorId: actor.id,
      comment: "采购单进入已匹配",
      skipped: false,
    });
    return clone(match);
  }

  /** ①-9 作废发票：未匹配前财务可以作废重登，发票号释放。 */
  cancelInvoice(actorId: string, invoiceId: string, comment?: string): InvoiceRegister {
    const actor = this.requireUser(actorId);
    const invoice = this.store.invoices.get(invoiceId);
    if (!invoice) this.fail("NOT_FOUND", "发票不存在", 404);
    this.requireRole(actor, "finance");
    if (invoice.kind !== "formal") this.fail("INVALID_STATE", "形式发票随预付处理，不在这里作废", 409);
    if (invoice.status === "cancelled") this.fail("INVALID_STATE", "发票已作废", 409);
    const reason = this.rejectReasonText(comment);
    const po = this.po(invoice.poId);
    if (this.store.matchByPo(po.id)) this.fail("INVALID_STATE", "已三单匹配，先撤销匹配再作废发票", 409);
    invoice.status = "cancelled";
    invoice.cancelReason = reason;
    this.audit({
      entity: "INV",
      entityId: invoice.id,
      fromStatus: "registered",
      toStatus: "cancelled",
      actorId: actor.id,
      comment: this.note("发票作废，可重新登记", reason),
      skipped: false,
    });
    return clone(invoice);
  }

  /** ①-10 撤销匹配：还没发起付款时，财务可以把采购单退回已验收，改发票再匹配。 */
  resetMatch(actorId: string, poId: string, comment?: string): MatchSheet {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "finance");
    this.assertStatus(po.status, "matched", "采购单");
    const reason = this.rejectReasonText(comment);
    if (this.store.activePaymentByPo(po.id)) {
      this.fail("INVALID_STATE", "已发起付款，先撤回或驳回付款申请", 409);
    }
    const match = this.store.matchByPo(po.id);
    if (!match) this.fail("NOT_FOUND", "采购单没有可撤销的匹配", 404);
    match.status = "reset";
    match.resetReason = reason;
    po.status = "fully_received";
    po.updatedAt = this.now();
    this.audit({
      entity: "MATCH",
      entityId: match.id,
      fromStatus: "matched",
      toStatus: "reset",
      actorId: actor.id,
      comment: this.note("撤销三单匹配", reason),
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: "matched",
      toStatus: "fully_received",
      actorId: actor.id,
      comment: "撤销匹配，采购单回到已验收",
      skipped: false,
    });
    return clone(match);
  }

  requestPayment(actorId: string, poId: string): Payment {
    const actor = this.requireUser(actorId);
    const po = this.po(poId);
    this.requireRole(actor, "admin");
    const live = this.livePrepay(po.id);
    if (po.paymentTerms === "prepay" || live) {
      return this.requestTailOrReject(actor, po, live);
    }
    if (po.status !== "matched") this.fail("INVALID_STATE", "须三单匹配后才能发起付款", 409);
    if (this.store.activePaymentByPo(po.id)) this.fail("INVALID_STATE", "付款申请已存在", 409);
    const match = this.store.matchByPo(po.id);
    if (!match) this.fail("INVALID_STATE", "缺少匹配单", 409);
    return this.openPayment(actor, po, match, "po_balance", po.amount, "发起付款申请");
  }

  private requestTailOrReject(
    actor: User,
    po: PurchaseOrder,
    live: PrepayRequest | undefined,
  ): Payment {
    const settle = live ? this.store.settleByPrepay(live.id) : undefined;
    const tailOk = live?.status === "settled_with_balance" && settle?.dp2Result === "short";
    if (!tailOk || !live || !settle) {
      this.fail(
        "FULL_PAYMENT_EXCLUSIVE",
        "预付与全款付款互斥。未核销为尾款前不能付款，也不能按采购单全额另付一笔",
        409,
      );
    }
    if (this.store.activePaymentByPo(po.id)) {
      this.fail("FULL_PAYMENT_EXCLUSIVE", "该采购单已有付款申请，不能重复支付", 409);
    }
    if (po.status !== "matched") this.fail("INVALID_STATE", "须三单匹配后才能发起尾款", 409);
    const invoice = this.store.invoiceByPo(po.id);
    const match = this.store.matchByPo(po.id);
    if (!invoice || !match) this.fail("INVALID_STATE", "缺少正式发票或匹配单", 409);
    const tail = subtractAmount(invoice.amount, live.amount);
    if (compareAmount(tail, "0.00") <= 0) {
      this.fail("FULL_PAYMENT_EXCLUSIVE", "没有应付尾款", 409);
    }
    const payment = this.openPayment(actor, po, match, "prepay_tail", tail, "发起尾款（走同一套付款审批）");
    settle.tailPayId = payment.id;
    return payment;
  }

  private openPayment(
    actor: User,
    po: PurchaseOrder,
    match: MatchSheet,
    sourceType: Payment["sourceType"],
    amount: string,
    comment: string,
  ): Payment {
    const now = this.now();
    const id = this.store.nextId("PAY");
    const payment: Payment = {
      id,
      docNo: id,
      sourceType,
      poId: po.id,
      matchId: match.id,
      companyCode: po.companyCode,
      currency: po.currency,
      amount,
      status: "submitted",
      requestedBy: actor.id,
      financeApproverId: null,
      ceoGate: "pending",
      ceoApproverId: null,
      payerId: null,
      voucherCreatorId: match.matchedBy,
      paidAt: null,
      bankRef: null,
      rejectReason: null,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
      files: [],
    };
    this.store.payments.set(payment.id, payment);
    const from = po.status;
    po.status = "payment_pending";
    po.updatedAt = now;
    this.audit({
      entity: "PAY",
      entityId: payment.id,
      fromStatus: null,
      toStatus: "submitted",
      actorId: actor.id,
      comment,
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "payment_pending",
      actorId: actor.id,
      comment: sourceType === "prepay_tail" ? "采购单待付尾款" : "采购单待付款",
      skipped: false,
    });
    return clone(payment);
  }

  approvePayment(actorId: string, paymentId: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "finance");
    this.assertStatus(payment.status, "submitted", "付款");
    // 阈值缺失时不改状态，避免在矩阵未定前推进付款。
    const ceoRequired = this.paymentCeoRequired(payment.amount, payment.currency);
    payment.financeApproverId = actor.id;
    payment.ceoGate = ceoRequired ? "required" : "skipped";
    payment.status = "finance_approved";
    payment.updatedAt = this.now();
    this.audit({
      entity: "PAY",
      entityId: payment.id,
      fromStatus: "submitted",
      toStatus: "finance_approved",
      actorId: actor.id,
      comment: payment.sourceType === "prepay_tail"
        ? "财务批准尾款"
        : "财务批准付款",
      skipped: false,
    });
    if (!ceoRequired) {
      this.audit({
        entity: "PAY",
        entityId: payment.id,
        fromStatus: "finance_approved",
        toStatus: "finance_approved",
        actorId: actor.id,
        comment: "未达付款总经理档，跳过总经理审批",
        skipped: true,
        skippedReason: "below_threshold",
      });
    }
    return clone(payment);
  }

  /** ①-12 财务驳回付款。采购单回到已匹配，可修改后重新发起。 */
  rejectPayment(actorId: string, paymentId: string, comment?: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "finance");
    this.assertStatus(payment.status, "submitted", "付款");
    const reason = this.rejectReasonText(comment);
    return this.rejectPaymentToMatched(actor, payment, "财务驳回付款", reason);
  }

  /** ①-12 总经理批准付款。只在财务批准且达总经理档时可用。 */
  approvePaymentCeo(actorId: string, paymentId: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "ceo");
    this.assertStatus(payment.status, "finance_approved", "付款");
    if (payment.ceoGate !== "required") this.fail("INVALID_STATE", "当前付款不需要总经理审批", 409);
    payment.ceoApproverId = actor.id;
    payment.ceoGate = "approved";
    payment.status = "ceo_approved";
    payment.updatedAt = this.now();
    this.audit({
      entity: "PAY",
      entityId: payment.id,
      fromStatus: "finance_approved",
      toStatus: "ceo_approved",
      actorId: actor.id,
      comment: "总经理批准付款",
      skipped: false,
    });
    return clone(payment);
  }

  /** ①-12 总经理驳回付款，回到已匹配。 */
  rejectPaymentCeo(actorId: string, paymentId: string, comment?: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "ceo");
    this.assertStatus(payment.status, "finance_approved", "付款");
    if (payment.ceoGate !== "required") this.fail("INVALID_STATE", "当前付款不需要总经理审批", 409);
    const reason = this.rejectReasonText(comment);
    return this.rejectPaymentToMatched(actor, payment, "总经理驳回付款", reason);
  }

  private rejectPaymentToMatched(actor: User, payment: Payment, label: string, reason: string): Payment {
    const po = this.po(payment.poId);
    if (po.status !== "payment_pending") this.fail("INVALID_STATE", "采购单不在待付款状态", 409);
    const from = payment.status;
    payment.status = "rejected";
    payment.rejectReason = reason;
    payment.updatedAt = this.now();
    const poFrom = po.status;
    po.status = "matched";
    po.updatedAt = payment.updatedAt;
    this.audit({
      entity: "PAY",
      entityId: payment.id,
      fromStatus: from,
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note(label, reason),
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: poFrom,
      toStatus: "matched",
      actorId: actor.id,
      comment: "付款被驳回，采购单回到已匹配，可重新发起",
      skipped: false,
    });
    return clone(payment);
  }

  /** ①-11 撤回付款申请：尚未财务批准时，申请人可以自己撤回。 */
  withdrawPayment(actorId: string, paymentId: string, comment?: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    if (actor.id !== payment.requestedBy) this.fail("FORBIDDEN_ROLE", "只有发起人可以撤回付款申请", 403);
    this.assertStatus(payment.status, "submitted", "付款");
    const reason = (comment ?? "").trim() || "申请人撤回付款申请";
    if (reason.length > 200) this.fail("INVALID_INPUT", "理由过长");
    return this.rejectPaymentToMatched(actor, payment, "撤回付款申请", reason);
  }

  /** ①-13 出纳退回：账号或回单信息不对，退回发起人改完再走一遍。 */
  rejectPaymentByCashier(actorId: string, paymentId: string, comment?: string): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "cashier");
    if (payment.status !== "finance_approved" && payment.status !== "ceo_approved") {
      this.fail("INVALID_STATE", `付款状态是 ${payment.status}，不能退回`, 409);
    }
    const reason = this.rejectReasonText(comment);
    return this.rejectPaymentToMatched(actor, payment, "出纳退回付款", reason);
  }

  pay(actorId: string, paymentId: string, bankRef: string, files?: unknown): Payment {
    const actor = this.requireUser(actorId);
    const payment = this.payment(paymentId);
    this.requireRole(actor, "cashier");
    if (payment.status !== "finance_approved" && payment.status !== "ceo_approved") {
      this.fail("INVALID_STATE", `付款状态是 ${payment.status}，不能付款`, 409);
    }
    if (payment.status === "finance_approved" && payment.ceoGate === "required") {
      this.fail("INVALID_STATE", "付款已达总经理档，须总经理审批后才能付款", 409);
    }
    if (actor.id === payment.voucherCreatorId) {
      this.sod(
        actor,
        "PAY",
        payment.id,
        payment.status,
        "S2",
        "记账人不得付款（voucher.creator ≠ payment.payer）",
      );
    }
    const ref = this.requiredText(bankRef, "银行回单号");
    if (ref.length > 64) this.fail("INVALID_BANK_REF", "银行回单号过长");
    const receipts = this.resolveDocFiles(files, new Map(), new Set(), "receipt");
    const po = this.po(payment.poId);
    const payFrom = payment.status;
    payment.payerId = actor.id;
    payment.bankRef = ref;
    payment.files = [...payment.files, ...receipts];
    payment.paidAt = this.now();
    payment.status = "paid";
    payment.updatedAt = payment.paidAt;
    const from = po.status;
    po.status = "paid";
    po.updatedAt = payment.paidAt;
    const tail = payment.sourceType === "prepay_tail";
    this.audit({
      entity: "PAY",
      entityId: payment.id,
      fromStatus: payFrom,
      toStatus: "paid",
      actorId: actor.id,
      comment: tail ? "出纳付尾款" : "出纳付款",
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "paid",
      actorId: actor.id,
      comment: tail ? "采购单尾款已付" : "采购单已付款",
      skipped: false,
    });
    return clone(payment);
  }

  createPrepay(
    actorId: string,
    input: {
      poId: string;
      amount: string;
      contractNo?: string | null;
      proforma?: { invoiceNo: string; amount: string; tax?: string; files?: unknown } | null;
      files?: unknown;
    },
  ): PrepayRequest {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const po = this.po(input.poId);
    if (po.paymentTerms !== "prepay") {
      this.fail("PREPAY_TERMS_REQUIRED", "只有先款后货的采购单可以提预付", 409);
    }
    if (po.status !== "awaiting_prepay") this.fail("INVALID_STATE", "采购单不在待预付", 409);
    if (this.livePrepay(po.id)) this.fail("PREPAY_OPEN", "该采购单已有未关闭的预付申请", 409);
    if (this.store.activePaymentByPo(po.id)) {
      this.fail("FULL_PAYMENT_EXCLUSIVE", "该采购单已有付款申请，不能再提预付", 409);
    }
    const amount = formatStored(input.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "预付金额必须大于 0");
    if (compareAmount(amount, po.amount) > 0) this.fail("PREPAY_EXCEEDS_PO", "预付金额不能超过采购单金额", 422);
    const contractNo = this.optionalText(input.contractNo, "合同号");
    const proforma = input.proforma ?? null;
    const files = this.resolveDocFiles(input.files, new Map(), new Set(), "contract");
    if (!contractNo && !proforma && files.length === 0) {
      this.fail("ATTACHMENT_REQUIRED", "预付必须关联采购单，并附合同或形式发票之一（上传合同附件也算）", 422);
    }
    const now = this.now();
    let proformaInvoiceId: string | null = null;
    const attachments: PrepayAttachment[] = [{ kind: "po", ref: po.docNo }];
    if (contractNo) attachments.push({ kind: "contract", ref: contractNo });
    if (proforma) {
      proformaInvoiceId = this.addProforma(actor, po, proforma, now);
      const stored = this.store.invoices.get(proformaInvoiceId)!;
      attachments.push({ kind: "proforma", ref: stored.invoiceNo });
    }
    const id = this.store.nextId("PPY");
    const prepay: PrepayRequest = {
      id,
      docNo: id,
      poId: po.id,
      companyCode: po.companyCode,
      currency: po.currency,
      amount,
      ratio: null,
      status: "draft",
      applicantId: actor.id,
      deptApproverId: null,
      financeCosignerId: null,
      ceoApproverId: null,
      paymentApproverId: null,
      payerId: null,
      bankRef: null,
      paidAt: null,
      overdueFlag: false,
      promisedDeliveryDate: null,
      accrualBy: null,
      accrualVoucherRef: null,
      financeGate: "pending",
      ceoGate: "pending",
      fullPrepay: false,
      attachments,
      files,
      contractNo,
      proformaInvoiceId,
      rejectReason: null,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.prepays.set(prepay.id, prepay);
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: null,
      toStatus: "draft",
      actorId: actor.id,
      comment: files.length ? `创建预付申请草稿；附合同附件 ${files.length} 个` : "创建预付申请草稿",
      skipped: false,
    });
    return clone(prepay);
  }

  /**
   * 预付申请人修改草稿或已驳回的预付。金额、关卡、比例按创建初值重算，
   * 提交时再按新金额走阈值。驳回理由保留到重新提交成功。
   */
  updatePrepay(
    actorId: string,
    prepayId: string,
    input: {
      amount: string;
      contractNo?: string | null;
      proforma?: { invoiceNo: string; amount: string; tax?: string; files?: unknown } | null;
      files?: unknown;
    },
  ): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertDocOwner(actor, prepay.applicantId, "预付");
    this.assertDraftOrRejected(prepay.status, "预付");
    const po = this.po(prepay.poId);
    if (po.paymentTerms !== "prepay") {
      this.fail("PREPAY_TERMS_REQUIRED", "只有先款后货的采购单可以改预付", 409);
    }
    if (po.status !== "awaiting_prepay") this.fail("INVALID_STATE", "采购单不在待预付，不能修改预付", 409);
    this.assertNoOtherLivePrepay(po.id, prepay.id);
    const amount = formatStored(input.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "预付金额必须大于 0");
    if (compareAmount(amount, po.amount) > 0) this.fail("PREPAY_EXCEEDS_PO", "预付金额不能超过采购单金额", 422);
    const contractNo = this.optionalText(input.contractNo, "合同号");
    const proforma = input.proforma ?? null;
    const existingFiles = prepay.files || [];
    const retainable = new Map(
      existingFiles.filter((file) => file.kind === "contract").map((file) => [file.id, file]),
    );
    const files = this.resolveDocFiles(input.files, retainable, new Set(), "contract");
    if (!contractNo && !proforma && files.length === 0) {
      this.fail("ATTACHMENT_REQUIRED", "预付必须关联采购单，并附合同或形式发票之一（上传合同附件也算）", 422);
    }
    this.syncPrepayProforma(actor, po, prepay, proforma);
    const removedFiles = [...retainable.keys()].filter(
      (fileId) => !files.some((file) => file.id === fileId),
    );
    const keptNonContract = existingFiles.filter((file) => file.kind !== "contract");
    prepay.amount = amount;
    prepay.contractNo = contractNo;
    prepay.files = [...files, ...keptNonContract];
    this.forgetDocFiles(removedFiles);
    this.rebuildPrepayAttachments(prepay, po);
    this.resetPrepayFinanceSnapshot(prepay);
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: prepay.status,
      toStatus: prepay.status,
      actorId: actor.id,
      comment: (prepay.status === "rejected" ? "按驳回意见修改预付，尚未重新提交" : "修改预付草稿")
        + (files.length ? `；附合同附件 ${files.length} 个` : ""),
      skipped: false,
    });
    return clone(prepay);
  }

  submitPrepay(actorId: string, prepayId: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    const po = this.po(prepay.poId);
    if (actor.id !== prepay.applicantId) this.fail("FORBIDDEN_ROLE", "只有预付申请人可以提交", 403);
    const from = prepay.status;
    this.assertDraftOrRejected(from, "预付");
    this.assertNoOtherLivePrepay(po.id, prepay.id);
    const contractLine = this.readPrepayMoney(po.currency, "contract");
    const hasContractFile = (prepay.files || []).length > 0;
    if (compareAmount(prepay.amount, contractLine) >= 0 && !prepay.contractNo && !hasContractFile) {
      this.fail("CONTRACT_REQUIRED", "预付额已达合同阈值，必须附合同", 422);
    }
    if (!prepay.contractNo && !prepay.proformaInvoiceId && !hasContractFile) {
      this.fail("ATTACHMENT_REQUIRED", "预付必须附合同或形式发票之一", 422);
    }
    const full = compareAmount(prepay.amount, po.amount) === 0;
    if (full && !this.prepayPolicy.allowFullPrepay) {
      this.fail("FULL_PREPAY_NOT_ALLOWED", "未开启全额预付。预付额必须小于采购单", 422);
    }
    if (!full) {
      const ratio = this.prepayPolicy.ratioMax;
      if (ratio == null) this.fail("THRESHOLD_NOT_CONFIGURED", "PREPAY_RATIO_MAX 仍为占位符，未注入数值", 422);
      if (!withinRatio(prepay.amount, po.amount, ratio)) {
        this.fail("PREPAY_RATIO_EXCEEDED", "预付比例超过 PREPAY_RATIO_MAX", 422);
      }
    }
    prepay.fullPrepay = full;
    prepay.ratio = formatRatio(prepay.amount, po.amount);
    if (from === "rejected") {
      prepay.deptApproverId = null;
      prepay.financeCosignerId = null;
      prepay.ceoApproverId = null;
      prepay.financeGate = "pending";
      prepay.ceoGate = "pending";
    }
    prepay.rejectReason = null;
    prepay.status = "submitted";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "submitted",
      actorId: actor.id,
      comment: from === "rejected"
        ? "驳回后重新提交"
        : full ? "提交全额预付" : "提交预付申请",
      skipped: false,
    });
    return clone(prepay);
  }

  approvePrepayDept(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "submitted", "预付");
    this.requireRole(actor, "dept");
    if (actor.id === prepay.applicantId) {
      this.sod(actor, "PREPAY", prepay.id, prepay.status, "S3", "预付申请人不得担任部门审批人");
    }
    const band = this.prepayBand(prepay);
    prepay.deptApproverId = actor.id;
    prepay.status = "dept_approved";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "submitted",
      toStatus: "dept_approved",
      actorId: actor.id,
      comment: this.note("部门审批通过", comment),
      skipped: false,
    });
    this.routePrepayBand(prepay, actor, band);
    return clone(prepay);
  }

  rejectPrepayDept(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "submitted", "预付");
    this.requireRole(actor, "dept");
    if (actor.id === prepay.applicantId) {
      this.sod(actor, "PREPAY", prepay.id, prepay.status, "S3", "预付申请人不得担任部门审批人");
    }
    const reason = this.rejectReasonText(comment);
    prepay.deptApproverId = actor.id;
    prepay.rejectReason = reason;
    prepay.status = "rejected";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "submitted",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("部门驳回", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  /** 财务关卡激活时驳回。低额已跳过财务的预付不能从这里退回。 */
  rejectPrepayFinance(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "dept_approved", "预付");
    if (prepay.financeGate !== "required") this.fail("INVALID_STATE", "当前预付不需要财务加签", 409);
    this.requireRole(actor, "finance");
    const reason = this.rejectReasonText(comment);
    prepay.financeCosignerId = actor.id;
    prepay.rejectReason = reason;
    prepay.status = "rejected";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "dept_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务驳回", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  approvePrepayFinance(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "dept_approved", "预付");
    if (prepay.financeGate !== "required") this.fail("INVALID_STATE", "当前预付不需要财务加签", 409);
    this.requireRole(actor, "finance");
    prepay.financeCosignerId = actor.id;
    prepay.financeGate = "approved";
    prepay.status = "finance_cosigned";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "dept_approved",
      toStatus: "finance_cosigned",
      actorId: actor.id,
      comment: this.note("财务加签通过", comment),
      skipped: false,
    });
    if (prepay.ceoGate === "skipped") {
      this.skipPrepay(prepay, actor, "finance_cosigned", "ceo_approved", "未达预付总经理阈，跳过");
    }
    return clone(prepay);
  }

  approvePrepayCeo(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "finance_cosigned", "预付");
    if (prepay.ceoGate !== "required") this.fail("INVALID_STATE", "当前预付不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    prepay.ceoApproverId = actor.id;
    prepay.ceoGate = "approved";
    prepay.status = "ceo_approved";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "finance_cosigned",
      toStatus: "ceo_approved",
      actorId: actor.id,
      comment: this.note("总经理审批通过", comment),
      skipped: false,
    });
    return clone(prepay);
  }

  /** 总经理关卡激活时驳回。未达总经理阈的预付不能从这里退回。 */
  rejectPrepayCeo(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "finance_cosigned", "预付");
    if (prepay.ceoGate !== "required") this.fail("INVALID_STATE", "当前预付不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    const reason = this.rejectReasonText(comment);
    prepay.ceoApproverId = actor.id;
    prepay.rejectReason = reason;
    prepay.status = "rejected";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "finance_cosigned",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("总经理驳回", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  /**
   * 申请人取消草稿或已驳回预付。提交之后进入付款路径，不能再用取消退回。
   * 未再被引用的形式发票一并删掉，发票号可以重新使用。
   */
  cancelPrepay(actorId: string, prepayId: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    if (actor.id !== prepay.applicantId) this.fail("FORBIDDEN_ROLE", "只有预付申请人可以取消", 403);
    if (prepay.status !== "draft" && prepay.status !== "rejected") {
      this.fail("INVALID_STATE", "当前预付不能取消", 409);
    }
    const from = prepay.status;
    const invoiceId = prepay.proformaInvoiceId;
    prepay.proformaInvoiceId = null;
    if (invoiceId) this.removeProformaIfUnused(invoiceId, prepay.id);
    prepay.status = "cancelled";
    prepay.rejectReason = null;
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: from === "draft" ? "申请人取消预付草稿" : "申请人取消已驳回预付",
      skipped: false,
    });
    return clone(prepay);
  }

  approvePrepayPayment(actorId: string, prepayId: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertReadyForPrepayPayment(prepay);
    this.requireRole(actor, "finance");
    if (actor.id === prepay.applicantId) {
      this.sod(actor, "PREPAY", prepay.id, prepay.status, "S5", "预付申请人不得担任预付审批人");
    }
    const from = prepay.status;
    prepay.paymentApproverId = actor.id;
    prepay.status = "finance_payment_approved";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "finance_payment_approved",
      actorId: actor.id,
      comment: "批准预付待付",
      skipped: false,
    });
    return clone(prepay);
  }

  payPrepay(actorId: string, prepayId: string, bankRef: string, files?: unknown): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "finance_payment_approved", "预付");
    this.requireRole(actor, "cashier");
    if (!prepay.paymentApproverId) this.fail("INVALID_STATE", "缺少预付审批人", 409);
    if (actor.id === prepay.applicantId || actor.id === prepay.paymentApproverId) {
      this.sod(actor, "PREPAY", prepay.id, prepay.status, "S5", "预付申请人、预付审批人、预付付款人必须互不相同");
    }
    const ref = this.requiredText(bankRef, "银行回单号");
    if (ref.length > 64) this.fail("INVALID_BANK_REF", "银行回单号过长");
    const receipts = this.resolveDocFiles(files, new Map(), new Set(), "receipt");
    prepay.payerId = actor.id;
    prepay.bankRef = ref;
    prepay.files = [...prepay.files, ...receipts];
    prepay.paidAt = this.now();
    prepay.status = "paid";
    prepay.updatedAt = prepay.paidAt;
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "finance_payment_approved",
      toStatus: "paid",
      actorId: actor.id,
      comment: "出纳付预付款",
      skipped: false,
    });
    return clone(prepay);
  }

  /** ①-P5 财务退回：加签/总经理通过后、付款批准前可以退回申请人。 */
  rejectPrepayPayment(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.requireRole(actor, "finance");
    if (
      prepay.status !== "dept_approved" &&
      prepay.status !== "finance_cosigned" &&
      prepay.status !== "ceo_approved"
    ) {
      this.fail("INVALID_STATE", `预付状态是 ${prepay.status}，不能退回`, 409);
    }
    const reason = this.rejectReasonText(comment);
    const from = prepay.status;
    prepay.rejectReason = reason;
    prepay.status = "rejected";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务退回预付", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  /** ①-P6 出纳退回：付款信息有误，退回后重新提交预付。 */
  rejectPrepayPay(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.requireRole(actor, "cashier");
    this.assertStatus(prepay.status, "finance_payment_approved", "预付");
    const reason = this.rejectReasonText(comment);
    prepay.rejectReason = reason;
    prepay.status = "rejected";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "finance_payment_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("出纳退回预付", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  accruePrepay(actorId: string, prepayId: string, voucherRef: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "paid", "预付");
    this.requireRole(actor, "finance");
    const ref = this.requiredText(voucherRef, "预付凭证号");
    if (ref.length > 64) this.fail("INVALID_INPUT", "预付凭证号过长");
    const po = this.po(prepay.poId);
    if (po.status !== "awaiting_prepay") this.fail("INVALID_STATE", "采购单不在待预付", 409);
    prepay.accrualBy = actor.id;
    prepay.accrualVoucherRef = ref;
    prepay.status = "accrued";
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "paid",
      toStatus: "accrued",
      actorId: actor.id,
      comment: "记预付账款（本地凭证号，不回写金蝶）",
      skipped: false,
    });
    prepay.status = "awaiting_delivery";
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "accrued",
      toStatus: "awaiting_delivery",
      actorId: actor.id,
      comment: "预付已挂账，等待到货",
      skipped: false,
    });
    const from = po.status;
    po.status = "awaiting_receipt";
    po.updatedAt = prepay.updatedAt;
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "awaiting_receipt",
      actorId: actor.id,
      comment: "预付完成，采购单转入待收货",
      skipped: false,
    });
    return clone(prepay);
  }

  /** ①-P7 撤销记账：凭证号写错且还没到货核销时，财务可以退回已付状态重记。 */
  undoPrepayAccrual(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "finance");
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "awaiting_delivery", "预付");
    const reason = this.rejectReasonText(comment);
    if (this.store.settleByPrepay(prepay.id)) this.fail("INVALID_STATE", "已核销，请先撤销核销", 409);
    if (this.store.reclaimByPrepay(prepay.id)) this.fail("INVALID_STATE", "已发起追索，不能撤销记账", 409);
    const po = this.po(prepay.poId);
    if (po.status !== "awaiting_receipt") {
      this.fail("INVALID_STATE", "采购单已开始收货或后续流程，不能撤销记账", 409);
    }
    if (this.confirmedGrns(po).length > 0 || this.store.grnsByPo(po.id).length > 0) {
      this.fail("INVALID_STATE", "已有收货记录，不能撤销记账", 409);
    }
    const from = prepay.status;
    prepay.accrualBy = null;
    prepay.accrualVoucherRef = null;
    prepay.overdueFlag = false;
    prepay.status = "paid";
    prepay.updatedAt = this.now();
    const poFrom = po.status;
    po.status = "awaiting_prepay";
    po.updatedAt = prepay.updatedAt;
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "paid",
      actorId: actor.id,
      comment: this.note("撤销预付记账，回到已付款重记", reason),
      skipped: false,
    });
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: poFrom,
      toStatus: "awaiting_prepay",
      actorId: actor.id,
      comment: "预付记账被撤销，采购单回到待预付",
      skipped: false,
    });
    return clone(prepay);
  }

  settlePrepay(actorId: string, prepayId: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.requireRole(actor, "finance");
    this.assertStatus(prepay.status, "awaiting_delivery", "预付");
    if (this.store.settleByPrepay(prepay.id)) this.fail("INVALID_STATE", "预付已核销", 409);
    const po = this.po(prepay.poId);
    if (po.status !== "matched") this.fail("INVALID_STATE", "须三单匹配后才能核销预付", 409);
    const match = this.store.matchByPo(po.id);
    const invoice = this.store.invoiceByPo(po.id);
    if (!match || !invoice || invoice.kind !== "formal") {
      this.fail("FORMAL_INVOICE_REQUIRED", "核销必须以正式进项发票和三单匹配为准", 422);
    }
    if (match.prepayId !== prepay.id) this.fail("INVALID_STATE", "匹配单未核对这笔预付", 409);
    const result = this.dp2(prepay.amount, invoice.amount);
    const now = this.now();
    const settleId = this.store.nextId("STL");
    const settle: PrepaySettle = {
      id: settleId,
      docNo: settleId,
      prepayId: prepay.id,
      invoiceId: invoice.id,
      matchId: match.id,
      dp2Result: result,
      tailPayId: null,
      refundId: null,
      status: "active",
      resetReason: null,
      createdAt: now,
      createdBy: actor.id,
    };
    this.store.settles.set(settle.id, settle);
    prepay.status = "settling";
    prepay.updatedAt = now;
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "awaiting_delivery",
      toStatus: "settling",
      actorId: actor.id,
      comment: `核销预付；核对结果 ${DP2_TEXT[result]}`,
      skipped: false,
    });
    this.audit({
      entity: "SETTLE",
      entityId: settle.id,
      fromStatus: null,
      toStatus: result,
      actorId: actor.id,
      comment: "预付核销",
      skipped: false,
    });
    if (result === "equal") {
      prepay.status = "settled_equal";
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: "settling",
        toStatus: "settled_equal",
        actorId: actor.id,
        comment: "预付等于票额，无尾款",
        skipped: false,
      });
      this.closePo(po, actor, "预付与票额相等，采购单关闭");
    } else if (result === "short") {
      prepay.status = "settled_with_balance";
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: "settling",
        toStatus: "settled_with_balance",
        actorId: actor.id,
        comment: "预付小于票额，待尾款",
        skipped: false,
      });
    }
    return clone(prepay);
  }

  /**
   * ①-P8 撤销核销：还没退溢付、还没付尾款时，财务可以撤销，预付回到待到货重做。
   * 相等档已关闭采购单的，一并把采购单退回已匹配并重开硬占用。
   */
  undoSettlePrepay(actorId: string, prepayId: string, comment?: string): PrepayRequest {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "finance");
    const prepay = this.prepay(prepayId);
    if (prepay.status !== "settling" && prepay.status !== "settled_equal" && prepay.status !== "settled_with_balance") {
      this.fail("INVALID_STATE", `预付状态是 ${prepay.status}，不能撤销核销`, 409);
    }
    const settle = this.store.settleByPrepay(prepay.id);
    if (!settle) this.fail("NOT_FOUND", "预付没有可撤销的核销", 404);
    if (settle.refundId) this.fail("INVALID_STATE", "溢付处理已发起，先退回或作废退款", 409);
    if (settle.tailPayId) this.fail("INVALID_STATE", "尾款已发起，先撤回付款申请", 409);
    const po = this.po(prepay.poId);
    if (po.status !== "matched" && po.status !== "closed") {
      this.fail("INVALID_STATE", "采购单已进入付款或收尾，不能撤销核销", 409);
    }
    const reason = this.rejectReasonText(comment);
    const from = prepay.status;
    const poFrom = po.status;
    settle.status = "reset";
    settle.resetReason = reason;
    prepay.status = "awaiting_delivery";
    prepay.updatedAt = this.now();
    if (poFrom === "closed") {
      this.openHold(actor, {
        budgetId: this.pr(po.prId).budgetId,
        companyCode: po.companyCode,
        currency: po.currency,
        amount: po.amount,
        kind: "hard",
        sourceEntity: "PO",
        sourceId: po.id,
        linkedPrId: po.prId,
      });
      po.reserveStatus = "hard";
      po.status = "matched";
      po.updatedAt = prepay.updatedAt;
      const pr = this.pr(po.prId);
      pr.reserveStatus = "hard";
      pr.updatedAt = po.updatedAt;
      this.audit({
        entity: "PO",
        entityId: po.id,
        fromStatus: poFrom,
        toStatus: "matched",
        actorId: actor.id,
        comment: "撤销预付核销，采购单退回已匹配并重开硬占用",
        skipped: false,
      });
    }
    this.audit({
      entity: "SETTLE",
      entityId: settle.id,
      fromStatus: "active",
      toStatus: "reset",
      actorId: actor.id,
      comment: this.note("撤销核销", reason),
      skipped: false,
    });
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "awaiting_delivery",
      actorId: actor.id,
      comment: this.note("撤销核销，回到待到货", reason),
      skipped: false,
    });
    return clone(prepay);
  }

  requestPrepayRefund(
    actorId: string,
    prepayId: string,
    input: { mode: string; reasonCode?: string },
  ): PrepayRefund {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "settling", "预付");
    const settle = this.store.settleByPrepay(prepay.id);
    if (!settle || settle.dp2Result !== "over") this.fail("INVALID_STATE", "只有溢付可以退款或挂账", 409);
    if (settle.refundId || this.store.refundByPrepay(prepay.id)) this.fail("INVALID_STATE", "溢付处理已存在", 409);
    const invoice = this.store.invoiceByPo(prepay.poId);
    if (!invoice) this.fail("INVALID_STATE", "缺少正式发票", 409);
    const amount = subtractAmount(prepay.amount, invoice.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_STATE", "没有溢付差额", 409);
    const now = this.now();
    const id = this.store.nextId("RFD");
    let mode: PrepayRefund["mode"];
    let status: PrepayRefund["status"];
    let financeApproverId: string | null = null;
    let reasonCode: string | null = null;
    if (input.mode === "refund") {
      this.requireRole(actor, "admin");
      mode = "refund";
      status = "requested";
    } else if (input.mode === "suspense") {
      this.requireRole(actor, "finance");
      mode = "suspense";
      reasonCode = this.reasonCode(input.reasonCode, "挂账原因码");
      status = "finance_approved";
      financeApproverId = actor.id;
    } else {
      this.fail("INVALID_INPUT", "溢付处理仅为 refund 或 suspense");
    }
    const refund: PrepayRefund = {
      id,
      docNo: id,
      prepayId: prepay.id,
      settleId: settle.id,
      mode,
      amount,
      status,
      requestedBy: actor.id,
      financeApproverId,
      executorId: null,
      reasonCode,
      bankRef: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.refunds.set(refund.id, refund);
    settle.refundId = refund.id;
    this.audit({
      entity: "REFUND",
      entityId: refund.id,
      fromStatus: null,
      toStatus: status,
      actorId: actor.id,
      comment: mode === "refund" ? "行政发起退款" : `财务负责人批准挂账，原因码 ${reasonCode}`,
      skipped: false,
    });
    return clone(refund);
  }

  approvePrepayRefund(actorId: string, prepayId: string): PrepayRefund {
    const actor = this.requireUser(actorId);
    const refund = this.refundOf(prepayId);
    this.requireRole(actor, "finance");
    if (refund.mode !== "refund") this.fail("INVALID_STATE", "挂账已由财务负责人批准", 409);
    this.assertStatus(refund.status, "requested", "退款");
    if (actor.id === refund.requestedBy) {
      this.fail("REFUND_SELF_APPROVAL", "退款申请人不得审批自己的退款", 409);
    }
    refund.financeApproverId = actor.id;
    refund.status = "finance_approved";
    refund.updatedAt = this.now();
    this.audit({
      entity: "REFUND",
      entityId: refund.id,
      fromStatus: "requested",
      toStatus: "finance_approved",
      actorId: actor.id,
      comment: "财务批准退款",
      skipped: false,
    });
    return clone(refund);
  }

  /** ①-P10 财务退回退款申请：金额或方式有误，退回后行政可重新发起。 */
  rejectPrepayRefund(actorId: string, prepayId: string, comment?: string): PrepayRefund {
    const actor = this.requireUser(actorId);
    const refund = this.refundOf(prepayId);
    this.requireRole(actor, "finance");
    if (refund.mode !== "refund") this.fail("INVALID_STATE", "挂账不经审批，不能退回", 409);
    this.assertStatus(refund.status, "requested", "退款");
    if (actor.id === refund.requestedBy) {
      this.fail("REFUND_SELF_APPROVAL", "退款申请人不得退回自己的退款", 409);
    }
    const reason = this.rejectReasonText(comment);
    refund.status = "rejected";
    refund.updatedAt = this.now();
    const settle = this.store.settles.get(refund.settleId);
    if (settle) settle.refundId = null;
    this.audit({
      entity: "REFUND",
      entityId: refund.id,
      fromStatus: "requested",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务退回退款申请", reason),
      skipped: false,
    });
    return clone(refund);
  }

  /** ①-P10 执行前退回：退款信息不对，退回后重新发起。 */
  rejectPrepayRefundExecution(actorId: string, prepayId: string, comment?: string): PrepayRefund {
    const actor = this.requireUser(actorId);
    const refund = this.refundOf(prepayId);
    if (refund.status !== "finance_approved") {
      this.fail("INVALID_STATE", "退款不在待执行状态", 409);
    }
    this.requireRole(actor, refund.mode === "refund" ? "cashier" : "finance");
    if (refund.mode === "refund" && actor.id === refund.financeApproverId) {
      this.fail("REFUND_EXECUTOR_CONFLICT", "退款审批人不得退回或执行同一笔退款", 409);
    }
    const reason = this.rejectReasonText(comment);
    const from = refund.status;
    refund.status = "rejected";
    refund.updatedAt = this.now();
    const settle = this.store.settles.get(refund.settleId);
    if (settle) settle.refundId = null;
    this.audit({
      entity: "REFUND",
      entityId: refund.id,
      fromStatus: from,
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note(refund.mode === "refund" ? "出纳退回退款执行" : "财务退回挂账确认", reason),
      skipped: false,
    });
    return clone(refund);
  }

  executePrepayRefund(actorId: string, prepayId: string, bankRef?: string): PrepayRefund {
    const actor = this.requireUser(actorId);
    const prepay = this.prepay(prepayId);
    const refund = this.refundOf(prepay.id);
    this.assertStatus(refund.status, "finance_approved", "退款");
    this.assertStatus(prepay.status, "settling", "预付");
    if (!refund.financeApproverId) this.fail("INVALID_STATE", "缺少溢付审批人", 409);
    let ref: string | null = null;
    if (refund.mode === "refund") {
      this.requireRole(actor, "cashier");
      if (actor.id === refund.financeApproverId) {
        this.fail("REFUND_EXECUTOR_CONFLICT", "退款审批人不得执行收款", 409);
      }
      ref = this.requiredText(bankRef ?? "", "银行回单号");
      if (ref.length > 64) this.fail("INVALID_BANK_REF", "银行回单号过长");
    } else {
      this.requireRole(actor, "finance");
      if ((bankRef ?? "").trim()) this.fail("INVALID_INPUT", "挂账不填写银行回单号");
    }
    const po = this.po(prepay.poId);
    if (po.status !== "matched") this.fail("INVALID_STATE", "采购单不在可结清状态", 409);
    refund.executorId = actor.id;
    refund.bankRef = ref;
    refund.status = "executed";
    refund.updatedAt = this.now();
    prepay.status = "settled_with_refund";
    prepay.updatedAt = refund.updatedAt;
    this.audit({
      entity: "REFUND",
      entityId: refund.id,
      fromStatus: "finance_approved",
      toStatus: "executed",
      actorId: actor.id,
      comment: refund.mode === "refund" ? "出纳执行退款" : "确认挂账",
      skipped: false,
    });
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "settling",
      toStatus: "settled_with_refund",
      actorId: actor.id,
      comment: refund.mode === "refund" ? "溢付已退款" : "溢付已挂账",
      skipped: false,
    });
    this.closePo(po, actor, "溢付结清，采购单关闭");
    return clone(refund);
  }

  /**
   * ①-E1。财务按 PREPAY_OVERDUE_DAYS 列出已付未验收超期清单，并把仍在待到货的单据标成 overdue_flagged。
   * 天数未配置时拒绝，不套默认天数。
   */
  scanPrepayOverdue(actorId: string): {
    overdueDays: number;
    asOf: string;
    items: OverdueListItem[];
    flagged: string[];
  } {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "finance");
    const now = this.clock();
    const collected = this.collectOverdue(now);
    const flagged: string[] = [];
    for (const item of collected.items) {
      if (item.status !== "awaiting_delivery") continue;
      const prepay = this.prepay(item.prepayId);
      const from = prepay.status;
      prepay.overdueFlag = true;
      prepay.status = "overdue_flagged";
      prepay.updatedAt = now.toISOString();
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: from,
        toStatus: "overdue_flagged",
        actorId: actor.id,
        comment: `超期清单：已付 ${item.ageDays} 天未验收，阈值 ${collected.overdueDays} 天`,
        skipped: false,
      });
      item.status = "overdue_flagged";
      item.flagged = true;
      flagged.push(prepay.id);
    }
    return { overdueDays: collected.overdueDays, asOf: now.toISOString(), items: collected.items, flagged };
  }

  listPrepayOverdue(): { overdueDays: number; asOf: string; items: OverdueListItem[] } {
    const now = this.clock();
    const collected = this.collectOverdue(now);
    return { overdueDays: collected.overdueDays, asOf: now.toISOString(), items: collected.items };
  }

  recordPrepayChase(
    actorId: string,
    prepayId: string,
    input: { outcome: string; note?: string; promisedDeliveryDate?: string },
  ): OverdueChase {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const prepay = this.prepay(prepayId);
    if (prepay.status !== "overdue_flagged" && prepay.status !== "chasing") {
      this.fail("INVALID_STATE", "只有超期清单中的预付可以跟催", 409);
    }
    const outcome = this.chaseOutcome(input.outcome);
    const note = this.requiredText(input.note ?? "", "跟催记录");
    let promisedDeliveryDate: string | null = null;
    if (outcome === "promised") {
      promisedDeliveryDate = this.isoDate(input.promisedDeliveryDate ?? "", "承诺交期");
      const today = utcDay(this.clock());
      if (promisedDeliveryDate <= today) {
        this.fail("INVALID_DATE", "承诺交期必须晚于今天", 422);
      }
    } else if ((input.promisedDeliveryDate ?? "").trim()) {
      this.fail("INVALID_INPUT", "无果跟催不填写承诺交期");
    }
    const now = this.now();
    const id = this.store.nextId("CHS");
    const chase: OverdueChase = {
      id,
      docNo: id,
      prepayId: prepay.id,
      outcome,
      note,
      promisedDeliveryDate,
      actorId: actor.id,
      createdAt: now,
    };
    this.store.chases.set(chase.id, chase);
    prepay.promisedDeliveryDate = promisedDeliveryDate;
    const from = prepay.status;
    if (from === "overdue_flagged") prepay.status = "chasing";
    prepay.updatedAt = now;
    if (from !== prepay.status) {
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: from,
        toStatus: prepay.status,
        actorId: actor.id,
        comment: outcome === "promised" ? `跟催，供应商承诺 ${promisedDeliveryDate}` : "跟催，无果",
        skipped: false,
      });
    }
    this.audit({
      entity: "CHASE",
      entityId: chase.id,
      fromStatus: null,
      toStatus: outcome,
      actorId: actor.id,
      comment: note,
      skipped: false,
    });
    return clone(chase);
  }

  requestPrepayReclaim(actorId: string, prepayId: string): PrepayReclaim {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "admin");
    const prepay = this.prepay(prepayId);
    this.assertStatus(prepay.status, "chasing", "预付");
    if (this.store.chasesByPrepay(prepay.id).length < 1) {
      this.fail("CHASE_REQUIRED", "追索前必须先有跟催记录", 409);
    }
    if (this.store.reclaimByPrepay(prepay.id)) this.fail("INVALID_STATE", "追索已存在", 409);
    const today = utcDay(this.clock());
    if (prepay.promisedDeliveryDate && prepay.promisedDeliveryDate >= today) {
      this.fail("PROMISE_OPEN", "供应商承诺交期未到，不能发起追索", 409);
    }
    const now = this.now();
    const id = this.store.nextId("RCL");
    const reclaim: PrepayReclaim = {
      id,
      docNo: id,
      prepayId: prepay.id,
      amount: prepay.amount,
      status: "requested",
      requestedBy: actor.id,
      executorId: null,
      bankRef: null,
      reversalVoucherRef: null,
      disputeReason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.reclaims.set(reclaim.id, reclaim);
    prepay.status = "reclaim_requested";
    prepay.updatedAt = now;
    this.audit({
      entity: "RECLAIM",
      entityId: reclaim.id,
      fromStatus: null,
      toStatus: "requested",
      actorId: actor.id,
      comment: "退款/追索申请",
      skipped: false,
    });
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "chasing",
      toStatus: "reclaim_requested",
      actorId: actor.id,
      comment: "追索启动",
      skipped: false,
    });
    return clone(reclaim);
  }

  /** ①-E3 出纳退回追索申请：信息不全，退回后预付回到跟催中。 */
  rejectPrepayReclaim(actorId: string, prepayId: string, comment?: string): PrepayReclaim {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "cashier");
    const prepay = this.prepay(prepayId);
    const reclaim = this.reclaimOf(prepay.id);
    this.assertStatus(prepay.status, "reclaim_requested", "预付");
    this.assertStatus(reclaim.status, "requested", "追索");
    if (actor.id === reclaim.requestedBy) {
      this.fail("RECLAIM_EXECUTOR_CONFLICT", "追索申请人不得退回自己的追索", 409);
    }
    const reason = this.rejectReasonText(comment);
    reclaim.status = "rejected";
    reclaim.updatedAt = this.now();
    prepay.status = "chasing";
    prepay.updatedAt = reclaim.updatedAt;
    this.audit({
      entity: "RECLAIM",
      entityId: reclaim.id,
      fromStatus: "requested",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("出纳退回追索申请", reason),
      skipped: false,
    });
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: "reclaim_requested",
      toStatus: "chasing",
      actorId: actor.id,
      comment: "追索被退回，预付回到跟催中",
      skipped: false,
    });
    return clone(reclaim);
  }

  executePrepayReclaim(
    actorId: string,
    prepayId: string,
    input: { outcome: string; bankRef?: string; reversalVoucherRef?: string; disputeReason?: string },
  ): PrepayReclaim {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "cashier");
    const prepay = this.prepay(prepayId);
    const reclaim = this.reclaimOf(prepay.id);
    this.assertStatus(prepay.status, "reclaim_requested", "预付");
    this.assertStatus(reclaim.status, "requested", "追索");
    if (actor.id === reclaim.requestedBy) {
      this.fail("RECLAIM_EXECUTOR_CONFLICT", "追索申请人不得执行收款", 409);
    }
    const po = this.po(prepay.poId);
    const now = this.now();
    if (input.outcome === "reclaimed") {
      const bankRef = this.requiredText(input.bankRef ?? "", "银行回单号");
      if (bankRef.length > 64) this.fail("INVALID_BANK_REF", "银行回单号过长");
      const reversalVoucherRef = this.requiredText(input.reversalVoucherRef ?? "", "冲预付凭证号");
      if (reversalVoucherRef.length > 64) this.fail("INVALID_INPUT", "冲预付凭证号过长");
      reclaim.bankRef = bankRef;
      reclaim.reversalVoucherRef = reversalVoucherRef;
      reclaim.status = "reclaimed";
      prepay.status = "reclaimed";
      this.audit({
        entity: "RECLAIM",
        entityId: reclaim.id,
        fromStatus: "requested",
        toStatus: "reclaimed",
        actorId: actor.id,
        comment: "出纳收款入账，并记本地冲预付凭证（不回写金蝶）",
        skipped: false,
      });
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: "reclaim_requested",
        toStatus: "reclaimed",
        actorId: actor.id,
        comment: "超期追索已结清",
        skipped: false,
      });
      this.closePo(po, actor, "追索结清，采购单关闭");
    } else if (input.outcome === "disputed") {
      if ((input.bankRef ?? "").trim() || (input.reversalVoucherRef ?? "").trim()) {
        this.fail("INVALID_INPUT", "挂纠纷不填写回单或冲预付凭证");
      }
      reclaim.disputeReason = this.reasonCode(input.disputeReason, "纠纷原因码");
      reclaim.status = "disputed";
      prepay.status = "disputed";
      this.audit({
        entity: "RECLAIM",
        entityId: reclaim.id,
        fromStatus: "requested",
        toStatus: "disputed",
        actorId: actor.id,
        comment: `挂纠纷，原因码 ${reclaim.disputeReason}`,
        skipped: false,
      });
      this.audit({
        entity: "PREPAY",
        entityId: prepay.id,
        fromStatus: "reclaim_requested",
        toStatus: "disputed",
        actorId: actor.id,
        comment: "超期追索挂纠纷，采购单不关闭",
        skipped: false,
      });
    } else {
      this.fail("INVALID_INPUT", "追索执行结果仅为 reclaimed 或 disputed");
    }
    reclaim.executorId = actor.id;
    reclaim.updatedAt = now;
    prepay.overdueFlag = false;
    prepay.updatedAt = now;
    return clone(reclaim);
  }

  createPreApproval(
    actorId: string,
    input: {
      companyCode?: string;
      currency: string;
      deptId: string;
      purpose: string;
      amount?: string;
      capexChoice?: unknown;
      /** 有则按栏计算金额。无则沿用抬头 amount。 */
      lines?: unknown;
    },
  ): PreApproval {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "applicant");
    const currency = this.currency(input.currency);
    const companyCode = this.companyFromInput(input.companyCode, currency);
    this.assertCompanyCurrency(companyCode, currency);
    const deptId = this.requiredText(input.deptId, "部门");
    const purpose = this.requiredText(input.purpose, "事由");
    const lined = input.lines !== undefined;
    const lines = lined ? this.buildPreLines(input.lines, new Map()) : [];
    const amount = lined
      ? this.sumLineAmounts(lines)
      : this.positiveAmount(input.amount, "事前金额必须大于 0");
    const capex = this.resolveCapexForLines({
      actor,
      currency,
      amount,
      rawChoice: input.capexChoice,
      previous: null,
      lines,
    });
    const capexConflict = capex.conflict;
    const now = this.now();
    const id = this.store.nextId("PRE");
    const pre: PreApproval = {
      id,
      docNo: id,
      companyCode,
      currency,
      amount,
      status: "draft",
      applicantId: actor.id,
      deptId,
      purpose,
      deptApproverId: null,
      capexConflict,
      financeGate: "pending",
      financeCosignerId: null,
      rfqRequired: null,
      rfqDone: false,
      rfqQuotes: [],
      rfqShortReason: null,
      rfqCheckedById: null,
      rfqCheckedAt: null,
      rfqSelectedQuoteId: null,
      rfqSelectedById: null,
      rfqSelectedAt: null,
      rfqNonLowestReason: null,
      purchaseArrangedAt: null,
      consumedByExpenseId: null,
      rejectReason: null,
      lines,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.pres.set(pre.id, pre);
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: null,
      toStatus: "draft",
      actorId: actor.id,
      comment: "创建事前申请草稿" + capex.note,
      skipped: false,
    });
    return clone(pre);
  }

  /** 申请人修改草稿或已驳回的事前申请。驳回理由保留到重新提交成功。 */
  updatePreApproval(
    actorId: string,
    preId: string,
    input: {
      companyCode?: string;
      currency?: string;
      deptId: string;
      purpose: string;
      amount?: string;
      capexChoice?: unknown;
      lines?: unknown;
    },
  ): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.assertDocOwner(actor, pre.applicantId, "事前");
    this.assertDraftOrRejected(pre.status, "事前申请");
    if (pre.consumedByExpenseId) this.fail("PRE_ALREADY_CONSUMED", "事前申请已被报销占用", 409);
    this.assertSameCompanyCurrency(pre.companyCode, pre.currency, input.companyCode, input.currency);
    const deptId = this.requiredText(input.deptId, "部门");
    const purpose = this.requiredText(input.purpose, "事由");
    const retainable = input.lines !== undefined ? this.imageIndex(pre.lines) : null;
    const previousIds = retainable ? [...retainable.keys()] : [];
    const nextLines = input.lines !== undefined ? this.buildPreLines(input.lines, retainable!) : pre.lines;
    const nextAmount = input.lines !== undefined ? this.sumLineAmounts(nextLines) : this.positiveAmount(input.amount, "事前金额必须大于 0");
    const capex = this.resolveCapexForLines({
      actor,
      currency: pre.currency,
      amount: nextAmount,
      rawChoice: input.capexChoice,
      previous: pre.capexConflict,
      lines: nextLines,
    });
    const capexConflict = capex.conflict;
    pre.deptId = deptId;
    pre.purpose = purpose;
    pre.capexConflict = capexConflict;
    pre.lines = nextLines;
    pre.amount = nextAmount;
    if (retainable) this.forgetImages(previousIds);
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: pre.status,
      toStatus: pre.status,
      actorId: actor.id,
      comment: (pre.status === "rejected" ? "按驳回意见修改事前申请，尚未重新提交" : "修改事前草稿") + capex.note,
      skipped: false,
    });
    return clone(pre);
  }

  submitPreApproval(actorId: string, preId: string, input: { capexChoice?: unknown } = {}): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    if (actor.id !== pre.applicantId) this.fail("FORBIDDEN_ROLE", "只有事前申请人可以提交", 403);
    const from = pre.status;
    this.assertDraftOrRejected(from, "事前申请");
    const capex = this.resolveCapexForLines({
      actor,
      currency: pre.currency,
      amount: pre.amount,
      rawChoice: input.capexChoice,
      previous: pre.capexConflict,
      lines: pre.lines,
    });
    const capexConflict = capex.conflict;
    if (from === "rejected") {
      pre.deptApproverId = null;
      pre.financeGate = "pending";
      pre.financeCosignerId = null;
      pre.purchaseArrangedAt = null;
      this.resetPreRfq(pre);
    }
    pre.capexConflict = capexConflict;
    pre.rejectReason = null;
    pre.status = "submitted";
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: "submitted",
      actorId: actor.id,
      comment: (from === "rejected" ? "驳回后重新提交" : "提交事前申请") + capex.note,
      skipped: false,
    });
    return clone(pre);
  }

  approvePreApproval(actorId: string, preId: string, comment?: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.assertStatus(pre.status, "submitted", "事前申请");
    this.requireRole(actor, "dept");
    if (actor.id === pre.applicantId) {
      this.sod(actor, "PRE", pre.id, pre.status, "S3", "事前申请人不得担任部门审批人");
    }
    // 两个关卡：先行政比价（申请环节核对市场价），比价完再按金额决定要不要财务加签。
    const needFinance = this.reimburseOver(pre.amount, pre.currency);
    const needRfq = this.preRfqRequired(pre.amount, pre.currency);
    pre.deptApproverId = actor.id;
    pre.financeGate = needFinance ? "required" : "skipped";
    pre.rfqRequired = needRfq;
    pre.status = needRfq ? "rfq_pending" : (needFinance ? "dept_approved" : "approved");
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: "submitted",
      toStatus: pre.status,
      actorId: actor.id,
      comment: needRfq
        ? this.note("事前审批通过，达比价门槛，转行政专员比价", comment)
        : needFinance
          ? this.note("事前审批通过，达报销限额，转财务加签", comment)
          : this.note("事前审批通过，未达报销限额，跳过财务加签", comment),
      skipped: !needRfq && !needFinance,
      ...(!needRfq && !needFinance ? { skippedReason: "below_threshold" as const } : {}),
    });
    return clone(pre);
  }

  /**
   * 事前比价：员工垫付之前，行政按市场报价核对申请金额是否合理。
   * 1–10 家，不足 3 家要写原因，每家可挂报价单；登记完才轮到财务加签。
   */
  recordPreRfq(
    actorId: string,
    preId: string,
    quotes: Array<{ vendorName: string; amount: string; note?: string | null; files?: unknown }>,
    shortQuoteReason?: string,
  ): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.requireRole(actor, "admin");
    this.assertStatus(pre.status, "rfq_pending", "事前申请");
    if (pre.rfqRequired !== true) this.fail("INVALID_STATE", "该事前申请未达比价门槛，不需要比价", 409);
    if (!Array.isArray(quotes) || quotes.length < 1) this.fail("RFQ_QUOTES", "至少要登记 1 家报价", 422);
    if (quotes.length > 10) this.fail("RFQ_QUOTES", "最多登记 10 家报价", 422);
    const shortReason = typeof shortQuoteReason === "string" ? shortQuoteReason.trim() : "";
    if (quotes.length < 3) {
      if (!shortReason) {
        this.fail(
          "RFQ_SHORT_REASON_REQUIRED",
          `只登记 ${quotes.length} 家报价时，必须说明为什么不足 3 家（如唯一供应商、指定品牌、市场只有这几家）`,
          422,
        );
      }
      if (shortReason.length > 200) {
        this.fail("RFQ_SHORT_REASON_REQUIRED", "不足 3 家的原因不要超过 200 字", 422);
      }
    }
    const names = new Set<string>();
    const seenFiles = new Set<string>();
    let fileCount = 0;
    const normalized = quotes.map((quote, index) => {
      const vendorName = this.requiredText(quote.vendorName, "供应商");
      if (names.has(vendorName)) this.fail("RFQ_QUOTES", "供应商名称重复", 422);
      names.add(vendorName);
      const amount = formatStored(quote.amount);
      if (compareAmount(amount, "0.00") <= 0) {
        this.fail("RFQ_QUOTES", `第 ${index + 1} 家（${vendorName}）的报价金额必须大于 0`, 422);
      }
      const note = this.optionalText(quote.note, "报价备注");
      const files = this.resolveDocFiles(quote.files, new Map(), seenFiles, "quote");
      fileCount += files.length;
      return {
        id: this.store.nextId("QUOTE"),
        vendorName,
        amount,
        note,
        files,
      };
    });
    const now = this.now();
    const from = pre.status;
    pre.rfqQuotes = normalized;
    pre.rfqShortReason = quotes.length < 3 ? shortReason : null;
    pre.rfqDone = true;
    pre.rfqCheckedById = actor.id;
    pre.rfqCheckedAt = now;
    // 登记完不直接往下走：报价要回给申请人看，他选定按哪家买才继续。
    pre.status = "rfq_done";
    pre.updatedAt = now;
    const lowest = normalized.reduce((min, quote) => (compareAmount(quote.amount, min) < 0 ? quote.amount : min), normalized[0]!.amount);
    const diff = formatAmount(parseAmount(pre.amount) - parseAmount(lowest));
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: pre.status,
      actorId: actor.id,
      comment: (quotes.length < 3
        ? `${quotes.length} 家比价（不足 3 家：${shortReason}）`
        : `${quotes.length} 家比价`)
        + `；申请 ${pre.amount}，最低报价 ${lowest}，差额 ${diff}`
        + (fileCount ? `；附报价单附件 ${fileCount} 个` : "")
        + "；待申请人确认按哪家买",
      skipped: false,
    });
    return clone(pre);
  }

  /**
   * 申请人看完行政登记的报价，选定按哪家买。
   * 选完才继续：达报销限额转财务加签，未达直接批准；之后才能垫付、报销。
   */
  confirmPreRfq(
    actorId: string,
    preId: string,
    quoteId: string,
    comment?: string,
    nonLowestReason?: string,
  ): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.requireRole(actor, "applicant");
    if (pre.applicantId !== actor.id) {
      this.fail("FORBIDDEN_ROLE", "只有申请人本人可以选定报价", 403);
    }
    // 手快双击 / 网络重试：同一家报价已经选定并推进过，直接回当前单据，不报 409。
    if (
      pre.rfqSelectedQuoteId === quoteId
      && (pre.status === "dept_approved" || pre.status === "approved")
    ) {
      return clone(pre);
    }
    this.assertStatus(pre.status, "rfq_done", "事前申请");
    const selected = (pre.rfqQuotes || []).find((quote) => quote.id === quoteId);
    if (!selected) {
      this.fail("RFQ_QUOTE_NOT_FOUND", "选定的报价不属于这张事前申请，请刷新后重选", 422);
    }
    // 不是选的最低价：必须写清为什么，否则不许选定继续。
    const lowest = (pre.rfqQuotes || []).reduce(
      (min, quote) => (compareAmount(quote.amount, min) < 0 ? quote.amount : min),
      selected.amount,
    );
    let keptNonLowestReason: string | null = null;
    if (compareAmount(selected.amount, lowest) > 0) {
      const text = typeof nonLowestReason === "string" ? nonLowestReason.trim() : "";
      if (!text) {
        this.fail(
          "RFQ_NON_LOWEST_REASON_REQUIRED",
          `选定的「${selected.vendorName}」报价 ${selected.amount} 不是最低价（最低 ${lowest}），必须填写未选最低价的原因`,
          422,
        );
      }
      if (text.length > 200) {
        this.fail("RFQ_NON_LOWEST_REASON_REQUIRED", "未选最低价的原因不要超过 200 字", 422);
      }
      keptNonLowestReason = text;
    }
    const needFinance = pre.financeGate === "required";
    const from = pre.status;
    const now = this.now();
    pre.rfqSelectedQuoteId = selected.id;
    pre.rfqSelectedById = actor.id;
    pre.rfqSelectedAt = now;
    pre.rfqNonLowestReason = keptNonLowestReason;
    pre.status = needFinance ? "dept_approved" : "approved";
    pre.updatedAt = now;
    const diff = formatAmount(parseAmount(pre.amount) - parseAmount(selected.amount));
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: pre.status,
      actorId: actor.id,
      comment: this.note(
        `申请人确认比价：选定 ${selected.vendorName} ${selected.amount}；申请 ${pre.amount}，差额 ${diff}`
          + (keptNonLowestReason ? `；非最低价 ${lowest}，原因：${keptNonLowestReason}` : ""),
        comment,
      ),
      skipped: false,
    });
    if (!needFinance) {
      this.audit({
        entity: "PRE",
        entityId: pre.id,
        fromStatus: "approved",
        toStatus: "approved",
        actorId: actor.id,
        comment: "未达报销限额，跳过财务加签",
        skipped: true,
        skippedReason: "below_threshold",
      });
    }
    return clone(pre);
  }

  /** 事前比价退回：价格明显不合理或申请金额明显偏离市场，退回申请人，理由必填。 */
  rejectPreRfq(actorId: string, preId: string, comment?: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.requireRole(actor, "admin");
    this.assertStatus(pre.status, "rfq_pending", "事前申请");
    const reason = this.rejectReasonText(comment);
    const from = pre.status;
    pre.rejectReason = reason;
    pre.deptApproverId = null;
    pre.financeGate = "pending";
    pre.financeCosignerId = null;
    this.resetPreRfq(pre);
    pre.status = "rejected";
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("比价退回", reason),
      skipped: false,
    });
    return clone(pre);
  }

  /** 部门批后、金额达报销限额：财务加签通过才成为已批准，可提报销。 */
  cosignPreApproval(actorId: string, preId: string, comment?: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.assertStatus(pre.status, "dept_approved", "事前申请");
    if (pre.financeGate !== "required") this.fail("INVALID_STATE", "当前事前申请不需要财务加签", 409);
    this.requireRole(actor, "finance");
    pre.financeCosignerId = actor.id;
    pre.financeGate = "approved";
    pre.status = "approved";
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: "dept_approved",
      toStatus: "approved",
      actorId: actor.id,
      comment: this.note("事前超额，财务加签通过", comment),
      skipped: false,
    });
    return clone(pre);
  }

  /** 财务退回加签：回到申请人改单，部门与财务签字都清空。 */
  rejectPreCosign(actorId: string, preId: string, comment?: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.assertStatus(pre.status, "dept_approved", "事前申请");
    if (pre.financeGate !== "required") this.fail("INVALID_STATE", "当前事前申请不需要财务加签", 409);
    this.requireRole(actor, "finance");
    const reason = this.rejectReasonText(comment);
    pre.rejectReason = reason;
    pre.deptApproverId = null;
    pre.financeCosignerId = null;
    pre.financeGate = "pending";
    pre.status = "rejected";
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: "dept_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务退回加签", reason),
      skipped: false,
    });
    return clone(pre);
  }

  rejectPreApproval(actorId: string, preId: string, comment?: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    this.assertStatus(pre.status, "submitted", "事前申请");
    this.requireRole(actor, "dept");
    if (actor.id === pre.applicantId) {
      this.sod(actor, "PRE", pre.id, pre.status, "S3", "事前申请人不得担任部门审批人");
    }
    const reason = this.rejectReasonText(comment);
    pre.deptApproverId = actor.id;
    pre.rejectReason = reason;
    pre.status = "rejected";
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: "submitted",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("事前驳回", reason),
      skipped: false,
    });
    return clone(pre);
  }

  cancelPreApproval(actorId: string, preId: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    if (actor.id !== pre.applicantId) this.fail("FORBIDDEN_ROLE", "只有事前申请人可以取消", 403);
    if (
      pre.status !== "draft"
      && pre.status !== "submitted"
      && pre.status !== "rfq_pending"
      && pre.status !== "rfq_done"
      && pre.status !== "dept_approved"
      && pre.status !== "approved"
      && pre.status !== "rejected"
    ) {
      this.fail("INVALID_STATE", "当前事前申请不能取消", 409);
    }
    if (pre.consumedByExpenseId) this.fail("PRE_ALREADY_CONSUMED", "事前申请已被报销占用", 409);
    const from = pre.status;
    pre.status = "cancelled";
    pre.rejectReason = null;
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: "申请人取消事前申请",
      skipped: false,
    });
    return clone(pre);
  }

  /**
   * 审批通过后的反馈环节：申请人确认已经安排采购（垫付/下单），
   * 之后才进入提报销。重复确认幂等，不改时间也不重复写审计。
   */
  arrangePrePurchase(actorId: string, preId: string): PreApproval {
    const actor = this.requireUser(actorId);
    const pre = this.preApproval(preId);
    if (pre.applicantId !== actor.id) this.fail("FORBIDDEN_ROLE", "只有申请人本人可以确认安排采购", 403);
    if (pre.status !== "approved") {
      this.fail("INVALID_STATE", "只有审批通过的事前申请才能确认安排采购", 409);
    }
    if (pre.purchaseArrangedAt) return clone(pre);
    const now = this.now();
    pre.purchaseArrangedAt = now;
    pre.updatedAt = now;
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: pre.status,
      toStatus: pre.status,
      actorId: actor.id,
      comment: "事前审批通过，可以安排采购；申请人确认已安排采购，接下来提报销",
      skipped: false,
    });
    return clone(pre);
  }

  createExpense(
    actorId: string,
    input: {
      preApprovalId?: string;
      purpose: string;
      /** 栏里带品名、数量、单价时忽略，金额改为各栏合计。 */
      amount?: string;
      invoiceNos: unknown;
      /** 有则按栏保存发票号码、发票附件和品项。无则沿用 invoiceNos。 */
      lines?: unknown;
      employeeAccount: string;
      capexChoice?: unknown;
      /** 证明材料：付款记录、订单截图、聊天记录等。 */
      proofFiles?: unknown;
    },
  ): ExpenseClaim {
    const actor = this.requireUser(actorId);
    this.requireRole(actor, "applicant");
    const preApprovalId = (input.preApprovalId ?? "").trim();
    if (!preApprovalId) {
      this.fail("PRE_REQUIRED", "无事前申请不可提报销。require_pre_approval 固定为 true", 422);
    }
    const pre = this.store.pres.get(preApprovalId);
    if (!pre) this.fail("PRE_REQUIRED", "事前申请不存在，不可提报销", 422);
    // 报销的发票由员工本人上传：申请人只能报自己的事前单，财务 / 行政 / 出纳都不能代建代改。
    if (pre.applicantId !== actor.id) this.fail("FORBIDDEN_ROLE", "只能报销自己的事前申请", 403);
    this.assertPreOpenForExpense(pre);
    const purpose = this.requiredText(input.purpose, "事由");
    const parsed = this.parseExpenseDrafts(input.lines, input.invoiceNos);
    this.assertExpenseInvoicesFree(parsed.invoiceNos);
    const employeeAccount = this.accountNo(input.employeeAccount);
    const lines = this.materializeExpenseLines(parsed.drafts, parsed.invoiceNos, []);
    const amount = parsed.itemized
      ? this.sumLineAmounts(lines)
      : this.positiveAmount(input.amount, "报销金额必须大于 0");
    const capex = this.resolveCapexForLines({
      actor,
      currency: pre.currency,
      amount,
      rawChoice: input.capexChoice,
      previous: pre.capexConflict,
      lines,
      categories: this.expenseCapexCategories(lines, [], pre),
    });
    const capexConflict = capex.conflict;
    const proofFiles = this.resolveDocFiles(input.proofFiles, new Map(), new Set(), "proof");
    const now = this.now();
    const id = this.store.nextId("EXP");
    const expense: ExpenseClaim = {
      id,
      docNo: id,
      companyCode: pre.companyCode,
      currency: pre.currency,
      amount,
      status: "draft",
      applicantId: actor.id,
      deptId: pre.deptId,
      purpose,
      preApprovalId: pre.id,
      invoiceNos: parsed.invoiceNos,
      lines,
      employeeAccount,
      deptApproverId: null,
      ticketCheckerId: null,
      ceoGate: "pending",
      ceoApproverId: null,
      payerId: null,
      paidAt: null,
      bankRef: null,
      rejectReason: null,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
      files: [],
      proofFiles,
      advanceAmount: pre.amount,
      advanceDiff: "",
      capexConflict,
      disposition: "unset",
      dispositionMode: null,
      dispositionDone: false,
      dispositionRecipientId: null,
      erpInboundRefs: [],
    };
    this.store.expenses.set(expense.id, expense);
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: null,
      toStatus: "draft",
      actorId: actor.id,
      comment: `创建报销草稿，关联 ${pre.docNo}`
        + (proofFiles.length ? `；附证明材料 ${proofFiles.length} 个` : "")
        + capex.note,
      skipped: false,
    });
    return clone(expense);
  }

  /**
   * 申请人修改草稿或已驳回报销。金额变更后财务关卡回到创建时的 pending。
   * 发票与证明材料随本方法上传，非申请人一律 403：财务只审票，不代传发票。
   */
  updateExpense(
    actorId: string,
    expenseId: string,
    input: {
      purpose: string;
      /** 栏里带品名、数量、单价时忽略，金额改为各栏合计。 */
      amount?: string;
      invoiceNos: unknown;
      lines?: unknown;
      employeeAccount: string;
      capexChoice?: unknown;
      proofFiles?: unknown;
    },
  ): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertDocOwner(actor, expense.applicantId, "报销");
    this.assertDraftOrRejected(expense.status, "报销");
    const purpose = this.requiredText(input.purpose, "事由");
    const parsed = this.parseExpenseDrafts(input.lines, input.invoiceNos);
    this.assertExpenseInvoicesFree(parsed.invoiceNos, expense.id);
    const employeeAccount = this.accountNo(input.employeeAccount);
    const previousIds = expense.lines.flatMap((line) => [
      ...line.images.map((image) => image.id),
      ...line.itemImages.map((image) => image.id),
    ]);
    const lines = this.materializeExpenseLines(parsed.drafts, parsed.invoiceNos, expense.lines);
    const amount = parsed.itemized
      ? this.sumLineAmounts(lines)
      : this.positiveAmount(input.amount, "报销金额必须大于 0");
    const preOfExpense = expense.preApprovalId ? this.store.pres.get(expense.preApprovalId) : undefined;
    const capex = this.resolveCapexForLines({
      actor,
      currency: expense.currency,
      amount,
      rawChoice: input.capexChoice,
      previous: expense.capexConflict ?? preOfExpense?.capexConflict ?? null,
      lines,
      categories: this.expenseCapexCategories(lines, expense.lines, preOfExpense),
    });
    const capexConflict = capex.conflict;
    const previousProof = expense.proofFiles || [];
    const retainProof = new Map(previousProof.map((file) => [file.id, file]));
    const proofFiles = this.resolveDocFiles(input.proofFiles, retainProof, new Set(), "proof");
    const removedProof = previousProof.filter((file) => !proofFiles.some((kept) => kept.id === file.id));
    expense.purpose = purpose;
    expense.amount = amount;
    expense.invoiceNos = parsed.invoiceNos;
    expense.lines = lines;
    expense.capexConflict = capexConflict;
    expense.employeeAccount = employeeAccount;
    expense.proofFiles = proofFiles;
    expense.deptApproverId = null;
    expense.ticketCheckerId = null;
    expense.ceoApproverId = null;
    expense.ceoGate = "pending";
    expense.updatedAt = this.now();
    this.forgetImages(previousIds);
    this.forgetDocFiles(removedProof.map((file) => file.id));
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: expense.status,
      toStatus: expense.status,
      actorId: actor.id,
      comment: (expense.status === "rejected" ? "按驳回意见修改报销，尚未重新提交" : "修改报销草稿")
        + (proofFiles.length ? `；附证明材料 ${proofFiles.length} 个` : "")
        + capex.note,
      skipped: false,
    });
    return clone(expense);
  }

  submitExpense(actorId: string, expenseId: string, input: { capexChoice?: unknown } = {}): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    if (actor.id !== expense.applicantId) this.fail("FORBIDDEN_ROLE", "只有报销申请人可以提交", 403);
    const from = expense.status;
    this.assertDraftOrRejected(from, "报销");
    if (!expense.preApprovalId) {
      this.fail("PRE_REQUIRED", "无事前申请不可提报销。require_pre_approval 固定为 true", 422);
    }
    const pre = this.store.pres.get(expense.preApprovalId);
    if (!pre) this.fail("PRE_REQUIRED", "事前申请不存在，不可提交报销", 422);
    if (pre.applicantId !== expense.applicantId) {
      this.fail("PRE_NOT_APPROVED", "事前申请与报销申请人不一致", 409);
    }
    this.assertExpenseInvoicesFree(expense.invoiceNos, expense.id);
    this.assertPreOpenForExpense(pre);
    const capex = this.resolveCapexForLines({
      actor,
      currency: expense.currency,
      amount: expense.amount,
      rawChoice: input.capexChoice,
      previous: expense.capexConflict ?? pre.capexConflict,
      lines: expense.lines,
      categories: this.expenseCapexCategories(expense.lines, expense.lines, pre),
    });
    const capexConflict = capex.conflict;
    this.consumePre(pre, expense.id, actor);
    if (from === "rejected") {
      expense.deptApproverId = null;
      expense.ceoApproverId = null;
      expense.ceoGate = "pending";
    }
    expense.capexConflict = capexConflict;
    expense.rejectReason = null;
    expense.status = "submitted";    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: from,
      toStatus: "submitted",
      actorId: actor.id,
      comment: (from === "rejected" ? "驳回后重新提交，已占用事前申请" : "提交报销，已占用事前申请") + capex.note,
      skipped: false,
    });
    return clone(expense);
  }

  approveExpenseDept(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "submitted", "报销");
    this.requireRole(actor, "dept");
    if (actor.id === expense.applicantId) {
      this.sod(actor, "EXP", expense.id, expense.status, "S3", "报销申请人不得担任部门审批人");
    }
    expense.deptApproverId = actor.id;
    expense.status = "dept_approved";
    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "submitted",
      toStatus: "dept_approved",
      actorId: actor.id,
      comment: this.note("部门审批通过", comment),
      skipped: false,
    });
    return clone(expense);
  }

  rejectExpenseDept(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "submitted", "报销");
    this.requireRole(actor, "dept");
    if (actor.id === expense.applicantId) {
      this.sod(actor, "EXP", expense.id, expense.status, "S3", "报销申请人不得担任部门审批人");
    }
    const reason = this.rejectReasonText(comment);
    expense.deptApproverId = actor.id;
    expense.rejectReason = reason;
    expense.status = "rejected";
    expense.updatedAt = this.now();
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre) this.releasePre(pre, actor, "报销被部门驳回，事前申请恢复为已批准");
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "submitted",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("部门驳回", reason),
      skipped: false,
    });
    return clone(expense);
  }

  cancelExpense(actorId: string, expenseId: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    if (actor.id !== expense.applicantId) this.fail("FORBIDDEN_ROLE", "只有报销申请人可以取消", 403);
    if (expense.status !== "draft" && expense.status !== "submitted" && expense.status !== "rejected") {
      this.fail("INVALID_STATE", "当前报销不能取消", 409);
    }
    const from = expense.status;
    expense.status = "cancelled";
    expense.rejectReason = null;
    expense.updatedAt = this.now();
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre && pre.consumedByExpenseId === expense.id) {
      this.releasePre(pre, actor, "报销取消，事前申请恢复为已批准");
    }
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: from,
      toStatus: "cancelled",
      actorId: actor.id,
      comment: "申请人取消报销",
      skipped: false,
    });
    return clone(expense);
  }

  checkExpenseTicket(actorId: string, expenseId: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "dept_approved", "报销");
    this.requireRole(actor, "finance");
    const ceoRequired = this.reimburseCeoRequired(expense.amount, expense.currency);
    expense.ticketCheckerId = actor.id;
    expense.status = "ticket_checked";
    expense.ceoGate = ceoRequired ? "required" : "skipped";
    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "dept_approved",
      toStatus: "ticket_checked",
      actorId: actor.id,
      comment: "财务审票通过。审票人记为记账人",
      skipped: false,
    });
    if (!ceoRequired) {
      expense.status = "payment_approved";
      this.audit({
        entity: "EXP",
        entityId: expense.id,
        fromStatus: "ticket_checked",
        toStatus: "payment_approved",
        actorId: actor.id,
        comment: "未达报销总经理档，跳过总经理，待出纳付款",
        skipped: true,
        skippedReason: "below_threshold",
      });
    }
    return clone(expense);
  }

  /** 财务在审票时退回给申请人。事前占用释放，申请人可改完再提交。 */
  rejectExpenseTicket(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "dept_approved", "报销");
    this.requireRole(actor, "finance");
    const reason = this.rejectReasonText(comment);
    expense.rejectReason = reason;
    expense.ticketCheckerId = null;
    expense.ceoApproverId = null;
    expense.ceoGate = "pending";
    expense.status = "rejected";
    expense.updatedAt = this.now();
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre && pre.consumedByExpenseId === expense.id) {
      this.releasePre(pre, actor, "报销被审票退回，事前申请恢复为已批准");
    }
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "dept_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("财务审票退回", reason),
      skipped: false,
    });
    return clone(expense);
  }

  /** 审票后达总经理档，由总经理批准。 */
  approveExpenseCeo(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "ticket_checked", "报销");
    if (expense.ceoGate !== "required") this.fail("INVALID_STATE", "当前报销不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    expense.ceoApproverId = actor.id;
    expense.ceoGate = "approved";
    expense.status = "payment_approved";
    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "ticket_checked",
      toStatus: "payment_approved",
      actorId: actor.id,
      comment: this.note("总经理批准报销", comment),
      skipped: false,
    });
    return clone(expense);
  }

  /** 总经理驳回报销，退回申请人，事前申请恢复可再用。 */
  rejectExpenseCeo(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.assertStatus(expense.status, "ticket_checked", "报销");
    if (expense.ceoGate !== "required") this.fail("INVALID_STATE", "当前报销不需要总经理审批", 409);
    this.requireRole(actor, "ceo");
    const reason = this.rejectReasonText(comment);
    expense.ceoApproverId = actor.id;
    expense.rejectReason = reason;
    expense.status = "rejected";
    expense.updatedAt = this.now();
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre && pre.consumedByExpenseId === expense.id) {
      this.releasePre(pre, actor, "报销被总经理驳回，事前申请恢复为已批准");
    }
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "ticket_checked",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("总经理驳回", reason),
      skipped: false,
    });
    return clone(expense);
  }

  /** ②-8 出纳退回：收款账户或票据有问题，退回申请人，事前申请恢复可用。 */
  rejectExpensePay(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireRole(actor, "cashier");
    this.assertStatus(expense.status, "payment_approved", "报销");
    const reason = this.rejectReasonText(comment);
    expense.rejectReason = reason;
    expense.payerId = null;
    expense.status = "rejected";
    expense.updatedAt = this.now();
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre && pre.consumedByExpenseId === expense.id) {
      this.releasePre(pre, actor, "报销被出纳退回，事前申请恢复为已批准");
    }
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "payment_approved",
      toStatus: "rejected",
      actorId: actor.id,
      comment: this.note("出纳退回报销", reason),
      skipped: false,
    });
    return clone(expense);
  }

  payExpense(actorId: string, expenseId: string, bankRef: string, files?: unknown): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireRole(actor, "cashier");
    this.assertStatus(expense.status, "payment_approved", "报销");
    if (!expense.ticketCheckerId) this.fail("INVALID_STATE", "缺少审票人", 409);
    if (actor.id === expense.ticketCheckerId) {
      this.sod(actor, "EXP", expense.id, expense.status, "S2", "报销审票人不得担任付款人（记账人 ≠ 付款人）");
    }
    const ref = this.requiredText(bankRef, "银行回单号");
    if (ref.length > 64) this.fail("INVALID_BANK_REF", "银行回单号过长");
    const receipts = this.resolveDocFiles(files, new Map(), new Set(), "receipt");
    expense.payerId = actor.id;
    expense.bankRef = ref;
    expense.files = [...expense.files, ...receipts];
    expense.paidAt = this.now();
    expense.status = "paid";
    expense.updatedAt = expense.paidAt;
    // 付款口径与公司采购不同：公司不付供应商，只按「员工预付 − 报销」和员工结清。
    const advance = this.expenseAdvanceAmount(expense);
    expense.advanceAmount = advance;
    expense.advanceDiff = this.signedDelta(advance, expense.amount);
    expense.disposition = this.decideExpenseDisposition(expense);
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: "payment_approved",
      toStatus: "paid",
      actorId: actor.id,
      comment: `出纳付款至员工账户 ${expense.employeeAccount}；付款口径 员工预付 ${advance} − 报销 ${expense.amount} = 差额 ${expense.advanceDiff}`
        + (compareAmount(advance, expense.amount) > 0
          ? "（员工退回差额）"
          : compareAmount(advance, expense.amount) < 0 ? "（公司补付差额）" : "（无差额）"),
      skipped: false,
    });
    return clone(expense);
  }

  /** 员工预付口径：优先用报销单记录的垫付金额，旧单回退到事前批准金额。 */
  private expenseAdvanceAmount(expense: ExpenseClaim): string {
    if (expense.advanceAmount) return expense.advanceAmount;
    const pre = this.store.pres.get(expense.preApprovalId);
    return pre?.amount ?? expense.amount;
  }

  /** 带符号的金额差（左 − 右），负数为公司补付。 */
  private signedDelta(left: string, right: string): string {
    const delta = parseAmount(left) - parseAmount(right);
    const abs = delta < 0n ? -delta : delta;
    return (delta < 0n ? "-" : "") + formatAmount(abs);
  }

  /** 报销收货后处理与采购单同一套判定：有申请人确认按确认，否则固资品类或达资本化档建卡。 */
  private decideExpenseDisposition(expense: ExpenseClaim): "asset" | "expense" {
    const pre = this.store.pres.get(expense.preApprovalId);
    // 报销自己的确认优先；报销没冲突的继承事前申请已经确认过的意见。
    if (expense.capexConflict) return expense.capexConflict.choice;
    if (pre?.capexConflict) return pre.capexConflict.choice;
    const lines = expense.lines.length ? expense.lines : pre?.lines ?? [];
    if (lines.some((line) => line.category === "fixed_asset")) return "asset";
    const capex = this.readThreshold(expense.currency, "capex");
    if (compareAmount(expense.amount, capex) >= 0) return "asset";
    return "expense";
  }

  /** 员工垫付的费用化：进当期费用，不入库存。与公司采购费用化同一口径。 */
  postReimbursementExpense(actorId: string, expenseId: string, input: { recipientId?: string } = {}): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireWarehouseManager(actor);
    if (expense.status !== "paid") this.fail("INVALID_STATE", "须出纳付款后才能费用化", 409);
    if (expense.disposition !== "expense") this.fail("NEED_ASSET_CARD", "去向为固定资产，请建卡", 409);
    if (expense.dispositionDone) this.fail("INVALID_STATE", "去向已办理", 409);
    const recipient = this.dispositionRecipient(input.recipientId);
    expense.dispositionMode = "expense";
    expense.dispositionDone = true;
    expense.dispositionRecipientId = recipient.id;
    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: expense.status,
      toStatus: expense.status,
      actorId: actor.id,
      comment: `费用化：按报销金额 ${expense.amount} 直接进当期费用，不入库存、不做实物台账；领用人 ${recipient.displayName}；付款口径 员工预付 ${this.expenseAdvanceAmount(expense)} − 报销 ${expense.amount}`,
      skipped: false,
    });
    return clone(expense);
  }

  /** 报销行项：费用化分录用报销自己的行；旧单没有行时回退事前项次，再没有就按事由建一行。 */
  private expenseInboundLines(expense: ExpenseClaim): PrLine[] {
    if (expense.lines.length) {
      return expense.lines.map((line) => ({
        itemName: line.itemName || expense.purpose,
        spec: line.spec,
        purchaseUrl: line.purchaseUrl,
        qty: line.qty > 0 ? line.qty : 1,
        estUnitPrice: line.estUnitPrice,
        estAmount: line.estAmount || expense.amount,
        category: line.category,
        images: line.itemImages ?? [],
      }));
    }
    const pre = this.store.pres.get(expense.preApprovalId);
    if (pre && pre.lines.length) return pre.lines;
    return [{
      itemName: expense.purpose,
      spec: "",
      purchaseUrl: "",
      qty: 1,
      estUnitPrice: expense.amount,
      estAmount: expense.amount,
      category: "consumable",
      images: [],
    }];
  }

  /** 员工垫付的低值入库：与公司采购低值入库同一套台账，领用/归还共用。 */
  async postReimbursementInventory(
    actorId: string,
    expenseId: string,
    input: { warehouseId?: string; location?: string; recipientId?: string } = {},
  ): Promise<{ expense: ExpenseClaim; items: InventoryItem[] }> {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireWarehouseManager(actor);
    if (expense.status !== "paid") this.fail("INVALID_STATE", "须出纳付款后才能入库", 409);
    if (expense.disposition !== "expense") this.fail("NEED_ASSET_CARD", "去向为固定资产，请建卡", 409);
    if (expense.dispositionDone) this.fail("INVALID_STATE", "去向已办理", 409);
    const lines = this.expenseInboundLines(expense);
    if (!lines.length) this.fail("INVALID_STATE", "报销单没有可入库的行项", 409);
    const warehouse = this.pickWarehouse(input.warehouseId);
    const recipient = this.dispositionRecipient(input.recipientId);
    const location = (input.location ?? "").trim();
    const ack = await this.erp.pushAdminInbound({
      sourceDocNo: expense.docNo,
      companyCode: expense.companyCode,
      lines: lines.map((line) => ({
        itemName: line.itemName,
        qty: line.qty,
        category: line.category,
      })),
      sessionKind: "admin_inbound",
    });
    expense.erpInboundRefs.push(ack.ref);
    const now = this.now();
    const items: InventoryItem[] = lines.map((line) => {
      const id = this.store.nextId("INVT");
      const item: InventoryItem = {
        id,
        docNo: id,
        poId: null,
        expenseId: expense.id,
        grnId: null,
        companyCode: expense.companyCode,
        currency: expense.currency,
        warehouseId: warehouse.id,
        itemName: line.itemName,
        spec: line.spec,
        category: line.category,
        qty: line.qty,
        issuedQty: 0,
        unitPrice: line.estUnitPrice,
        amount: line.estAmount,
        location,
        keeperId: actor.id,
        status: "in_stock",
        issues: [],
        note: null,
        createdAt: now,
        updatedAt: now,
      };
      this.issueOnInbound(item, recipient, actor, now);
      this.store.inventory.set(item.id, item);
      this.audit({
        entity: "INVT",
        entityId: item.id,
        fromStatus: null,
        toStatus: item.status,
        actorId: actor.id,
        comment: `低值入库并领用（员工垫付 报销 ${expense.docNo}）：${line.itemName} × ${line.qty} → ${warehouse.name}${location ? " " + location : ""}，领用人 ${recipient.displayName}`,
        skipped: false,
      });
      return item;
    });
    expense.dispositionMode = "inventory";
    expense.dispositionDone = true;
    expense.dispositionRecipientId = recipient.id;
    expense.updatedAt = now;
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: expense.status,
      toStatus: expense.status,
      actorId: actor.id,
      comment: `低值入库：按报销 ${expense.docNo} 生成 ${items.length} 条台账，领用人 ${recipient.displayName}，付款口径 员工预付 ${this.expenseAdvanceAmount(expense)} − 报销 ${expense.amount}`,
      skipped: false,
    });
    return { expense: clone(expense), items: items.map((item) => clone(item)) };
  }

  /** 员工垫付的固资建卡：与公司采购建卡字段一致，建卡金额取报销金额。 */
  createReimbursementAssetCard(
    actorId: string,
    expenseId: string,
    input: {
      custodianId: string;
      location: string;
      name?: string;
      spec?: string;
      deptId?: string;
      purchaseDate?: string;
      assetNo?: string;
    },
  ): AssetCard {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireRole(actor, "admin");
    if (expense.status !== "paid") this.fail("INVALID_STATE", "须出纳付款后才能建卡", 409);
    if (expense.disposition !== "asset") this.fail("NOT_CAPEX", "去向为费用化，不建资产卡", 409);
    if (expense.dispositionDone) this.fail("INVALID_STATE", "资产卡已建立", 409);
    const custodian = this.requireCustodian(input.custodianId);
    const location = this.requiredText(input.location, "存放位置");
    if (custodian.id === actor.id) {
      this.sod(actor, "EXP", expense.id, expense.status, "S4", "固资建卡人不得担任保管人（creator ≠ custodian）");
    }
    const pre = this.store.pres.get(expense.preApprovalId);
    const line = expense.lines[0];
    const preLine = pre?.lines[0];
    const now = this.now();
    const id = this.store.nextId("AST");
    const name = this.requiredText((input.name ?? "").trim() || line?.itemName || preLine?.itemName || expense.purpose || "资产", "资产名称");
    const spec = (input.spec ?? "").trim() || line?.spec || preLine?.spec || "";
    const deptId = this.requiredText((input.deptId ?? "").trim() || expense.deptId || pre?.deptId || "", "保管部门");
    const typedDate = (input.purchaseDate ?? "").trim();
    const purchaseDate = typedDate
      ? this.isoDate(typedDate, "购入日期")
      : String(expense.paidAt ?? now).slice(0, 10);
    const typedNo = (input.assetNo ?? "").trim();
    const assetNo = typedNo || id;
    const duplicated = [...this.store.assets.values()].some(
      (row) => row.assetNo.toLowerCase() === assetNo.toLowerCase(),
    );
    if (duplicated) this.fail("ASSET_NO_DUPLICATE", `资产编号 ${assetNo} 已被占用`, 422);
    const card: AssetCard = {
      id,
      docNo: id,
      companyCode: expense.companyCode,
      currency: expense.currency,
      amount: expense.amount,
      status: "active",
      applicantId: expense.applicantId,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
      assetNo,
      name,
      spec,
      deptId,
      purchaseDate,
      poId: null,
      expenseId: expense.id,
      grnId: null,
      custodianId: custodian.id,
      location,
      creatorId: actor.id,
      capitalizedAmount: expense.amount,
    };
    this.store.assets.set(card.id, card);
    expense.dispositionMode = "asset";
    expense.dispositionDone = true;
    expense.updatedAt = now;
    this.audit({
      entity: "ASSET",
      entityId: card.id,
      fromStatus: null,
      toStatus: "active",
      actorId: actor.id,
      comment: `固定资产建卡（员工垫付 报销 ${expense.docNo}）：${assetNo} ${name}（规格 ${spec || "未填"}，保管部门 ${deptId}，购入 ${purchaseDate}）。建卡人与保管人分离`,
      skipped: false,
    });
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: expense.status,
      toStatus: expense.status,
      actorId: actor.id,
      comment: `建固资卡 ${assetNo}：按报销金额 ${expense.amount} 入账，付款口径 员工预付 ${this.expenseAdvanceAmount(expense)} − 报销 ${expense.amount}`,
      skipped: false,
    });
    return clone(card);
  }

  /** 撤销员工垫付的收货后处理：还没领用时退回未办理，已建资产卡停用留档。 */
  undoReimbursementDisposition(actorId: string, expenseId: string, comment?: string): ExpenseClaim {
    const actor = this.requireUser(actorId);
    const expense = this.expense(expenseId);
    this.requireWarehouseManager(actor);
    if (expense.status !== "paid") this.fail("INVALID_STATE", "只有已出纳付款的报销才能撤销去向", 409);
    if (!expense.dispositionDone) this.fail("INVALID_STATE", "还没有做去向，无需撤销", 409);
    const reason = this.rejectReasonText(comment);
    const inventory = [...this.store.inventory.values()].filter(
      (row) => row.expenseId === expense.id && row.status !== "cancelled",
    );
    if (inventory.some((row) => row.issuedQty > 0)) {
      this.fail("INVENTORY_ISSUED", "台账还有已领用未归还的物品，先全部归还再撤销", 409);
    }
    for (const row of inventory) {
      const from = row.status;
      row.status = "cancelled";
      row.updatedAt = this.now();
      this.audit({
        entity: "INVT",
        entityId: row.id,
        fromStatus: from,
        toStatus: "cancelled",
        actorId: actor.id,
        comment: this.note("撤销低值入库，台账作废", reason),
        skipped: false,
      });
    }
    const card = [...this.store.assets.values()].find(
      (row) => row.expenseId === expense.id && row.status !== "retired",
    );
    if (card) {
      const from = card.status;
      card.status = "retired";
      card.updatedAt = this.now();
      this.audit({
        entity: "ASSET",
        entityId: card.id,
        fromStatus: from,
        toStatus: "retired",
        actorId: actor.id,
        comment: this.note("撤销建卡，资产卡停用留档", reason),
        skipped: false,
      });
    }
    expense.dispositionMode = null;
    expense.dispositionDone = false;
    expense.updatedAt = this.now();
    this.audit({
      entity: "EXP",
      entityId: expense.id,
      fromStatus: expense.status,
      toStatus: expense.status,
      actorId: actor.id,
      comment: this.note("撤销去向，退回未办理", reason),
      skipped: false,
    });
    return clone(expense);
  }

  getPrepay(id: string): {
    prepay: PrepayRequest;
    settle: PrepaySettle | null;
    refund: PrepayRefund | null;
    chases: OverdueChase[];
    reclaim: PrepayReclaim | null;
  } {
    const prepay = this.prepay(id);
    return {
      prepay: clone(prepay),
      settle: clone(this.store.settleByPrepay(prepay.id) ?? null),
      refund: clone(this.store.refundByPrepay(prepay.id) ?? null),
      chases: this.store.chasesByPrepay(prepay.id).map((row) => clone(row)),
      reclaim: clone(this.store.reclaimByPrepay(prepay.id) ?? null),
    };
  }

  getPreApproval(id: string): PreApproval {
    return clone(this.preApproval(id));
  }

  getExpense(id: string): ExpenseClaim {
    return clone(this.expense(id));
  }

  getPr(id: string): PurchaseRequisition {
    return clone(this.pr(id));
  }

  /** 已登录用户读取请购贴图或报销发票附件。响应是图片字节，不是 HTML。 */
  readLineImage(id: string): { mime: string; bytes: Buffer; filename: string } {
    const isAttach = /^ATT-\d{4,}$/.test(id);
    if (!isAttach && !/^IMG-\d{4,}$/.test(id)) this.fail("NOT_FOUND", "附件不存在", 404);
    const row = this.store.images.get(id);
    if (!row) this.fail("NOT_FOUND", "附件不存在", 404);
    const ext = isAttach || row.mime === "application/pdf"
      ? docFileExtension(row.mime)
      : imageExtension(row.mime as ImageMime);
    return { mime: row.mime, bytes: row.bytes, filename: `${id}.${ext}` };
  }

  getPo(id: string): PurchaseOrder {
    return clone(this.po(id));
  }

  getPayment(id: string): Payment {
    return clone(this.payment(id));
  }

  /** 当前用户待办。驳回单只出现在申请人队列。 */
  /** 单号或 id。走查按单号查询只命中这一张，不返回别的单据的关卡。 */
  private locateDoc(docNo: string): {
    entity: AuditLog["entity"];
    entityId: string;
    docNo: string;
    status: string;
  } | null {
    const needle = docNo.trim();
    if (!needle) return null;
    const hits: Array<{ entity: AuditLog["entity"]; entityId: string; docNo: string; status: string }> = [];
    const take = (
      entity: AuditLog["entity"],
      row: { id: string; docNo?: string; status: string } | undefined,
    ) => {
      if (!row) return;
      if (row.id === needle || row.docNo === needle) {
        hits.push({ entity, entityId: row.id, docNo: row.docNo || row.id, status: row.status });
      }
    };
    for (const row of this.store.prs.values()) take("PR", row);
    for (const row of this.store.pos.values()) take("PO", row);
    for (const row of this.store.prepays.values()) take("PREPAY", row);
    for (const row of this.store.pres.values()) take("PRE", row);
    for (const row of this.store.expenses.values()) take("EXP", row);
    for (const row of this.store.payments.values()) take("PAY", row);
    for (const row of this.store.assets.values()) {
      if (row.id === needle || row.docNo === needle || row.assetNo === needle) {
        hits.push({ entity: "ASSET", entityId: row.id, docNo: row.docNo || row.assetNo, status: row.status });
      }
    }
    for (const row of this.store.grns.values()) take("GRN", row);
    return hits[0] ?? null;
  }

  /**
   * 待办覆盖每一步：审批（dept/finance/ceo）和办理（admin/cashier/申请人下一步）。
   * 缺一步就意味着单据卡在没人看得见的状态，所以这里按状态机逐条列，不按路径过滤。
   */
  listTodos(userId: string): TodoItem[] {
    const actor = this.requireUser(userId);
    const roles = new Set(this.store.rolesOf(actor.id));
    const items: TodoItem[] = [];
    const isApplicant = (row: { applicantId: string }) => row.applicantId === actor.id;
    const gatesDone = (gates: string[]) => gates.every((gate) => gate === "skipped" || gate === "approved");

    for (const pr of this.store.prs.values()) {
      if (isApplicant(pr) && (pr.status === "draft" || pr.status === "rejected")) {
        items.push(this.todoItem("PR", pr, pr.purpose, "applicant", pr.status === "rejected" ? "被驳回，改完重新提交" : "请购草稿待提交"));
      } else if (roles.has("dept") && pr.status === "submitted" && !isApplicant(pr)) {
        items.push(this.todoItem("PR", pr, pr.purpose, "dept", "部门审批", { action: "dept-approve", actionLabel: "部门通过", rejectAction: "dept-reject" }));
      } else if (roles.has("finance") && pr.status === "dept_approved" && pr.financeGate === "required") {
        items.push(this.todoItem("PR", pr, pr.purpose, "finance", "财务加签", { action: "finance-approve", actionLabel: "财务加签", rejectAction: "finance-reject" }));
      } else if (roles.has("ceo") && pr.status === "finance_approved" && pr.ceoGate === "required") {
        items.push(this.todoItem("PR", pr, pr.purpose, "ceo", "总经理批准", { action: "ceo-approve", actionLabel: "总经理批准", rejectAction: "ceo-reject" }));
      } else if (roles.has("admin") && pr.status === "sourcing") {
        items.push(this.todoItem("PR", pr, pr.purpose, "admin", "询价比价 / 免比价"));
      } else if (roles.has("admin") && pr.status === "ready_for_po") {
        items.push(this.todoItem("PR", pr, pr.purpose, "admin", "下采购单 PO"));
      }
    }

    for (const prepay of this.store.prepays.values()) {
      const readyToPay = gatesDone([prepay.financeGate, prepay.ceoGate])
        && ["dept_approved", "finance_cosigned", "ceo_approved"].indexOf(prepay.status) >= 0;
      if (isApplicant(prepay) && (prepay.status === "draft" || prepay.status === "rejected")) {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "applicant", prepay.status === "rejected" ? "被驳回，改完重新提交" : "预付草稿待提交"));
      } else if (roles.has("dept") && prepay.status === "submitted" && !isApplicant(prepay)) {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "dept", "部门审批", { action: "prepay-dept", actionLabel: "部门通过", rejectAction: "prepay-dept-reject" }));
      } else if (roles.has("finance") && prepay.status === "dept_approved" && prepay.financeGate === "required") {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "财务加签", { action: "prepay-fin", actionLabel: "财务加签", rejectAction: "prepay-finance-reject" }));
      } else if (roles.has("ceo") && prepay.status === "finance_cosigned" && prepay.ceoGate === "required") {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "ceo", "总经理批准", { action: "prepay-ceo", actionLabel: "总经理批准", rejectAction: "prepay-ceo-reject" }));
      } else if (roles.has("finance") && readyToPay) {
        // ①-P5：财务加签/总经理档都过了（或按矩阵跳过），等财务批准付款
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "批准预付待付", { action: "prepay-pay-approve", actionLabel: "批准预付", rejectAction: "prepay-payment-reject" }));
      } else if (roles.has("cashier") && prepay.status === "finance_payment_approved") {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "cashier", "出纳付预付款"));
      } else if (roles.has("finance") && prepay.status === "paid") {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "记预付账款"));
      } else if (roles.has("finance") && prepay.status === "awaiting_delivery") {
        // 核销：三单匹配之后才算得清；还没匹配时这一单的活在三单匹配待办那里，不重复占位
        const linked = this.store.pos.get(prepay.poId);
        if (linked && linked.status === "matched") {
          items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "核销预付"));
        }
      } else if ((roles.has("admin") || roles.has("finance")) && this.overUnhandled(prepay)) {
        // 核销出溢付：行政申请退款、财务负责人挂账，二选一，都没选就卡在这里
        items.push(this.todoItem(
          "PREPAY",
          prepay,
          "预付申请",
          roles.has("admin") ? "admin" : "finance",
          roles.has("admin") ? "溢付处理：申请退款" : "溢付处理：挂账",
        ));
      } else if (roles.has("finance") && prepay.status === "settling") {
        const refund = this.store.refundByPrepay(prepay.id);
        if (refund && refund.status === "requested") {
          items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "批准退款"));
        } else if (refund && refund.status === "finance_approved" && refund.mode === "suspense") {
          items.push(this.todoItem("PREPAY", prepay, "预付申请", "finance", "确认挂账"));
        }
      } else if (roles.has("cashier") && prepay.status === "settling") {
        const refund = this.store.refundByPrepay(prepay.id);
        if (refund && refund.status === "finance_approved" && refund.mode === "refund") {
          items.push(this.todoItem("PREPAY", prepay, "预付申请", "cashier", "执行退款"));
        }
      } else if (roles.has("admin") && (prepay.status === "overdue_flagged" || prepay.status === "chasing")) {
        // 超期未到货：先跟催，跟过且承诺交期已过才能申请追索
        items.push(this.todoItem(
          "PREPAY",
          prepay,
          "预付申请",
          "admin",
          this.canReclaim(prepay) ? "超期未到货：申请追索" : "超期未到货：跟催供应商",
        ));
      } else if (roles.has("cashier") && prepay.status === "reclaim_requested") {
        items.push(this.todoItem("PREPAY", prepay, "预付申请", "cashier", "追索入账"));
      }
    }

    for (const po of this.store.pos.values()) {
      const poTitle = this.store.prs.get(po.prId)?.purpose || "采购单";
      const livePrepay = this.livePrepay(po.id);
      if (po.status === "awaiting_prepay" && roles.has("admin") && !livePrepay) {
        items.push(this.todoItem("PO", po, poTitle, "admin", "提预付（采购单待预付）"));
      } else if (po.status === "awaiting_receipt" && isApplicant(po)) {
        items.push(this.todoItem("PO", po, poTitle, "applicant", "收货验收"));
      } else if (po.status === "partially_received" && isApplicant(po)) {
        items.push(this.todoItem("PO", po, poTitle, "applicant", "继续收货验收"));
      } else if (po.status === "receipt_rejected" && roles.has("admin")) {
        items.push(this.todoItem("PO", po, poTitle, "admin", "验收不合格：退回供应商或转售后"));
      } else if (po.status === "after_sales" && roles.has("admin")) {
        items.push(this.todoItem("PO", po, poTitle, "admin", "售后跟进：维修或换货；修不好或换不了货可取消申购、退回供应商"));
      } else if (po.status === "fully_received" && !po.dispositionDone && roles.has("admin")) {
        items.push(this.todoItem("PO", po, poTitle, "admin", "建卡 / 费用化 / 低值入库"));
      } else if (po.status === "fully_received" && po.dispositionDone && roles.has("finance") && !this.hasFormalInvoice(po.id)) {
        items.push(this.todoItem("PO", po, poTitle, "finance", "登记进项发票"));
      } else if (po.status === "fully_received" && roles.has("finance") && this.hasFormalInvoice(po.id) && !this.hasMatch(po.id)) {
        items.push(this.todoItem("PO", po, poTitle, "finance", "三单匹配"));
      } else if (po.status === "matched" && roles.has("admin")) {
        if (livePrepay && livePrepay.status === "settled_with_balance") {
          items.push(this.todoItem("PO", po, poTitle, "admin", "发起尾款（预付核销后余额）"));
        } else if (!livePrepay) {
          items.push(this.todoItem("PO", po, poTitle, "admin", "发起付款"));
        }
      } else if (po.status === "paid" && roles.has("admin")) {
        // 钱已经付完，最后一步是行政把采购单关掉并释放预算占用
        items.push(this.todoItem("PO", po, poTitle, "admin", "关闭采购单并释放预算"));
      }
    }

    for (const payment of this.store.payments.values()) {
      const tail = payment.sourceType === "prepay_tail";
      const label = tail ? "尾款" : "付款";
      // 付款单没有 applicantId：发起人就是 requestedBy。
      const payRow = { ...payment, applicantId: payment.requestedBy };
      if (roles.has("finance") && payment.status === "submitted") {
        items.push(this.todoItem("PAY", payRow, label, "finance", (tail ? "财务批准尾款" : "财务批准付款"), { action: "pay-approve", actionLabel: tail ? "批准尾款" : "批准付款", rejectAction: "pay-finance-reject" }));
      } else if (roles.has("ceo") && payment.status === "finance_approved" && payment.ceoGate === "required") {
        items.push(this.todoItem("PAY", payRow, label, "ceo", tail ? "总经理批准尾款" : "总经理批准付款", { action: "pay-ceo", actionLabel: "总经理批准", rejectAction: "pay-ceo-reject" }));
      } else if (roles.has("cashier") && (payment.status === "ceo_approved" || (payment.status === "finance_approved" && payment.ceoGate !== "required"))) {
        items.push(this.todoItem("PAY", payRow, label, "cashier", tail ? "出纳付尾款" : "出纳付款"));
      }
    }

    for (const pre of this.store.pres.values()) {
      if (isApplicant(pre) && (pre.status === "draft" || pre.status === "rejected")) {
        items.push(this.todoItem("PRE", pre, pre.purpose, "applicant", pre.status === "rejected" ? "被驳回，改完重新提交" : "事前申请草稿待提交"));
      } else if (roles.has("dept") && pre.status === "submitted" && !isApplicant(pre)) {
        items.push(this.todoItem("PRE", pre, pre.purpose, "dept", "部门审批", { action: "pre-dept", actionLabel: "部门通过", rejectAction: "pre-dept-reject" }));
      } else if (roles.has("admin") && pre.status === "rfq_pending") {
        // 比价要填表，不给一键动作：待办卡片直接换成事前申请卡片，报价表就在待办里。
        items.push(this.todoItem("PRE", pre, pre.purpose, "admin", "行政专员比价"));
      } else if (isApplicant(pre) && pre.status === "rfq_done") {
        // 报价回给申请人选定：同样不给一键动作，选单就在待办卡片里。
        items.push(this.todoItem("PRE", pre, pre.purpose, "applicant", "看报价，选定按哪家买"));
      } else if (roles.has("finance") && pre.status === "dept_approved" && pre.financeGate === "required") {
        items.push(this.todoItem("PRE", pre, pre.purpose, "finance", "财务加签", { action: "pre-cosign", actionLabel: "财务加签", rejectAction: "pre-cosign-reject" }));
      } else if (isApplicant(pre) && pre.status === "approved" && !pre.purchaseArrangedAt && !pre.consumedByExpenseId && !this.liveExpenseOfPre(pre.id)) {
        items.push(this.todoItem("PRE", pre, pre.purpose, "applicant", "审批通过，可以安排采购"));
      } else if (isApplicant(pre) && pre.status === "approved" && pre.purchaseArrangedAt && !pre.consumedByExpenseId && !this.liveExpenseOfPre(pre.id)) {
        items.push(this.todoItem("PRE", pre, pre.purpose, "applicant", "提报销（事前已批准）"));
      }
    }

    for (const expense of this.store.expenses.values()) {
      if (isApplicant(expense) && (expense.status === "draft" || expense.status === "rejected")) {
        items.push(this.todoItem("EXP", expense, expense.purpose, "applicant", expense.status === "rejected" ? "被驳回，改完重新提交" : "报销草稿待提交"));
      } else if (roles.has("dept") && expense.status === "submitted" && !isApplicant(expense)) {
        items.push(this.todoItem("EXP", expense, expense.purpose, "dept", "部门审批", { action: "exp-dept", actionLabel: "部门通过", rejectAction: "exp-dept-reject" }));
      } else if (roles.has("finance") && expense.status === "dept_approved") {
        items.push(this.todoItem("EXP", expense, expense.purpose, "finance", "财务审票", { action: "exp-ticket", actionLabel: "财务审票", rejectAction: "exp-ticket-reject" }));
      } else if (roles.has("ceo") && expense.status === "ticket_checked" && expense.ceoGate === "required") {
        items.push(this.todoItem("EXP", expense, expense.purpose, "ceo", "总经理批准", { action: "exp-ceo", actionLabel: "总经理批准", rejectAction: "exp-ceo-reject" }));
      } else if (roles.has("cashier") && expense.status === "payment_approved") {
        items.push(this.todoItem("EXP", expense, expense.purpose, "cashier", "出纳付款"));
      } else if (roles.has("admin") && expense.status === "paid" && !expense.dispositionDone) {
        items.push(this.todoItem("EXP", expense, expense.purpose, "admin", "建卡 / 费用化 / 低值入库"));
      }
    }

    items.sort((left, right) => left.docNo.localeCompare(right.docNo) || left.entity.localeCompare(right.entity));
    return items;
  }

  /** 核销出溢付、还没决定退款还是挂账。 */
  private overUnhandled(prepay: PrepayRequest): boolean {
    if (prepay.status !== "settling") return false;
    const settle = this.store.settleByPrepay(prepay.id);
    if (!settle || settle.dp2Result !== "over") return false;
    return !this.store.refundByPrepay(prepay.id);
  }

  /** 跟催过、且没有未到期的承诺交期，才可以申请追索。 */
  private canReclaim(prepay: PrepayRequest): boolean {
    if (this.store.chasesByPrepay(prepay.id).length < 1) return false;
    const promise = prepay.promisedDeliveryDate;
    if (!promise) return true;
    return promise < utcDay(this.clock());
  }

  private hasFormalInvoice(poId: string): boolean {
    for (const invoice of this.store.invoices.values()) {
      if (invoice.poId === poId && invoice.kind === "formal" && invoice.status === "registered") return true;
    }
    return false;
  }

  private hasMatch(poId: string): boolean {
    for (const match of this.store.matches.values()) {
      if (match.poId === poId && match.status === "matched") return true;
    }
    return false;
  }

  listAudit(filter: { entity?: string; entityId?: string }): AuditLog[] {
    return this.store.audits
      .filter((row) => (filter.entity ? row.entity === filter.entity : true))
      .filter((row) => (filter.entityId ? row.entityId === filter.entityId : true))
      .map((row) => clone(row));
  }

  /**
   * 按单号取这一张单据的流转。关卡和预算明细留在单据本身，走查页不整表倒出来。
   */
  auditByDocNo(docNo: string): {
    entity: AuditLog["entity"];
    entityId: string;
    docNo: string;
    status: string;
    audits: AuditLog[];
  } {
    const found = this.locateDoc(docNo);
    if (!found) this.fail("NOT_FOUND", "没有这个单号", 404);
    return {
      ...found,
      audits: this.listAudit({ entity: found.entity, entityId: found.entityId }),
    };
  }

  workspace(): {
    users: PublicUser[];
    prs: PurchaseRequisition[];
    pos: PurchaseOrder[];
    grns: Grn[];
    invoices: InvoiceRegister[];
    matches: MatchSheet[];
    payments: Payment[];
    prepays: PrepayRequest[];
    settles: PrepaySettle[];
    refunds: PrepayRefund[];
    chases: OverdueChase[];
    reclaims: PrepayReclaim[];
    pres: PreApproval[];
    expenses: ExpenseClaim[];
    assets: AssetCard[];
    inventory: InventoryItem[];
    budgetHolds: BudgetHold[];
    audits: AuditLog[];
    quotes: QuoteCompare[];
    vendors: Vendor[];
    warehouses: Warehouse[];
  } {
    return {
      users: this.listUsers(),
      prs: [...this.store.prs.values()].map((row) => clone(row)),
      pos: [...this.store.pos.values()].map((row) => clone(row)),
      grns: [...this.store.grns.values()].map((row) => clone(row)),
      invoices: [...this.store.invoices.values()].map((row) => clone(row)),
      matches: [...this.store.matches.values()].map((row) => clone(row)),
      payments: [...this.store.payments.values()].map((row) => clone(row)),
      prepays: [...this.store.prepays.values()].map((row) => clone(row)),
      settles: [...this.store.settles.values()].map((row) => clone(row)),
      refunds: [...this.store.refunds.values()].map((row) => clone(row)),
      chases: [...this.store.chases.values()].map((row) => clone(row)),
      reclaims: [...this.store.reclaims.values()].map((row) => clone(row)),
      pres: [...this.store.pres.values()].map((row) => clone(row)),
      expenses: [...this.store.expenses.values()].map((row) => clone(row)),
    assets: [...this.store.assets.values()].map((row) => clone(row)),
    inventory: [...this.store.inventory.values()].map((row) => clone(row)),
    budgetHolds: [...this.store.budgetHolds.values()].map((row) => clone(row)),
    audits: this.store.audits.map((row) => clone(row)),
    quotes: [...this.store.quotes.values()].map((row) => clone(row)),
    vendors: [...this.store.vendors.values()].map((row) => ({ ...row })),
    warehouses: this.listWarehouses(),
    };
  }

  private livePrepay(poId: string): PrepayRequest | undefined {
    return this.store.livePrepayByPo(poId);
  }

  private prepay(id: string): PrepayRequest {
    const row = this.store.prepays.get(id);
    if (!row) this.fail("NOT_FOUND", "预付申请不存在", 404);
    return row;
  }

  private refundOf(prepayId: string): PrepayRefund {
    const refund = this.store.refundByPrepay(prepayId);
    if (!refund) this.fail("NOT_FOUND", "溢付处理不存在", 404);
    return refund;
  }

  private reclaimOf(prepayId: string): PrepayReclaim {
    const reclaim = this.store.reclaimByPrepay(prepayId);
    if (!reclaim) this.fail("NOT_FOUND", "追索不存在", 404);
    return reclaim;
  }

  private preApproval(id: string): PreApproval {
    const row = this.store.pres.get(id);
    if (!row) this.fail("NOT_FOUND", "事前申请不存在", 404);
    return row;
  }

  private expense(id: string): ExpenseClaim {
    const row = this.store.expenses.get(id);
    if (!row) this.fail("NOT_FOUND", "报销单不存在", 404);
    return row;
  }

  private collectOverdue(now: Date): { overdueDays: number; items: OverdueListItem[] } {
    const overdueDays = this.prepayPolicy.overdueDays;
    if (overdueDays == null) {
      this.fail("THRESHOLD_NOT_CONFIGURED", "PREPAY_OVERDUE_DAYS 仍为占位符，未注入数值", 422);
    }
    const items: OverdueListItem[] = [];
    for (const prepay of this.store.prepays.values()) {
      if (!prepay.paidAt) continue;
      if (!this.onOverdueWatch(prepay)) continue;
      if (this.prepayAccepted(prepay)) continue;
      const age = ageDays(prepay.paidAt, now);
      const openException =
        prepay.status === "overdue_flagged" || prepay.status === "chasing" || prepay.status === "reclaim_requested";
      if (!openException && age < overdueDays) continue;
      items.push({
        prepayId: prepay.id,
        docNo: prepay.docNo,
        poId: prepay.poId,
        companyCode: prepay.companyCode,
        currency: prepay.currency,
        amount: prepay.amount,
        paidAt: prepay.paidAt,
        ageDays: age,
        overdueDays,
        status: prepay.status,
        flagged: prepay.overdueFlag,
      });
    }
    items.sort((left, right) => left.docNo.localeCompare(right.docNo));
    return { overdueDays, items };
  }

  private onOverdueWatch(prepay: PrepayRequest): boolean {
    return (
      prepay.status === "paid" ||
      prepay.status === "accrued" ||
      prepay.status === "awaiting_delivery" ||
      prepay.status === "overdue_flagged" ||
      prepay.status === "chasing" ||
      prepay.status === "reclaim_requested"
    );
  }

  private prepayAccepted(prepay: PrepayRequest): boolean {
    const po = this.store.pos.get(prepay.poId);
    if (!po) return false;
    return this.confirmedGrns(po).length > 0;
  }

  private releaseOverdueOnArrival(po: PurchaseOrder, actor: User): void {
    const prepay = this.livePrepay(po.id);
    if (!prepay) return;
    if (prepay.status !== "overdue_flagged" && prepay.status !== "chasing") return;
    const from = prepay.status;
    prepay.status = "awaiting_delivery";
    prepay.overdueFlag = false;
    prepay.updatedAt = this.now();
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus: from,
      toStatus: "awaiting_delivery",
      actorId: actor.id,
      comment: "到货，结束跟催，回到待核销",
      skipped: false,
    });
  }

  private chaseOutcome(raw: string): ChaseOutcome {
    if (raw === "promised" || raw === "no_result") return raw;
    this.fail("INVALID_INPUT", "跟催结果仅为 promised 或 no_result");
  }

  private isoDate(raw: string, label: string): string {
    const text = this.requiredText(raw, label);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) this.fail("INVALID_DATE", `${label}须为 YYYY-MM-DD`);
    const parsed = Date.parse(`${text}T00:00:00.000Z`);
    if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== text) {
      this.fail("INVALID_DATE", `${label}不是有效日期`);
    }
    return text;
  }

  /** 事前单是否已经有未取消的报销单：有就办那张报销，不再重复提示提报销。 */
  private liveExpenseOfPre(preId: string): ExpenseClaim | null {
    for (const expense of this.store.expenses.values()) {
      if (expense.preApprovalId === preId && expense.status !== "cancelled") return expense;
    }
    return null;
  }

  private assertPreOpenForExpense(pre: PreApproval): void {
    if (pre.consumedByExpenseId || pre.status === "consumed_by_expense") {
      this.fail("PRE_ALREADY_CONSUMED", "事前申请已被报销占用", 409);
    }
    if (pre.status !== "approved") {
      this.fail("PRE_NOT_APPROVED", "报销必须关联已批准的事前申请", 409);
    }
  }

  private consumePre(pre: PreApproval, expenseId: string, actor: User): void {
    const from = pre.status;
    pre.status = "consumed_by_expense";
    pre.consumedByExpenseId = expenseId;
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: from,
      toStatus: "consumed_by_expense",
      actorId: actor.id,
      comment: `事前申请被报销 ${expenseId} 占用`,
      skipped: false,
    });
  }

  private releasePre(pre: PreApproval, actor: User, comment: string): void {
    if (pre.status !== "consumed_by_expense") return;
    pre.status = "approved";
    pre.consumedByExpenseId = null;
    pre.updatedAt = this.now();
    this.audit({
      entity: "PRE",
      entityId: pre.id,
      fromStatus: "consumed_by_expense",
      toStatus: "approved",
      actorId: actor.id,
      comment,
      skipped: false,
    });
  }

  private reimburseOver(amount: string, currency: CurrencyCode): boolean {
    const policy = this.policies.GATE_REIM_COSIGN;
    if (policy === "always") return true;
    if (policy === "skip") return false;
    const key = reimburseThresholdKey(currency);
    const value = this.thresholds[key];
    if (value == null) this.fail("THRESHOLD_NOT_CONFIGURED", `${key} 仍为占位符，未注入数值`, 422);
    return compareAmount(amount, value) >= 0;
  }

  /**
   * 传入 lines 时以栏为准（发票号码 + 发票附件，可带请购同款品项）。
   * 未传 lines 时仍按 invoiceNos 建栏，同一票号上已有的附件和品项保留。
   * 票号查重在落附件之前做，避免重复票号把图片先写进仓储。
   * 某一栏带了品项字段时，每一栏都要带，金额改由数量 × 预估单价合计。
   */
  private parseExpenseDrafts(
    rawLines: unknown,
    rawInvoiceNos: unknown,
  ): { invoiceNos: string[]; drafts: ExpenseLineDraft[] | null; itemized: boolean } {
    if (rawLines === undefined) {
      return { invoiceNos: this.invoiceNos(rawInvoiceNos), drafts: null, itemized: false };
    }
    if (!Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 20) {
      this.fail("INVALID_INPUT", "报销至少 1 张、至多 20 张发票");
    }
    const drafts: ExpenseLineDraft[] = [];
    for (const raw of rawLines) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.fail("INVALID_INPUT", "报销行格式不正确");
      }
      const record = raw as Record<string, unknown>;
      const itemized = EXPENSE_ITEM_KEYS.some((key) => Object.hasOwn(record, key));
      drafts.push({
        invoiceNo: this.requiredText(record.invoiceNo, "发票号码"),
        images: record.images,
        itemized,
        itemName: record.itemName,
        spec: record.spec,
        purchaseUrl: record.purchaseUrl,
        qty: record.qty,
        estUnitPrice: record.estUnitPrice,
        category: record.category,
        itemImages: record.itemImages,
      });
    }
    const invoiceNos = drafts.map((line) => line.invoiceNo);
    if (new Set(invoiceNos).size !== invoiceNos.length) {
      this.fail("DUPLICATE_INVOICE", "报销单内发票号码重复", 409);
    }
    const itemizedCount = drafts.filter((line) => line.itemized).length;
    if (itemizedCount !== 0 && itemizedCount !== drafts.length) {
      this.fail("INVALID_INPUT", "报销每一栏都要填写品名、数量和预估单价");
    }
    return { invoiceNos, drafts, itemized: itemizedCount > 0 };
  }

  private materializeExpenseLines(
    drafts: ExpenseLineDraft[] | null,
    invoiceNos: string[],
    existing: ExpenseLine[],
  ): ExpenseLine[] {
    const retainable = this.expenseImageIndex(existing);
    const seen = new Set<string>();
    const invoiceMessage = "不能引用不属于本报销的发票附件";
    const itemMessage = "不能引用不属于本报销的贴图";
    if (!drafts) {
      return invoiceNos.map((invoiceNo) => {
        const previous = existing.find((line) => line.invoiceNo === invoiceNo);
        return {
          invoiceNo,
          images: this.resolveLineImages(
            previous ? previous.images.map((image) => ({ id: image.id, name: image.name })) : [],
            retainable,
            seen,
            invoiceMessage,
            true,
          ),
          ...this.keptItemFields(previous, retainable, seen, itemMessage),
        };
      });
    }
    return drafts.map((line) => {
      if (line.itemized) {
        const core = this.readItemCore(line);
        return {
          invoiceNo: line.invoiceNo,
          images: this.resolveLineImages(line.images, retainable, seen, invoiceMessage, true),
          ...core,
          itemImages: this.resolveLineImages(line.itemImages, retainable, seen, itemMessage),
        };
      }
      const previous = existing.find((row) => row.invoiceNo === line.invoiceNo);
      return {
        invoiceNo: line.invoiceNo,
        images: this.resolveLineImages(line.images, retainable, seen, invoiceMessage, true),
        ...this.keptItemFields(previous, retainable, seen, itemMessage),
      };
    });
  }

  /** 旧接口没带品项时，同一票号上已经记下的品名和贴图留着。 */
  private keptItemFields(
    previous: ExpenseLine | undefined,
    retainable: Map<string, PrLineImage>,
    seen: Set<string>,
    foreignMessage: string,
  ): Omit<ExpenseLine, "invoiceNo" | "images"> {
    if (!previous?.itemName) {
      return {
        itemName: "",
        spec: "",
        purchaseUrl: "",
        qty: 0,
        estUnitPrice: "0.00",
        estAmount: "0.00",
        category: "consumable",
        itemImages: [],
      };
    }
    return {
      itemName: previous.itemName,
      spec: previous.spec,
      purchaseUrl: previous.purchaseUrl,
      qty: previous.qty,
      estUnitPrice: previous.estUnitPrice,
      estAmount: previous.estAmount,
      category: previous.category,
      itemImages: this.resolveLineImages(
        previous.itemImages.map((image) => ({ id: image.id, name: image.name })),
        retainable,
        seen,
        foreignMessage,
      ),
    };
  }

  private expenseImageIndex(lines: ExpenseLine[]): Map<string, PrLineImage> {
    const map = new Map<string, PrLineImage>();
    for (const line of lines) {
      for (const image of line.images) map.set(image.id, image);
      for (const image of line.itemImages) map.set(image.id, image);
    }
    return map;
  }

  /** 关卡开关落到单张单据上：always 必须、skip 跳过、auto 看金额档。 */
  private gateRequired(policy: GatePolicy, band: ApprovalBand | null, kind: "fin" | "ceo"): boolean {
    if (policy === "always") return true;
    if (policy === "skip") return false;
    if (!band) {
      this.fail("THRESHOLD_NOT_CONFIGURED", "缺少金额档位，无法按阈值判断审批关卡", 500);
    }
    return kind === "fin" ? band !== "low" : band === "high";
  }

  /** ②-7 财务加签后是否再上总经理。always 必须、skip 跳过、auto 达到 THR_*_REIM_CEO。 */
  /** 事前比价门槛：开关 always 一律比价，skip 一律跳过，auto 按 THR_*_RFQ。 */
  private preRfqRequired(amount: string, currency: CurrencyCode): boolean {
    if (this.policies.GATE_RFQ === "always") return true;
    if (this.policies.GATE_RFQ === "skip") return false;
    return compareAmount(amount, this.readThreshold(currency, "rfq")) >= 0;
  }

  private resetPreRfq(pre: PreApproval): void {
    pre.rfqRequired = null;
    pre.rfqDone = false;
    pre.rfqQuotes = [];
    pre.rfqShortReason = null;
    pre.rfqCheckedById = null;
    pre.rfqCheckedAt = null;
    pre.rfqSelectedQuoteId = null;
    pre.rfqSelectedById = null;
    pre.rfqSelectedAt = null;
    pre.rfqNonLowestReason = null;
  }

  private reimburseCeoRequired(amount: string, currency: CurrencyCode): boolean {
    const policy = this.policies.GATE_REIM_CEO;
    if (policy === "always") return true;
    if (policy === "skip") return false;
    const key = reimburseCeoThresholdKey(currency);
    const value = this.thresholds[key];
    if (value == null) this.fail("THRESHOLD_NOT_CONFIGURED", `${key} 仍为占位符，未注入数值`, 422);
    return compareAmount(amount, value) >= 0;
  }

  /** ①-12 付款总经理档。always 必须、skip 跳过、auto 达到 THR_*_PAY。 */
  private paymentCeoRequired(amount: string, currency: CurrencyCode): boolean {
    const policy = this.policies.GATE_PAY_CEO;
    if (policy === "always") return true;
    if (policy === "skip") return false;
    const key = paymentCeoThresholdKey(currency);
    const value = this.thresholds[key];
    if (value == null) this.fail("THRESHOLD_NOT_CONFIGURED", `${key} 仍为占位符，未注入数值`, 422);
    return compareAmount(amount, value) >= 0;
  }


  private invoiceNos(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) {
      this.fail("INVALID_INPUT", "报销至少 1 张、至多 20 张发票");
    }
    const nos = raw.map((item) => this.requiredText(item, "发票号码"));
    if (new Set(nos).size !== nos.length) this.fail("DUPLICATE_INVOICE", "报销单内发票号码重复", 409);
    return nos;
  }

  /**
   * 未取消的报销占住发票号，已驳回仍然占用，只有取消后才释放。校验时排除本单。
   * 路径①进项票与路径②报销票的跨路径查重仍待财务确认，这里只查报销单。
   */
  private assertExpenseInvoicesFree(invoiceNos: string[], exceptId?: string): void {
    for (const expense of this.store.expenses.values()) {
      if (exceptId && expense.id === exceptId) continue;
      if (expense.status === "cancelled") continue;
      if (expense.invoiceNos.some((no) => invoiceNos.includes(no))) {
        this.fail("DUPLICATE_INVOICE", "发票号码已在其他报销单使用", 409);
      }
    }
  }

  private accountNo(raw: string): string {
    const text = this.requiredText(raw, "员工收款账户");
    if (text.length > 64) this.fail("INVALID_INPUT", "员工收款账户过长");
    return text;
  }

  private addProforma(
    actor: User,
    po: PurchaseOrder,
    input: { invoiceNo: string; amount: string; tax?: string; files?: unknown },
    now: string,
  ): string {
    const invoiceNo = this.requiredText(input.invoiceNo, "形式发票号码");
    this.assertInvoiceNoFree(invoiceNo);
    const amount = formatStored(input.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "形式发票金额必须大于 0");
    const tax = formatStored(input.tax ?? "0.00");
    const files = this.resolveDocFiles(input.files, new Map(), new Set(), "proforma");
    const id = this.store.nextId("INV");
    const invoice: InvoiceRegister = {
      id,
      docNo: id,
      invoiceNo,
      invoiceType: "proforma",
      kind: "proforma",
      formalOf: null,
      amount,
      tax,
      poId: po.id,
      status: "registered",
      cancelReason: null,
      createdBy: actor.id,
      createdAt: now,
      files,
    };
    this.store.invoices.set(invoice.id, invoice);
    this.audit({
      entity: "INV",
      entityId: invoice.id,
      fromStatus: null,
      toStatus: "proforma",
      actorId: actor.id,
      comment: "形式发票，仅用于启动预付，不能用于三单匹配或核销",
      skipped: false,
    });
    return id;
  }

  private assertInvoiceNoFree(invoiceNo: string): void {
    for (const existing of this.store.invoices.values()) {
      if (existing.invoiceNo === invoiceNo && existing.status !== "cancelled") {
        this.fail("DUPLICATE_INVOICE", "发票号码已存在", 409);
      }
    }
  }

  private prepayBand(prepay: PrepayRequest): ApprovalBand {
    if (prepay.fullPrepay) return "high";
    const po = this.po(prepay.poId);
    if (this.prepayPolicy.inheritPrMatrix) {
      return approvalBand(
        prepay.amount,
        this.readThreshold(po.currency, "fin"),
        this.readThreshold(po.currency, "ceo"),
        thresholdKey(po.currency, "fin"),
        thresholdKey(po.currency, "ceo"),
      );
    }
    return approvalBand(
      prepay.amount,
      this.readPrepayMoney(po.currency, "fin"),
      this.readPrepayMoney(po.currency, "ceo"),
      prepayThresholdKey(po.currency, "fin"),
      prepayThresholdKey(po.currency, "ceo"),
    );
  }

  private routePrepayBand(prepay: PrepayRequest, actor: User, band: ApprovalBand): void {
    if (band === "low") {
      prepay.financeGate = "skipped";
      prepay.ceoGate = "skipped";
      this.skipPrepay(prepay, actor, "dept_approved", "finance_cosigned", "未达预付财务阈，跳过");
      this.skipPrepay(prepay, actor, "finance_cosigned", "ceo_approved", "未达预付总经理阈，跳过");
      return;
    }
    if (band === "mid") {
      prepay.financeGate = "required";
      prepay.ceoGate = "skipped";
      return;
    }
    prepay.financeGate = "required";
    prepay.ceoGate = "required";
  }

  private skipPrepay(prepay: PrepayRequest, actor: User, fromStatus: string, toStatus: string, comment: string): void {
    this.audit({
      entity: "PREPAY",
      entityId: prepay.id,
      fromStatus,
      toStatus,
      actorId: actor.id,
      comment,
      skipped: true,
      skippedReason: "below_threshold",
    });
  }

  private assertReadyForPrepayPayment(prepay: PrepayRequest): void {
    const financeDone = prepay.financeGate === "skipped" || prepay.financeGate === "approved";
    const ceoDone = prepay.ceoGate === "skipped" || prepay.ceoGate === "approved";
    if (!financeDone || !ceoDone) this.fail("INVALID_STATE", "预付加签尚未完成", 409);
    if (prepay.status !== "dept_approved" && prepay.status !== "finance_cosigned" && prepay.status !== "ceo_approved") {
      this.fail("INVALID_STATE", `预付状态是 ${prepay.status}，不能批准付款`, 409);
    }
  }

  private dp2(prepayAmount: string, invoiceAmount: string): Dp2Result {
    const cmp = compareAmount(prepayAmount, invoiceAmount);
    if (cmp === 0) return "equal";
    if (cmp < 0) return "short";
    return "over";
  }

  private closePo(po: PurchaseOrder, actor: User, comment: string): void {
    this.releaseHard(actor, po, "po_closed");
    const from = po.status;
    po.status = "closed";
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: "closed",
      actorId: actor.id,
      comment,
      skipped: false,
    });
  }

  private readPrepayMoney(currency: CurrencyCode, kind: PrepayThresholdKind): string {
    const key = prepayThresholdKey(currency, kind);
    const value = this.thresholds[key];
    if (value == null) this.fail("THRESHOLD_NOT_CONFIGURED", `${key} 仍为占位符，未注入数值`, 422);
    return value;
  }

  private reasonCode(raw: string | undefined, label: string): string {
    const reason = this.requiredText(raw ?? "", label);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(reason)) {
      this.fail("INVALID_REASON", `${label}仅允许字母、数字、下划线和连字符`);
    }
    return reason;
  }

  private optionalText(raw: string | null | undefined, label: string): string | null {
    const text = (raw ?? "").trim();
    if (!text) return null;
    if (text.length > 200) this.fail("INVALID_INPUT", `${label}过长`);
    return text;
  }

  private enterSourcing(pr: PurchaseRequisition, actor: User, fromStatus: PurchaseRequisition["status"]): void {
    if (pr.docType === "low_value") {
      pr.rfqRequired = false;
      pr.rfqWaiverKind = "low_value";
    } else if (this.policies.GATE_RFQ === "always") {
      pr.rfqRequired = true;
      pr.rfqWaiverKind = null;
    } else if (this.policies.GATE_RFQ === "skip") {
      pr.rfqRequired = false;
      pr.rfqWaiverKind = "policy_skip";
    } else {
      const rfq = this.readThreshold(pr.currency, "rfq");
      const below = compareAmount(pr.amount, rfq) < 0;
      if (below) {
        pr.rfqRequired = false;
        pr.rfqWaiverKind = "below_threshold";
      } else {
        pr.rfqRequired = true;
        pr.rfqWaiverKind = null;
      }
    }
    pr.status = "sourcing";
    pr.updatedAt = this.now();
    const hint = pr.rfqRequired ? "进入比价环节，须三家比价" : "未强制比价，须填写免比价原因码后进入下单";
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus,
      toStatus: "sourcing",
      actorId: actor.id,
      comment: hint,
      skipped: false,
    });
  }

  private skipGate(
    pr: PurchaseRequisition,
    actor: User,
    fromStatus: string,
    toStatus: string,
    comment: string,
    skippedReason = "below_threshold",
  ): void {
    this.audit({
      entity: "PR",
      entityId: pr.id,
      fromStatus,
      toStatus,
      actorId: actor.id,
      comment,
      skipped: true,
      skippedReason,
    });
  }

  private applyReceipt(po: PurchaseOrder, actor: User): void {
    const ordered = po.lines.reduce((sum, line) => sum + line.qty, 0);
    const received = this.confirmedGrns(po).reduce((sum, row) => sum + row.qtyReceived, 0);
    if (received > ordered) this.fail("OVER_RECEIPT", "收货数量超过采购数量", 422);
    const from = po.status;
    if (received === ordered) {
      po.status = "fully_received";
      po.disposition = this.decideDisposition(po);
    } else {
      po.status = "partially_received";
    }
    po.updatedAt = this.now();
    this.audit({
      entity: "PO",
      entityId: po.id,
      fromStatus: from,
      toStatus: po.status,
      actorId: actor.id,
      comment: po.status === "fully_received" ? `收齐。去向 ${DISPOSITION_TEXT[po.disposition]}` : "部分收货",
      skipped: false,
    });
    this.releaseOverdueOnArrival(po, actor);
  }

  /**
   * 申请时核对所选品类与资本化档（D4）：
   * 品类判定（行里有固资）与金额判定（金额 ≥ THR_*_CAPEX）不一致时必须由申请人确认；
   * 确认后以申请人的意见为准，后续审批和办理环节都会醒目提示这次冲突。
   * 返回 null 表示没有冲突（或资本化档未配置，办理时照旧 422）。
   */
  private resolveCapexConflict(input: {
    actor: User;
    currency: CurrencyCode;
    categories: string[];
    amount: string;
    rawChoice: unknown;
    previous: CapexConflict | null;
  }): CapexConflict | null {
    const mismatch = this.capexMismatch(input.currency, input.categories, input.amount);
    if (!mismatch) return null;
    const { categoryAsset, amountAsset, threshold } = mismatch;
    let choice: CapexChoice | undefined;
    if (input.rawChoice === "asset" || input.rawChoice === "expense") {
      choice = input.rawChoice;
    } else if (input.rawChoice !== undefined && input.rawChoice !== null && input.rawChoice !== "") {
      this.fail("INVALID_INPUT", "capexChoice 只能是 asset 或 expense", 400);
    }
    const previous = input.previous;
    const samePolarity = Boolean(previous
      && previous.categoryAsset === categoryAsset
      && previous.amountAsset === amountAsset);
    if (!choice && !samePolarity) {
      const categories = [...new Set(input.categories)];
      const head = categoryAsset
        ? `所选品类（${categories.join(" / ")}）含固资，但金额 ${input.amount} ${input.currency} 未达资本化档 ${threshold} ${input.currency}`
        : `所选品类（${categories.join(" / ")}）不是固资，但金额 ${input.amount} ${input.currency} 已达资本化档 ${threshold} ${input.currency}`;
      this.fail(
        "CAPEX_CONFLICT",
        `品类与限额不一致：${head}。请确认按固资建卡，还是按费用化 / 低值入库`,
        422,
        {
          currency: input.currency,
          threshold,
          amount: input.amount,
          categoryAsset,
          amountAsset,
          categories,
        },
      );
    }
    const kept = choice ? null : previous;
    return {
      categories: [...new Set(input.categories)],
      categoryAsset,
      amountAsset,
      threshold,
      amount: input.amount,
      currency: input.currency,
      choice: choice ?? kept!.choice,
      confirmedById: choice ? input.actor.id : kept!.confirmedById,
      confirmedAt: choice ? this.now() : kept!.confirmedAt,
    };
  }

  /**
   * 品类与限额是否不一致。资本化档未配置、或没选品类（旧接口只传金额）时无从比较，不算冲突。
   */
  private capexMismatch(
    currency: CurrencyCode,
    categories: string[],
    amount: string,
  ): { categoryAsset: boolean; amountAsset: boolean; threshold: string } | null {
    const threshold = this.thresholds[thresholdKey(currency, "capex")];
    if (threshold == null || categories.length === 0) return null;
    const categoryAsset = categories.includes("fixed_asset");
    const amountAsset = compareAmount(amount, threshold) >= 0;
    if (categoryAsset === amountAsset) return null;
    return { categoryAsset, amountAsset, threshold };
  }

  /**
   * 报销的品类口径：有逐项品名的报销行按报销行；只填票号的旧式报销行（品名为空）
   * 沿用来源事前申请的品类，避免事前已按固资处理、报销又按默认耗材重新弹冲突。
   */
  private expenseCapexCategories(
    lines: ExpenseLine[],
    previousLines: ExpenseLine[],
    pre: PreApproval | undefined,
  ): string[] {
    const source = lines.some((line) => line.itemName)
      ? lines
      : pre?.lines.length
        ? pre.lines
        : previousLines.length
          ? previousLines
          : lines;
    return source.map((line) => line.category);
  }

  /**
   * 申请里确认按固资建卡：把品类一并改成固资，之后按固资规则走，不再重复提示。
   * 品类本来就是固资、只是金额未达档的，保留这次确认（后续不再弹窗，页面上也不显示冲突横幅）。
   */
  private resolveCapexForLines(input: {
    actor: User;
    currency: CurrencyCode;
    amount: string;
    rawChoice: unknown;
    previous: CapexConflict | null;
    lines: Array<{ category: AdminCategory }>;
    categories?: string[];
  }): { conflict: CapexConflict | null; note: string } {
    const categories = input.categories ?? input.lines.map((line) => line.category);
    if (input.rawChoice !== "asset" || !this.capexMismatch(input.currency, categories, input.amount)) {
      return {
        conflict: this.resolveCapexConflict({
          actor: input.actor,
          currency: input.currency,
          categories,
          amount: input.amount,
          rawChoice: input.rawChoice,
          previous: input.previous,
        }),
        note: "",
      };
    }
    for (const line of input.lines) line.category = "fixed_asset";
    return {
      conflict: this.resolveCapexConflict({
        actor: input.actor,
        currency: input.currency,
        categories: categories.map(() => "fixed_asset"),
        amount: input.amount,
        rawChoice: input.rawChoice,
        previous: input.previous,
      }),
      note: "；申请人确认按固资建卡，品类改为固资",
    };
  }

  private decideDisposition(po: PurchaseOrder): "asset" | "expense" {
    // 品类与限额不一致时以申请人确认的意见为准。
    if (po.capexConflict) return po.capexConflict.choice;
    if (po.lines.some((line) => line.category === "fixed_asset")) return "asset";
    const capex = this.readThreshold(po.currency, "capex");
    if (compareAmount(po.amount, capex) >= 0) return "asset";
    return "expense";
  }

  private confirmNewGrn(
    actor: User,
    po: PurchaseOrder,
    qty: number,
    result: "accepted" | "concession" | "rejected",
    proxyReceiverId: string | null,
    comment?: string,
    issueReason?: string | null,
  ): Grn {
    const now = this.now();
    const id = this.store.nextId("GRN");
    const grn: Grn = {
      id,
      docNo: id,
      poId: po.id,
      accepterId: actor.id,
      proxyReceiverId,
      receivedAt: now,
      result,
      status: result === "rejected" ? "rejected" : "confirmed",
      qtyReceived: qty,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
    };
    this.store.grns.set(grn.id, grn);
    this.audit({
      entity: "GRN",
      entityId: grn.id,
      fromStatus: null,
      toStatus: grn.status,
      actorId: actor.id,
      comment: comment ?? `验收结果 ${result}`,
      skipped: false,
    });
    if (grn.status === "confirmed") this.applyReceipt(po, actor);
    if (grn.status === "rejected") this.markReceiptRejected(po, actor, issueReason ?? "验收不合格");
    return clone(grn);
  }

  private qtyOrRemaining(po: PurchaseOrder, requested: number | undefined): number {
    const ordered = po.lines.reduce((sum, line) => sum + line.qty, 0);
    const received = this.confirmedGrns(po).reduce((sum, row) => sum + row.qtyReceived, 0);
    const openDraft = this.store.grnsByPo(po.id).some((row) => row.status === "draft");
    if (openDraft) this.fail("INVALID_STATE", "已有待确认的代收单", 409);
    const remaining = ordered - received;
    if (remaining <= 0) this.fail("INVALID_STATE", "采购单已收齐", 409);
    const qty = requested ?? remaining;
    if (!Number.isInteger(qty) || qty <= 0 || qty > remaining) {
      this.fail("INVALID_QTY", "收货数量必须是不超过未收数量的正整数");
    }
    return qty;
  }

  private confirmedGrns(po: PurchaseOrder): Grn[] {
    return this.store.grnsByPo(po.id).filter((row) => row.status === "confirmed");
  }

  private assertReceivable(po: PurchaseOrder): void {
    if (po.status !== "awaiting_receipt" && po.status !== "partially_received") {
      this.fail("INVALID_STATE", "采购单当前不能收货", 409);
    }
    const prepay = this.livePrepay(po.id);
    if (
      prepay &&
      (prepay.status === "reclaim_requested" || prepay.status === "reclaimed" || prepay.status === "disputed")
    ) {
      this.fail("PREPAY_RECLAIM_OPEN", "预付已进入追索或纠纷，不能再按到货验收", 409);
    }
  }

  private receiptResult(raw: string): "accepted" | "concession" | "rejected" {
    if (raw === "accepted" || raw === "concession" || raw === "rejected") return raw;
    this.fail("INVALID_RESULT", "验收结果仅为 accepted、concession 或 rejected");
  }

  private paymentTerms(raw: string): PaymentTerms {
    if (raw === "after_delivery" || raw === "monthly" || raw === "prepay") return raw;
    this.fail("INVALID_TERMS", "付款条件无效");
  }

  private readThreshold(currency: CurrencyCode, kind: ThresholdKind): string {
    const key = thresholdKey(currency, kind);
    const value = this.thresholds[key];
    if (value == null) {
      this.fail("THRESHOLD_NOT_CONFIGURED", `${key} 仍为占位符，未注入数值`, 422);
    }
    return value;
  }

  private sod(
    actor: User,
    entity: AuditLog["entity"],
    entityId: string,
    status: string,
    code: "S1" | "S2" | "S3" | "S4" | "S5",
    message: string,
  ): never {
    this.audit({
      entity,
      entityId,
      fromStatus: status,
      toStatus: status,
      actorId: actor.id,
      comment: message,
      skipped: false,
      sodViolationCode: code,
    });
    throw new DomainError("SOD_VIOLATION", message, 409, code);
  }

  private audit(entry: Omit<AuditLog, "id" | "at">): void {
    this.store.audits.push({
      ...entry,
      id: this.store.nextId("AUD"),
      at: this.now(),
    });
  }

  private assertApplicant(actor: User, pr: PurchaseRequisition): void {
    if (actor.id !== pr.applicantId) this.fail("FORBIDDEN_ROLE", "只有申请人本人可以提交该请购", 403);
  }

  private assertDocOwner(actor: User, ownerId: string, label: string): void {
    if (actor.id !== ownerId) this.fail("FORBIDDEN_ROLE", `只有${label}申请人可以修改`, 403);
  }

  /** 编辑不更换公司或币种。省略则保持原值。 */
  private assertSameCompanyCurrency(
    companyCode: CompanyCode,
    currency: CurrencyCode,
    nextCompany: string | undefined,
    nextCurrency: string | undefined,
  ): void {
    if (nextCurrency !== undefined && nextCurrency !== "" && nextCurrency !== currency) {
      this.fail("INVALID_CURRENCY", "编辑不能更换币种");
    }
    if (nextCompany !== undefined && nextCompany !== "" && nextCompany !== companyCode) {
      this.fail("INVALID_COMPANY", "编辑不能更换公司");
    }
  }

  /** 修改草稿或驳回单时，关卡和占用回到创建初值，避免沿用上一轮金额的门禁。 */
  private resetPrFinanceSnapshot(pr: PurchaseRequisition): void {
    pr.deptApproverId = null;
    pr.financeApproverId = null;
    pr.ceoApproverId = null;
    pr.financeGate = "pending";
    pr.ceoGate = "pending";
    pr.reserveStatus = "none";
    pr.rfqRequired = null;
    pr.rfqWaiverKind = null;
    pr.rfqWaived = false;
    pr.waiveReason = null;
  }

  private resetPrepayFinanceSnapshot(prepay: PrepayRequest): void {
    prepay.deptApproverId = null;
    prepay.financeCosignerId = null;
    prepay.ceoApproverId = null;
    prepay.financeGate = "pending";
    prepay.ceoGate = "pending";
    prepay.fullPrepay = false;
    prepay.ratio = null;
  }

  private buildPrLines(rawLines: CreatePrInput["lines"], retainable: Map<string, PrLineImage>): PrLine[] {
    return this.buildItemLines(rawLines, retainable, {
      label: "请购",
      unit: "行",
      foreignMessage: "不能引用不属于本请购的贴图",
    });
  }

  private buildPreLines(rawLines: unknown, retainable: Map<string, PrLineImage>): PrLine[] {
    return this.buildItemLines(rawLines, retainable, {
      label: "事前申请",
      unit: "栏",
      foreignMessage: "不能引用不属于本事前申请的贴图",
    });
  }

  private buildItemLines(
    rawLines: unknown,
    retainable: Map<string, PrLineImage>,
    options: { label: string; unit: string; foreignMessage: string },
  ): PrLine[] {
    if (!Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 50) {
      this.fail("INVALID_LINES", `${options.label}至少 1 ${options.unit}、至多 50 ${options.unit}`);
    }
    const seen = new Set<string>();
    return rawLines.map((line) => {
      if (!line || typeof line !== "object" || Array.isArray(line)) {
        this.fail("INVALID_INPUT", "行格式不正确");
      }
      const record = line as CreatePrInput["lines"][number];
      return {
        ...this.readItemCore(record),
        images: this.resolveLineImages(record.images, retainable, seen, options.foreignMessage),
      };
    });
  }

  private readItemCore(line: {
    itemName?: unknown;
    spec?: unknown;
    purchaseUrl?: unknown;
    qty?: unknown;
    estUnitPrice?: unknown;
    category?: unknown;
  }): Omit<PrLine, "images"> {
    const itemName = this.requiredText(line.itemName, "品名");
    const category = parseCategory(typeof line.category === "string" ? line.category : "");
    const qty = parseQty(line.qty);
    const estUnitPrice = formatStored(line.estUnitPrice);
    return {
      itemName,
      spec: this.lineNote(line.spec, "详细规格描述", 1000),
      purchaseUrl: this.lineNote(line.purchaseUrl, "购买链接", 2000),
      qty,
      estUnitPrice,
      estAmount: lineAmount(qty, estUnitPrice),
      category,
    };
  }

  private sumLineAmounts(lines: Array<{ estAmount: string }>): string {
    let amount = "0.00";
    for (const line of lines) amount = addAmount(amount, line.estAmount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "金额必须大于 0");
    return amount;
  }

  private positiveAmount(raw: unknown, message: string): string {
    const amount = formatStored(raw);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", message);
    return amount;
  }

  private resolveLineImages(
    raw: unknown,
    retainable: Map<string, PrLineImage>,
    seen: Set<string>,
    foreignMessage = "不能引用不属于本请购的贴图",
    allowPdf = false,
  ): PrLineImage[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) this.fail("INVALID_INPUT", "贴图格式不正确");
    if (raw.length > MAX_LINE_IMAGES) {
      this.fail("INVALID_INPUT", `每行最多 ${MAX_LINE_IMAGES} 张贴图`);
    }
    return raw.map((item) => {
      const record = item && typeof item === "object" && !Array.isArray(item)
        ? item as { id?: unknown; dataUrl?: unknown }
        : null;
      const id = record && typeof record.id === "string" ? record.id.trim() : "";
      if (id && retainable.has(id)) {
        if (seen.has(id)) this.fail("INVALID_INPUT", "同一张贴图不能重复引用");
        seen.add(id);
        const kept = retainable.get(id)!;
        return { id: kept.id, mime: kept.mime, name: kept.name, byteLength: kept.byteLength };
      }
      const hasData = Boolean(record && typeof record.dataUrl === "string" && record.dataUrl.trim());
      if (id && !hasData) this.fail("INVALID_INPUT", foreignMessage);
      const decoded = decodeLineImages([item], { allowPdf });
      const stored = this.storeLineImage(decoded[0]!);
      seen.add(stored.id);
      return stored;
    });
  }

  private imageIndex(lines: PrLine[]): Map<string, PrLineImage> {
    const map = new Map<string, PrLineImage>();
    for (const line of lines) {
      for (const image of line.images) map.set(image.id, image);
    }
    return map;
  }

  /** 本单不再引用、且请购、采购单、事前、报销也未引用的贴图从仓储删掉。 */
  private forgetImages(candidates: string[]): void {
    if (candidates.length === 0) return;
    const live = new Set<string>();
    const collect = (lines: PrLine[]) => {
      for (const line of lines) {
        for (const image of line.images) live.add(image.id);
      }
    };
    for (const pr of this.store.prs.values()) collect(pr.lines);
    for (const po of this.store.pos.values()) collect(po.lines);
    for (const pre of this.store.pres.values()) collect(pre.lines);
    for (const expense of this.store.expenses.values()) {
      for (const line of expense.lines) {
        for (const image of line.images) live.add(image.id);
        for (const image of line.itemImages) live.add(image.id);
      }
    }
    for (const id of candidates) {
      if (!live.has(id)) this.store.images.delete(id);
    }
  }

  private syncPrepayProforma(
    actor: User,
    po: PurchaseOrder,
    prepay: PrepayRequest,
    proforma: { invoiceNo: string; amount: string; tax?: string; files?: unknown } | null,
  ): void {
    if (!proforma) {
      const existingId = prepay.proformaInvoiceId;
      prepay.proformaInvoiceId = null;
      if (existingId) this.removeProformaIfUnused(existingId, prepay.id);
      return;
    }
    const invoiceNo = this.requiredText(proforma.invoiceNo, "形式发票号码");
    const amount = formatStored(proforma.amount);
    if (compareAmount(amount, "0.00") <= 0) this.fail("INVALID_AMOUNT", "形式发票金额必须大于 0");
    const tax = formatStored(proforma.tax ?? "0.00");
    const existingId = prepay.proformaInvoiceId;
    const existing = existingId ? this.store.invoices.get(existingId) : undefined;
    if (existing && existing.kind === "proforma") {
      if (existing.invoiceNo !== invoiceNo) {
        this.assertInvoiceNoFree(invoiceNo);
        existing.invoiceNo = invoiceNo;
      }
      existing.amount = amount;
      existing.tax = tax;
      if (proforma.files !== undefined) {
        const retainable = new Map((existing.files || []).map((file) => [file.id, file]));
        const kept = this.resolveDocFiles(proforma.files, retainable, new Set(), "proforma");
        const removed = [...retainable.keys()].filter((fileId) => !kept.some((file) => file.id === fileId));
        existing.files = kept;
        this.forgetDocFiles(removed);
      }
      return;
    }
    prepay.proformaInvoiceId = this.addProforma(
      actor,
      po,
      { invoiceNo, amount, tax, files: proforma.files },
      this.now(),
    );
  }

  private removeProformaIfUnused(invoiceId: string, exceptPrepayId: string): void {
    for (const other of this.store.prepays.values()) {
      if (other.id !== exceptPrepayId && other.proformaInvoiceId === invoiceId) return;
    }
    for (const invoice of this.store.invoices.values()) {
      if (invoice.formalOf === invoiceId) return;
    }
    for (const match of this.store.matches.values()) {
      if (match.invoiceId === invoiceId) return;
    }
    const invoice = this.store.invoices.get(invoiceId);
    if (!invoice || invoice.kind !== "proforma") return;
    this.store.invoices.delete(invoiceId);
  }

  /** 驳回单不占「未关闭预付」。重新打开前，同一采购单不能已有另一笔未关闭预付。 */
  private assertNoOtherLivePrepay(poId: string, selfId: string): void {
    for (const row of this.store.prepays.values()) {
      if (row.id === selfId) continue;
      if (row.poId === poId && row.status !== "rejected" && row.status !== "cancelled") {
        this.fail("PREPAY_OPEN", "该采购单已有未关闭的预付申请", 409);
      }
    }
  }

  private rebuildPrepayAttachments(prepay: PrepayRequest, po: PurchaseOrder): void {
    const attachments: PrepayAttachment[] = [{ kind: "po", ref: po.docNo }];
    if (prepay.contractNo) attachments.push({ kind: "contract", ref: prepay.contractNo });
    if (prepay.proformaInvoiceId) {
      const stored = this.store.invoices.get(prepay.proformaInvoiceId);
      if (stored) attachments.push({ kind: "proforma", ref: stored.invoiceNo });
    }
    prepay.attachments = attachments;
  }

  private assertStatus(actual: string, expected: string, label: string): void {
    if (actual !== expected) this.fail("INVALID_STATE", `${label}状态是 ${actual}，不能从该状态执行此操作`, 409);
  }

  private assertDraftOrRejected(actual: string, label: string): void {
    if (actual !== "draft" && actual !== "rejected") {
      this.fail("INVALID_STATE", `${label}状态是 ${actual}，不能从该状态执行此操作`, 409);
    }
  }

  /** 驳回后重新提交时清掉上一轮审批人，矩阵从头再走。 */
  private clearPrApproval(pr: PurchaseRequisition): void {
    pr.deptApproverId = null;
    pr.financeApproverId = null;
    pr.ceoApproverId = null;
    pr.financeGate = "pending";
    pr.ceoGate = "pending";
  }

  private rejectReasonText(raw: string | undefined): string {
    const text = (raw ?? "").trim();
    if (!text) this.fail("REJECT_REASON_REQUIRED", "驳回必须填写驳回理由");
    if (text.length > 200) this.fail("INVALID_INPUT", "驳回理由过长");
    return text;
  }

  private todoItem(
    entity: TodoItem["entity"],
    row: {
      id: string;
      docNo: string;
      status: string;
      applicantId: string;
      amount: string;
      currency: CurrencyCode;
      rejectReason: string | null;
    },
    title: string,
    queue: TodoItem["queue"],
    step: string,
    extra: { action?: string; actionLabel?: string; rejectAction?: string } = {},
  ): TodoItem {
    const item: TodoItem = {
      entity,
      id: row.id,
      docNo: row.docNo,
      status: row.status,
      applicantId: row.applicantId,
      title,
      amount: row.amount,
      currency: row.currency,
      rejectReason: row.rejectReason,
      queue,
      step,
    };
    if (extra.action) item.action = extra.action;
    if (extra.actionLabel) item.actionLabel = extra.actionLabel;
    if (extra.rejectAction) item.rejectAction = extra.rejectAction;
    return item;
  }

  private requireRole(user: User, role: Role): void {
    if (!this.store.rolesOf(user.id).includes(role)) {
      this.fail("FORBIDDEN_ROLE", `当前用户缺少角色 ${role}`, 403);
    }
  }

  private requireUser(id: string): User {
    const user = this.store.users.get(id);
    if (!user) this.fail("UNAUTHENTICATED", "会话用户不存在", 401);
    return user;
  }

  private pr(id: string): PurchaseRequisition {
    const row = this.store.prs.get(id);
    if (!row) this.fail("NOT_FOUND", "请购单不存在", 404);
    return row;
  }

  private po(id: string): PurchaseOrder {
    const row = this.store.pos.get(id);
    if (!row) this.fail("NOT_FOUND", "采购单不存在", 404);
    return row;
  }

  private inventoryItem(id: string): InventoryItem {
    const row = this.store.inventory.get(id);
    if (!row) this.fail("NOT_FOUND", "库存台账不存在", 404);
    return row;
  }

  private requireWarehouseManager(actor: User): void {
    if (!canManageWarehouse(this.store.rolesOf(actor.id))) {
      this.fail("FORBIDDEN", "只有仓库管理员（行政专员 / 系统管理员）可以办理仓库业务，其他账号只读查询", 403);
    }
  }

  private pickWarehouse(id: string | undefined): Warehouse {
    const raw = (id ?? "").trim();
    if (!raw) this.fail("WAREHOUSE_REQUIRED", "低值入库必须选择仓库", 422);
    const row = this.store.warehouses.get(raw);
    if (!row || !row.active) this.fail("WAREHOUSE_NOT_FOUND", "仓库不存在或已停用", 422);
    return row;
  }

  private inventoryStatus(item: InventoryItem): InventoryItem["status"] {
    if (item.status === "cancelled") return "cancelled";
    if (item.issuedQty <= 0) return "in_stock";
    if (item.issuedQty >= item.qty) return "issued";
    return "partially_issued";
  }

  private grn(id: string): Grn {
    const row = this.store.grns.get(id);
    if (!row) this.fail("NOT_FOUND", "收货单不存在", 404);
    return row;
  }

  private payment(id: string): Payment {
    const row = this.store.payments.get(id);
    if (!row) this.fail("NOT_FOUND", "付款单不存在", 404);
    return row;
  }

  private assertCompanyCurrency(companyCode: CompanyCode, currency: CurrencyCode): void {
    const expected = currencyForCompany(companyCode);
    if (currency !== expected) {
      this.fail(
        "COMPANY_CURRENCY_MISMATCH",
        "SZ 使用 CNY 矩阵，HK 使用 HKD 矩阵。两套阈值独立配置，不能交叉",
        422,
      );
    }
  }

  private budgetId(raw: string | null | undefined): string | null {
    const text = (raw ?? "").trim();
    if (!text) return null;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(text)) {
      this.fail("INVALID_BUDGET", "预算编号仅允许字母、数字、下划线和连字符");
    }
    return text;
  }

  /** 费用化 / 低值入库的领用人：必填，必须是已启用的人。 */
  private dispositionRecipient(raw: unknown): User {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id) this.fail("INVALID_INPUT", "领用人不能为空");
    return this.requireCustodian(id);
  }

  private requireCustodian(id: string): User {
    const custodian = this.store.users.get(id);
    if (!custodian) this.fail("NOT_FOUND", "保管人不存在", 404);
    if (custodian.status !== "active") this.fail("CUSTODIAN_INACTIVE", "保管人尚未启用", 422);
    return custodian;
  }

  private openHoldOf(sourceEntity: "PR" | "PO", sourceId: string, kind: BudgetHold["kind"]): BudgetHold | undefined {
    return this.store.budgetHoldsFor(sourceEntity, sourceId).find((row) => row.kind === kind && row.status === "open");
  }

  private openHold(
    actor: User,
    input: {
      budgetId: string | null;
      companyCode: CompanyCode;
      currency: CurrencyCode;
      amount: string;
      kind: BudgetHold["kind"];
      sourceEntity: "PR" | "PO";
      sourceId: string;
      linkedPrId: string;
    },
  ): BudgetHold {
    if (this.openHoldOf(input.sourceEntity, input.sourceId, input.kind)) {
      this.fail("BUDGET_HOLD_EXISTS", "该单据已有未释放的预算占用", 409);
    }
    const now = this.now();
    const hold: BudgetHold = {
      id: this.store.nextId("BDG"),
      budgetId: input.budgetId,
      companyCode: input.companyCode,
      currency: input.currency,
      amount: input.amount,
      kind: input.kind,
      status: "open",
      sourceEntity: input.sourceEntity,
      sourceId: input.sourceId,
      linkedPrId: input.linkedPrId,
      releasedAt: null,
      releaseReason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.budgetHolds.set(hold.id, hold);
    this.audit({
      entity: "BUDGET",
      entityId: hold.id,
      fromStatus: null,
      toStatus: "open",
      actorId: actor.id,
      comment: input.kind === "soft" ? "Q8 软占用" : "Q8 硬占用",
      skipped: false,
    });
    return hold;
  }

  private releaseSoft(actor: User, pr: PurchaseRequisition, reason: "pr_rejected" | "pr_cancelled"): void {
    const hold = this.openHoldOf("PR", pr.id, "soft");
    if (!hold) this.fail("BUDGET_HOLD_MISSING", "请购没有可释放的软占用", 409);
    this.finishHold(actor, hold, "released", reason);
    pr.reserveStatus = "released";
    pr.updatedAt = this.now();
  }

  private convertSoftToHard(actor: User, pr: PurchaseRequisition, po: PurchaseOrder, soft: BudgetHold): void {
    if (soft.status !== "open" || soft.kind !== "soft" || soft.sourceId !== pr.id) {
      this.fail("BUDGET_HOLD_MISSING", "请购软占用状态已变化", 409);
    }
    this.finishHold(actor, soft, "converted", "converted_to_hard");
    this.openHold(actor, {
      budgetId: pr.budgetId,
      companyCode: po.companyCode,
      currency: po.currency,
      amount: po.amount,
      kind: "hard",
      sourceEntity: "PO",
      sourceId: po.id,
      linkedPrId: pr.id,
    });
  }

  private releaseHard(actor: User, po: PurchaseOrder, reason: "po_cancelled" | "po_closed" | "po_returned"): void {
    const hold = this.openHoldOf("PO", po.id, "hard");
    if (!hold) {
      if (po.reserveStatus === "released") return;
      this.fail("BUDGET_HOLD_MISSING", "采购单没有可释放的硬占用", 409);
    }
    this.finishHold(actor, hold, "released", reason);
    po.reserveStatus = "released";
    po.updatedAt = this.now();
    const pr = this.store.prs.get(po.prId);
    if (pr) {
      pr.reserveStatus = "released";
      pr.updatedAt = po.updatedAt;
    }
  }

  private finishHold(
    actor: User,
    hold: BudgetHold,
    status: "released" | "converted",
    reason: BudgetReleaseReason,
  ): void {
    const from = hold.status;
    const now = this.now();
    hold.status = status;
    hold.releaseReason = reason;
    hold.releasedAt = now;
    hold.updatedAt = now;
    this.audit({
      entity: "BUDGET",
      entityId: hold.id,
      fromStatus: from,
      toStatus: status,
      actorId: actor.id,
      comment: `Q8 ${reason}`,
      skipped: false,
    });
  }

  listBudgetHolds(): BudgetHold[] {
    return [...this.store.budgetHolds.values()].map((row) => clone(row));
  }

  /** 表单不再提交公司。空值按币种落到现有 SZ/HK，显式错误公司仍拒绝。 */
  private companyFromInput(raw: string | undefined, currency: CurrencyCode): CompanyCode {
    const text = (raw ?? "").trim();
    if (!text) return companyForCurrency(currency);
    return this.company(text);
  }

  private company(raw: string): CompanyCode {
    if (raw === "SZ" || raw === "HK") return raw;
    this.fail("INVALID_COMPANY", "公司代码仅为 SZ 或 HK");
  }

  /**
   * 票据附件：仍在列表里的按 id 保留，新上传的按 data URL 写入字节仓库。
   * 只认 PDF / PNG / JPEG，单个 5MB，最多 3 个；kind 标明是合同、发票、形式发票还是回单。
   */
  private resolveDocFiles(
    raw: unknown,
    retainable: Map<string, DocFile>,
    seen: Set<string>,
    kind: DocFile["kind"],
  ): DocFile[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) this.fail("INVALID_ATTACHMENT", "附件格式不正确", 422);
    if (raw.length > MAX_DOC_FILES) {
      this.fail("INVALID_ATTACHMENT", `附件最多 ${MAX_DOC_FILES} 个`, 422);
    }
    return raw.map((item) => {
      const record = item && typeof item === "object" && !Array.isArray(item)
        ? item as { id?: unknown; dataUrl?: unknown }
        : null;
      const id = record && typeof record.id === "string" ? record.id.trim() : "";
      if (id && retainable.has(id)) {
        if (seen.has(id)) this.fail("INVALID_ATTACHMENT", "同一份附件不能重复引用", 422);
        seen.add(id);
        return retainable.get(id)!;
      }
      const hasData = Boolean(record && typeof record.dataUrl === "string" && record.dataUrl.trim());
      if (id && !hasData) {
        this.fail("INVALID_ATTACHMENT", "不能引用不属于本单的附件", 422);
      }
      const stored = this.storeDocFile(decodeDocFiles([item])[0]!, kind);
      seen.add(stored.id);
      return stored;
    });
  }

  /** 被移除、且再没有别的单据引用的附件字节删掉。 */
  private forgetDocFiles(candidates: string[]): void {
    if (candidates.length === 0) return;
    const used = new Set<string>();
    for (const prepay of this.store.prepays.values()) {
      for (const file of prepay.files || []) used.add(file.id);
    }
    for (const invoice of this.store.invoices.values()) {
      for (const file of invoice.files || []) used.add(file.id);
    }
    for (const payment of this.store.payments.values()) {
      for (const file of payment.files || []) used.add(file.id);
    }
    for (const expense of this.store.expenses.values()) {
      for (const file of expense.files || []) used.add(file.id);
      for (const file of expense.proofFiles || []) used.add(file.id);
    }
    for (const pre of this.store.pres.values()) {
      for (const quote of pre.rfqQuotes || []) {
        for (const file of quote.files || []) used.add(file.id);
      }
    }
    for (const quote of this.store.quotes.values()) {
      for (const vendor of quote.quotes || []) {
        for (const file of vendor.files || []) used.add(file.id);
      }
    }
    for (const id of candidates) {
      if (!used.has(id)) this.store.images.delete(id);
    }
  }

  private storeDocFile(file: DecodedDocFile, kind: DocFile["kind"]): DocFile {
    const id = this.store.nextId("ATT");
    this.store.images.set(id, { mime: file.mime, bytes: file.bytes, name: file.name });
    return { id, mime: file.mime, name: file.name, byteLength: file.bytes.length, kind };
  }

  private storeLineImage(image: DecodedLineImage): PrLineImage {
    const id = this.store.nextId("IMG");
    this.store.images.set(id, { mime: image.mime, bytes: image.bytes, name: image.name });
    return { id, mime: image.mime, name: image.name, byteLength: image.bytes.length };
  }

  private lineNote(raw: unknown, label: string, max: number): string {
    if (raw == null) return "";
    if (typeof raw !== "string") this.fail("INVALID_INPUT", `${label}格式不正确`);
    const text = raw.trim();
    if (text.length > max) this.fail("INVALID_INPUT", `${label}过长`);
    return text;
  }

  private currency(raw: string): CurrencyCode {
    if (raw === "CNY" || raw === "HKD") return raw;
    this.fail("INVALID_CURRENCY", "币种仅为 CNY 或 HKD");
  }

  /** 空值、纯文本、以及 JSON 数字都收成字符串。对象不能 trim，否则会 500。 */
  private requiredText(raw: unknown, label: string): string {
    let text = "";
    if (typeof raw === "string") text = raw.trim();
    else if (typeof raw === "number" && Number.isFinite(raw)) text = String(raw);
    else if (raw != null) this.fail("INVALID_INPUT", `${label}格式不正确`);
    if (!text) this.fail("INVALID_INPUT", `${label}不能为空`);
    if (text.length > 200) this.fail("INVALID_INPUT", `${label}过长`);
    return text;
  }

  private note(base: string, comment?: string): string {
    const extra = (comment ?? "").trim();
    if (!extra) return base;
    if (extra.length > 200) this.fail("INVALID_INPUT", "备注过长");
    return `${base}；${extra}`;
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private fail(code: string, message: string, status = 400, details?: Record<string, unknown>): never {
    throw new DomainError(code, message, status, undefined, details);
  }
}

const DAY_MS = 86_400_000;

function ageDays(paidAtIso: string, now: Date): number {
  const paid = Date.parse(paidAtIso);
  if (Number.isNaN(paid)) return 0;
  const delta = now.getTime() - paid;
  if (delta < 0) return 0;
  return Math.floor(delta / DAY_MS);
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function formatStored(raw: unknown): string {
  const minor = parseAmount(raw);
  const whole = minor / 100n;
  const frac = (minor % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
