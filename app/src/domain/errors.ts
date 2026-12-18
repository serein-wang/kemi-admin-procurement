/** 业务拒绝。httpStatus 由 HTTP 适配层原样返回，不把堆栈给客户端。 */
export class DomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly sodViolationCode?: "S1" | "S2" | "S3" | "S4" | "S5";
  /** 给前端的补充字段（如品类与限额不一致的档位与金额），不落库、不含凭据。 */
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    httpStatus = 400,
    sodViolationCode?: "S1" | "S2" | "S3" | "S4" | "S5",
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.sodViolationCode = sodViolationCode;
    this.details = details;
  }
}
