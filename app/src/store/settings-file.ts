import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DomainError } from "../domain/errors.js";
import { parseAmount } from "../domain/money.js";
import {
  emptyPolicies,
  isGatePolicy,
  isPolicyKey,
  POLICY_KEYS,
  type PolicyConfig,
  type PolicyKey,
} from "../domain/policies.js";
import {
  THRESHOLD_KEYS,
  type ThresholdConfig,
  type ThresholdKey,
} from "../domain/thresholds.js";

/**
 * 设置管理员保存的审批规则落在本机 JSON 文件里，重启后仍生效。
 *
 * 文件格式（v2）：
 * { "thresholds": { "THR_CNY_PAY": "30000.00" }, "policies": { "GATE_PR_FINANCE": "always" } }
 *
 * v1 是扁平的 { "THR_CNY_PAY": "30000.00" }，仍可读，按阈值处理。
 * 只存非空值；金额留空表示未配置，回落到 .env。
 * 文件损坏、金额非法或开关取值非法时直接报错，不静默吞掉，避免带着错规则跑审批。
 */

export type ThresholdOverrides = Partial<Record<ThresholdKey, string>>;
export type PolicyOverrides = Partial<Record<PolicyKey, PolicyConfig[PolicyKey]>>;

export interface SettingsOverrides {
  thresholds: ThresholdOverrides;
  policies: PolicyOverrides;
}

export interface SettingsState {
  thresholds: ThresholdConfig;
  policies: PolicyConfig;
}

function invalid(path: string, detail: string): DomainError {
  return new DomainError("SETTINGS_FILE_INVALID", `设置文件 ${path} ${detail}`, 500);
}

function readThresholdOverrides(path: string, source: Record<string, unknown>): ThresholdOverrides {
  const overrides: ThresholdOverrides = {};
  for (const key of THRESHOLD_KEYS) {
    const raw = source[key];
    if (raw == null) continue;
    const text = String(raw).trim();
    if (!text) continue;
    try {
      parseAmount(text);
    } catch {
      throw invalid(path, `里的 ${key} 不是合法金额`);
    }
    overrides[key] = text;
  }
  return overrides;
}

function readPolicyOverrides(path: string, source: Record<string, unknown>): PolicyOverrides {
  const overrides: PolicyOverrides = {};
  for (const key of POLICY_KEYS) {
    const raw = source[key];
    if (raw == null) continue;
    const text = String(raw).trim();
    if (!text) continue;
    if (!isGatePolicy(text)) {
      throw invalid(path, `里的 ${key} 只能是 auto / always / skip`);
    }
    overrides[key] = text;
  }
  return overrides;
}

/** 读设置文件。v1 扁平格式当阈值处理，未知 key 忽略。 */
export function readSettingsState(path: string): SettingsOverrides {
  if (!existsSync(path)) return { thresholds: {}, policies: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw invalid(path, "不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(path, "顶层必须是对象");
  }
  const root = parsed as Record<string, unknown>;
  const nested = root.thresholds != null || root.policies != null;
  if (!nested) {
    return { thresholds: readThresholdOverrides(path, root), policies: {} };
  }
  const thresholds = root.thresholds;
  const policies = root.policies;
  if (thresholds != null && (typeof thresholds !== "object" || Array.isArray(thresholds))) {
    throw invalid(path, "里的 thresholds 必须是对象");
  }
  if (policies != null && (typeof policies !== "object" || Array.isArray(policies))) {
    throw invalid(path, "里的 policies 必须是对象");
  }
  return {
    thresholds: readThresholdOverrides(path, (thresholds as Record<string, unknown>) ?? {}),
    policies: readPolicyOverrides(path, (policies as Record<string, unknown>) ?? {}),
  };
}

/** 兼容旧调用：只取阈值部分。 */
export function readSettingsFile(path: string): ThresholdOverrides {
  return readSettingsState(path).thresholds;
}

/** 先写临时文件再改名，避免写一半留下坏文件。 */
export function writeSettingsState(path: string, state: SettingsState): void {
  const payload: { thresholds: Record<string, string>; policies: Record<string, string> } = {
    thresholds: {},
    policies: {},
  };
  for (const key of THRESHOLD_KEYS) {
    const value = state.thresholds[key];
    if (value != null) payload.thresholds[key] = value;
  }
  for (const key of POLICY_KEYS) {
    // auto 是默认行为，不落盘，删掉文件里的旧开关后即回到自动。
    const value = state.policies[key];
    if (value && value !== "auto") payload.policies[key] = value;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

/** 兼容旧调用：只写阈值，开关按默认 auto 落盘。 */
export function writeSettingsFile(path: string, config: ThresholdConfig): void {
  writeSettingsState(path, { thresholds: config, policies: emptyPolicies() });
}

export function mergeThresholds(
  base: ThresholdConfig,
  overrides: ThresholdOverrides,
): ThresholdConfig {
  return { ...base, ...overrides };
}

export function mergePolicies(base: PolicyConfig, overrides: PolicyOverrides): PolicyConfig {
  return { ...base, ...overrides };
}
