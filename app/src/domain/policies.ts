/**
 * 审批关卡开关（docs/05）。
 *
 * 金额阈值决定「到不到」，这里决定「这一步要不要」：
 * - auto  ：按 .env / 设置页的阈值自动判断，与改动前一致
 * - always：不看金额，一律要求这一步（阈值可以留空）
 * - skip  ：不看金额，一律跳过这一步
 *
 * 只影响自动把关节点，不绕过 SoD，也不改变谁有权限审批。
 */
export const POLICY_KEYS = [
  "GATE_PR_FINANCE",
  "GATE_PR_CEO",
  "GATE_RFQ",
  "GATE_PAY_CEO",
  "GATE_REIM_COSIGN",
  "GATE_REIM_CEO",
] as const;

export type PolicyKey = (typeof POLICY_KEYS)[number];
export type GatePolicy = "auto" | "always" | "skip";
export type PolicyConfig = Record<PolicyKey, GatePolicy>;

export const GATE_POLICIES: readonly GatePolicy[] = ["auto", "always", "skip"];

export const POLICY_LABELS: Record<PolicyKey, string> = {
  GATE_PR_FINANCE: "①-3 请购财务加签",
  GATE_PR_CEO: "①-4 请购总经理审批",
  GATE_RFQ: "①-5 三家比价",
  GATE_PAY_CEO: "①-12 付款总经理审批",
  GATE_REIM_COSIGN: "②-7 报销超额财务加签",
  GATE_REIM_CEO: "②-7 报销总经理审批",
};

export const GATE_POLICY_LABELS: Record<GatePolicy, string> = {
  auto: "按金额阈值自动判断",
  always: "一律必须",
  skip: "一律跳过",
};

export function isPolicyKey(value: string): value is PolicyKey {
  return (POLICY_KEYS as readonly string[]).includes(value);
}

export function isGatePolicy(value: string): value is GatePolicy {
  return (GATE_POLICIES as readonly string[]).includes(value);
}

export function emptyPolicies(): PolicyConfig {
  return {
    GATE_PR_FINANCE: "auto",
    GATE_PR_CEO: "auto",
    GATE_RFQ: "auto",
    GATE_PAY_CEO: "auto",
    GATE_REIM_COSIGN: "auto",
    GATE_REIM_CEO: "auto",
  };
}
