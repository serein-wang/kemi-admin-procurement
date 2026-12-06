/**
 * 应用内泳道。OIDC 不提供这些角色（docs/01、docs/08）。
 * `audit` 是只读审计角色：只看单据流转，不参与审批或办理；审计页也只对 audit / admin / settings 开放。
 */
export const ROLES = ["applicant", "dept", "admin", "finance", "ceo", "cashier", "settings", "audit"] as const;

export type Role = (typeof ROLES)[number];

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/**
 * 仓库管理员：可维护仓库主数据、办理低值入库、领用与归还。
 * 其余登录用户（申请人、部门、财务、总经理、出纳）对仓库只读，可查全部库存与领用记录。
 */
export const WAREHOUSE_MANAGER_ROLES = ["admin", "settings"] as const;

export function canManageWarehouse(roles: readonly Role[] | undefined | null): boolean {
  if (!roles) return false;
  return roles.some((role) => (WAREHOUSE_MANAGER_ROLES as readonly string[]).includes(role));
}
