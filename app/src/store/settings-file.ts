import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DomainError } from "../domain/errors.js";
import { parseAmount } from "../domain/money.js";
import {
  THRESHOLD_KEYS,
  type ThresholdConfig,
  type ThresholdKey,
} from "../domain/thresholds.js";

/**
 * 设置管理员保存的阈值落在本机 JSON 文件里，重启后仍生效。
 * 文件只存非空值；空值表示未配置，回落到 .env。
 * 文件损坏或金额非法时直接报错，不静默吞掉，避免带着错数字跑审批。
 */

export type ThresholdOverrides = Partial<Record<ThresholdKey, string>>;

function invalid(path: string, detail: string): DomainError {
  return new DomainError("SETTINGS_FILE_INVALID", `设置文件 ${path} ${detail}`, 500);
}

export function readSettingsFile(path: string): ThresholdOverrides {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw invalid(path, "不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(path, "顶层必须是对象");
  }
  const source = parsed as Record<string, unknown>;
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

/** 先写临时文件再改名，避免写一半留下坏文件。 */
export function writeSettingsFile(path: string, config: ThresholdConfig): void {
  const payload: Record<string, string> = {};
  for (const key of THRESHOLD_KEYS) {
    const value = config[key];
    if (value != null) payload[key] = value;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function mergeThresholds(
  base: ThresholdConfig,
  overrides: ThresholdOverrides,
): ThresholdConfig {
  return { ...base, ...overrides };
}
