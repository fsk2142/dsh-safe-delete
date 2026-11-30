import { o as Recycler, t as PermanentDeleteRisk } from "./chunks/recycle.js";
//#region src/cleanup.d.ts
/**
 * 尝试获取清理锁。
 *
 * ## 为什么锁里要写 pid
 *
 * 只按文件存在与否判断，会在子进程崩溃后永久卡住；只按 `mtime` 过期判断，
 * 又会误杀一个正在慢慢跑的长任务。两者结合：过期 **且** pid 已死才接管。
 *
 * ## 为什么要 owner token
 *
 * 第一版用 `pid` 判断所有权，结果**锁永远释放不掉**：锁由主进程创建
 * （`pid = 主进程`），而释放发生在 worker 里（`pid = worker`），两个 pid
 * 永不相等，`releaseLock` 的所有权检查必然失败。表现是"第一次清理之后，
 * 后续每次清理都被 `another cleanup holds the lock` 挡住"。
 *
 * 现在锁里带一个随机 `token`：谁创建锁谁拿到 token，创建者把它传给 worker；
 * 释放时比对 token，而不是比对 pid。
 *
 * ## pid 必须是 **worker 的**，不是主进程的（2026-10-30 复审 SD-02）
 *
 * 第一版把 `pid: process.pid` 写进锁 —— 那是**主进程**的 pid。清理实际由
 * spawn 出来的子进程执行，于是 worker 崩溃时出现了最糟的组合：
 *
 * ```
 * worker 崩溃          ← 锁没释放
 * 主进程还活着          ← holderAlive 永远为真
 * → 即使锁过期 10 小时，接管判据 age > stale && !alive 也永不成立
 * ```
 *
 * 结果是"清理永久停摆，直到重启 DSH"。隔离复现证实：写一个
 * `{pid: 活着的调度方, at: 11 分钟前}` 的锁，`eligibleForTakeover` 为 false。
 *
 * 现在分两个阶段写锁：
 *
 * 1. 主进程派发时写 `{ pid: 主进程, token, requestId }` —— 这一小段窗口里
 *    还没有 worker，用主进程 pid 是对的（主进程若死，锁自可接管）；
 * 2. **worker 启动后立刻把 `workerPid` 写进锁**，此后存活判定以它为准。
 *
 * 判据因此变成：`workerPid` 存在 → 看它是否活着；否则看 `pid`。
 *
 * @param stateDir 安全区目录。
 * @param staleMs 多久算过期。
 * @param token 本次要写入锁的 owner token。
 * @param onStale 检测到"过期但持有者已死"时收到原因说明（本轮**不接管**）。
 * @returns 拿到锁返回 true。
 */
declare function tryAcquireLock(stateDir: string, staleMs: number, token: string, onStale?: (reason: string) => void): boolean;
/**
 * 释放清理锁（**只释放自己持有的那把**）。
 *
 * 所有权按 `token` 判断而不是 `pid` —— 锁由主进程创建、由 worker 释放，
 * 两者的 pid 本来就不同。详见 `tryAcquireLock` 的注释。
 *
 * @param stateDir 安全区目录。
 * @param token 创建锁时用的 owner token。
 * @returns 是否真的删掉了锁。
 */
declare function releaseLock(stateDir: string, token: string): boolean;
//#endregion
//#region src/cleanup-run.d.ts
/**
 * 后台回收前的安全闸门结论。
 *
 * ## 为什么 Worker 必须自己判（2026-11-10 复审 D01）
 *
 * `safe_delete` 进回收站前会查 `NoRecycleFiles` / `NukeOnDelete` 与每卷配额，
 * 命中就弹审批。而安全区条目**到期之后**由后台 Worker 送回收站 —— 那条路径
 * 此前**一个检查都没有**。
 *
 * 后果：用户以为"到期后还有系统回收站这层保险"，实际在 `NukeOnDelete=1`
 * 或配额不足的机器上，Worker 会在无人值守的深夜把内容永久删掉。
 * 而 Worker 没有审批通道，唯一正确的动作是**留在安全区**。
 */
export type RecycleGate = {
  kind: 'allow';
} | {
  kind: 'hold';
  reason: string;
};
/**
 * 量一个目录树的真实总字节数。
 *
 * `items/<id>` 的每一项都是一次 rename 的结果，所以子树也要算 —— 目录里
 * 可以嵌套目录。链接不跟随，只计链接自身的大小。
 *
 * @param dir 目录。
 * @param io 可注入的只读文件系统操作（测试用，默认走真实 `node:fs`）。
 * @returns 字节数；任何一层读不到时 `undefined`（调用方按 unknown 处理）。
 */
export declare function measureDirectoryBytes(dir: string, io?: {
  readdirSync: (dir: string) => string[];
  lstatSync: (path: string, options?: {
    throwIfNoEntry?: boolean;
  }) => {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    size: number;
  } | undefined;
}): number | undefined;
/** worker 的执行结果。 */
export interface WorkerResult {
  /** 真正送入系统回收站（或永久丢弃）的条数。 */
  recycled: number;
  /** 回收失败、留在安全区的条数。 */
  skipped: number;
  /**
   * 因为「无法证明可恢复」而整轮跳过的原因（2026-11-10 复审 D01）。
   *
   * 为空表示本轮没有被闸门拦下。有值时 `recycled` 必然是 0，且所有条目
   * 仍在安全区 —— 无人值守的跳过必须留下原因，否则用户只会看到"清理没动"。
   */
  blockedReason?: string;
}
/**
 * worker 启动时的恢复扫描。
 *
 * ## 为什么每轮都做
 *
 * 上一次 worker 可能在聚合中途被杀（用户关 DSH、机器重启、OOM）。
 * 残留的 `batches/<id>/` 里躺着**已经搬出 items/ 的条目内容**，
 * 而索引仍认为它们在 items/ —— 用户会看到条目却恢复不出来。
 *
 * 每轮先扫一遍：
 *   - 内容在 batches/ 里 → **搬回 items/**（回到 untouched 状态）；
 *   - 内容两处都没有 → 从索引移除（内容真的没了，留着只会一直报错）。
 *
 * 选"搬回去"而不是"接着回收"：崩溃说明环境当时有问题，此时把用户内容
 * 原样还回去比替用户继续删除更安全。
 *
 * @param stateDir 安全区目录。
 * @returns 恢复了多少个批次。
 */
export declare function recoverResidualBatches(stateDir: string): Promise<number>;
/**
 * 在 worker 里执行一轮清理。
 *
 * @param stateDir 安全区目录。
 * @param limit 本轮最多处理多少条。
 * @param recycler 回收实现；省略时走真实系统回收站。**测试必须注入**，
 *   否则会真的往回收站扔东西。
 * @param now 当前时间；省略用 `Date.now()`。测试注入可控时钟。
 * @param mode 选中哪些条目：`expired`（只清过期）或 `all`（清空安全区）。
 *   见下方"为什么必须显式区分"。
 * @param gate 安全闸门的检测方向；省略时读真实注册表。**测试必须注入**，
 *   否则会在测试机上真的读注册表、并因 `NukeOnDelete` 等真实配置而拒绝回收。
 * @returns 统计。
 */
export declare function pruneNowForWorker(stateDir: string, limit: number, recycler?: Recycler, now?: () => number, mode?: 'expired' | 'all', gate?: {
  detectPermanentDeleteRisk?: () => PermanentDeleteRisk;
  assessQuota?: (bytes: number) => {
    status: 'within' | 'over' | 'unknown';
    reason?: string;
  };
}): Promise<WorkerResult>;
//#endregion
export { releaseLock as releaseCleanupLock, tryAcquireLock };