//#region src/audit.d.ts
/**
 * 审计日志：把每次拦截、授权、删除、取回、清理都记下来。
 *
 * 为什么需要它：`safe_zone_list` 只回答"安全区里现在有什么"，回答不了
 * "昨天谁删了什么、当时为什么被拦"。出了问题要事后追查时，只有这份流水账能给答案。
 *
 * 格式：JSONL（一行一条），追加写。写入与有界轮转共用一把跨进程锁；
 * 读侧按行容错，并在返回前统一脱敏。
 */
/** 事件类型。 */
export type AuditEvent = 'delete' | 'restore' | 'prune' | 'block-shell' | 'block-write' | 'ask' | 'deny';
/** 一条审计记录。 */
export interface AuditRecord {
  at: string;
  event: AuditEvent;
  /** 相关路径。 */
  target?: string;
  /** 工具名。 */
  tool?: string;
  /** 补充说明（安全区 id、分类、原因等）。 */
  detail?: string;
}
/** 日志文件路径。 */
export declare function journalPath(stateDir: string): string;
/**
 * 追加一条审计记录。
 *
 * 刻意不抛错：审计写失败不该让一次删除失败 —— 那会让"记录"变成"功能"。
 */
export declare function appendAudit(stateDir: string, record: Omit<AuditRecord, 'at'> & {
  at?: string;
}): void;
/**
 * 追加一批审计记录：**一次文件操作写多行**。
 *
 * ## 为什么需要它
 *
 * 批量删除 1000 个文件时，`appendAudit` 逐条调用要 728 ms —— 占总耗时的一半以上，
 * 比实际移动（347 ms）还贵。原因是单条实现为了处理「上次写入留下半行」这个边界，
 * 每条都做 `existsSync + statSync + openSync + readSync + closeSync + appendFileSync`
 * 六次系统调用。
 *
 * 那个边界**每批只需要检查一次**：批量内部不会产生半行。所以这里先修一次，再把
 * 所有行拼成一个字符串一次写入。
 *
 * ## 与单条版本的关系
 *
 * 输出格式完全一致（每行一个 JSON）。`appendAudit` 仍保留，用于零散的单条写入
 * （拦截、取回、清理等，一次只有一条）。
 *
 * @param stateDir 安全区目录。
 * @param records 要写入的记录（可含 `at`，否则用当前时间）。
 */
export declare function appendAuditBatch(stateDir: string, records: Array<Omit<AuditRecord, 'at'> & {
  at?: string;
}>): void;
/**
 * 读取最近的审计记录。
 *
 * ## 为什么从文件尾部读（2026-11-05 复审 A08）
 *
 * 旧实现 `readFileSync` 整份 `journal.jsonl` 再逐行 `JSON.parse`，最后取尾 N 条。
 * 于是读 20 条的 CPU、峰值内存与读取字节数都随**历史总条目**增长 ——
 * 实测 80,000 行 / 14 MB 时全量读 + 解析约 513 ms（Python 基准，同阶），
 * 而尾部 16 KB 的 I/O 约 0.14 ms。
 *
 * 审计日志只增不减，这个成本会一直涨。现在按块从末尾往前读，凑够 N 条完整行
 * 就停，只解析这些行。
 *
 * ## 必须**先拼字节、后解码**（2026-11-05 第二轮复审 R03）
 *
 * 第一版每读一块就 `toString('utf8')` 再拼字符串。块边界落在中文/emoji 的
 * 多字节序列中间时，两半各自解码都会得到 U+FFFD：块 A 的末尾缺续字节，
 * 块 B 的开头多出续字节，拼接处于是变成 `\uFFFD\uFFFD`。
 *
 * 而这不是"读不到"，是**静默改写了路径**：`JSON.parse` 照常成功（U+FFFD 是
 * 合法字符），审计里的 `C:/工作区/报告.txt` 变成 `C:/工��区/报告.txt`。
 * 实测 900 行中文记录、`wanted` 大到读两个块时，有 2 条记录被这样破坏。
 *
 * 现在累积 `Buffer`，用 `Buffer.concat` 拼好之后**只解码一次** —— 边界落在
 * 字符中间也无所谓，因为解码器看到的是连续字节。
 *
 * ## 边界
 *
 * - 半行（进程在写一半时被杀）：末尾的半行解析失败被跳过，不影响更早的完整行；
 * - 单行超过块大小：块会继续放大，直到能容下一整行；
 * - 空文件 / 文件不存在：返回空数组；
 * - `limit <= 0`：返回空数组（不再走 `slice(-0)` 那种隐式语义）。
 *
 * @param stateDir 安全区目录。
 * @param limit 最多返回多少条（最新的在前）。
 */
export declare function readAudit(stateDir: string, limit?: number): AuditRecord[];
//#endregion