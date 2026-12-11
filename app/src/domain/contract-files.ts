import { DomainError } from "./errors.js";

/** 合同附件上限。与页面文案保持一致。 */
export const MAX_CONTRACT_FILES = 3;
export const MAX_CONTRACT_BYTES = 5 * 1024 * 1024;

export const CONTRACT_MIMES = ["application/pdf", "image/png", "image/jpeg"] as const;
export type ContractMime = (typeof CONTRACT_MIMES)[number];

export interface DecodedContractFile {
  mime: ContractMime;
  name: string;
  bytes: Buffer;
}

const MIME_SET = new Set<string>(CONTRACT_MIMES);
const DATA_PREFIX = "data:";
const BASE64_MARK = ";base64,";
const MAX_DATA_URL_CHARS =
  "data:application/pdf;base64,".length + 4 * Math.ceil(MAX_CONTRACT_BYTES / 3);

/**
 * 把合同附件的 data URL 解成字节。
 * 只接受 PDF / PNG / JPEG，并核对文件头。拒绝 SVG、HTML 与其它类型。
 */
export function decodeContractFiles(raw: unknown): DecodedContractFile[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件格式不正确", 422);
  }
  if (raw.length > MAX_CONTRACT_FILES) {
    throw new DomainError("INVALID_ATTACHMENT", `合同附件最多 ${MAX_CONTRACT_FILES} 个`, 422);
  }
  return raw.map((item) => decodeOne(item));
}

function decodeOne(item: unknown): DecodedContractFile {
  const record = item && typeof item === "object" && !Array.isArray(item)
    ? item as { name?: unknown; dataUrl?: unknown }
    : null;
  if (!record || typeof record.dataUrl !== "string") {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件要上传文件本身（PDF / 图片）", 422);
  }
  const dataUrl = record.dataUrl.trim();
  if (dataUrl.length > MAX_DATA_URL_CHARS) {
    throw new DomainError("INVALID_ATTACHMENT", "单个合同附件不能超过 5MB", 422);
  }
  if (!dataUrl.startsWith(DATA_PREFIX)) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件仅支持 PDF、PNG、JPEG", 422);
  }
  const markAt = dataUrl.indexOf(BASE64_MARK);
  if (markAt <= DATA_PREFIX.length || markAt > 64) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件仅支持 PDF、PNG、JPEG", 422);
  }
  const mime = dataUrl.slice(DATA_PREFIX.length, markAt).toLowerCase();
  if (!MIME_SET.has(mime)) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件仅支持 PDF、PNG、JPEG", 422);
  }
  const payload = dataUrl.slice(markAt + BASE64_MARK.length).replace(/[\r\n\t ]/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件的 data URL 不是合法的 base64", 422);
  }
  if (payload.length > 4 * Math.ceil(MAX_CONTRACT_BYTES / 3)) {
    throw new DomainError("INVALID_ATTACHMENT", "单个合同附件不能超过 5MB", 422);
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length < 8 || bytes.length > MAX_CONTRACT_BYTES) {
    throw new DomainError("INVALID_ATTACHMENT", "单个合同附件不能超过 5MB", 422);
  }
  const fileMime = mime as ContractMime;
  if (!matchesMagic(fileMime, bytes)) {
    throw new DomainError("INVALID_ATTACHMENT", "合同附件内容与类型不符", 422);
  }
  return { mime: fileMime, name: cleanName(record.name), bytes };
}

function cleanName(raw: unknown): string {
  const source = typeof raw === "string" ? raw : "";
  const cleaned = source
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[<>"'`\\/]/g, "")
    .trim()
    .slice(0, 80);
  return cleaned || "合同附件";
}

function matchesMagic(mime: ContractMime, bytes: Buffer): boolean {
  if (mime === "application/pdf") {
    return (
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    );
  }
  if (mime === "image/png") {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
