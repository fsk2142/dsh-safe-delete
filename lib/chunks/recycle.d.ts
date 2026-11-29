import { t as BoundedMeasure } from "./types.js";
//#region src/recycle.d.ts
/** 移入回收站的结果。 */
type RecycleOutcome = {
  ok: true;
} | {
  ok: false;
  reason: string;
  unsupported?: boolean;
};
/**
 * 批量移入回收站的结果。
 *
 * 与单条版本的区别是带 `recycled` 计数：一批里可能部分成功，调用方要能
 * 说清「几个进去了、几个没进去」，而不是笼统报失败。
 */
type RecycleManyOutcome = {
  ok: true;
  recycled: number;
  /** 部分失败时的逐条错误（成功的不受影响）。 */
  failed?: string[];
  /**
   * 失败条目的**原始路径**。
   *
   * 与 `failed` 分开：后者是给人看的描述，这里是给调用方做**精确比对**的。
   * 曾经让调用方从 `failed` 里 `split(' : ')[0]` 反推路径 —— 那是在用
   * 字符串拼结构化数据，路径里一旦含分隔符就会截断。
   */
  failedPaths?: string[];
  /**
   * 确实已移入回收站的原始路径。
   *
   * ## 为什么必须单独给（2026-11-05 复审 A05）
   *
   * 只知道「哪些失败了」不够：`SHFileOperationW` 允许**部分完成**
   * （返回非零或 `fAnyOperationsAborted` 时，前面几条可能已经移走）。
   * 调用方拿到 `ok:false` 就整批回落到安全区，于是已经进回收站的路径
   * 会报 "not found"，用户看到「回落安全区」而实际一部分在回收站。
   *
   * 有了这份清单，调用方可以对**每条**路径说清去向。
   */
  succeededPaths?: string[];
} | {
  ok: false;
  reason: string;
  recycled: number;
  unsupported?: boolean;
  /**
   * 这次调用**根本没有碰 shell**（熔断短路 / 平台不支持）。
   *
   * ## 为什么必须与 UNKNOWN 分开（2026-11-18 用户事故）
   *
   * 「shell 跑过了、但没回报这条路径的去向」是真 unknown：文件可能在
   * 回收站里，也可能还在原地。而「熔断短路」是**确定没做** —— 一个字节
   * 都没动过。把后者也叫 unknown，用户就会去查容量、权限、junction，
   * 全是无关的地方。
   */
  notAttempted?: boolean;
  /** 具体是因为熔断短路（不是平台不支持）。 */
  skippedByBreaker?: boolean;
  /** 即使总体上失败，也可能有个别条目真的移走了 —— 逐条给出来。 */
  succeededPaths?: string[];
  failedPaths?: string[];
  /** 逐条失败原因（人类可读，只用于展示）。 */
  failed?: string[];
};
/**
 * 可替换的回收站实现。
 *
 * 为什么允许注入：真实实现要起 PowerShell / osascript 子进程，一次几百毫秒到几秒。
 * 测试里跑真实回收站既慢又会污染系统回收站，所以 `store` 接受一个替身。
 * 生产路径永远用 `moveToSystemRecycleBin`。
 */
type Recycler = (absPath: string) => RecycleOutcome;
/**
 * 判断当前平台是否支持**单条目**移入回收站。
 *
 * Windows/macOS/Linux 的单条目实现均可用；批量 `recycleManyToSystemBin`
 * 目前只在 Windows 实现，调用方不能把这个结果当成批量能力。
 *
 * @returns 单条目回收受支持时返回 `true`。
 */
declare function canRecycle(): boolean;
/**
 * 尝试开始一次回收调用。
 *
 * 冷却期内全部拒绝；半开窗口内只有第一个调用能拿到探针，其余立即短路。
 * 未跳闸时不需要探针，因为并发是正常行为。
 */
declare function tryBeginRecycleProbe(now?: number): boolean;
/** 释放半开探针；成功/失败记录负责复位或重新跳闸。 */
declare function endRecycleProbe(): void;
/**
 * 回收站是否已被熔断（冷却期内）。
 *
 * ## 半开（2026-11-18）
 *
 * 冷却期结束后返回 `false` —— 放行一次试探。试探成功就复位，失败则
 * `recordRecycleFailure` 重新记录跳闸时刻，冷却重新开始。
 *
 * @param now 判定时刻（测试注入）。
 * @returns 冷却期内返回 `true`。
 */
declare function recycleIsTripped(now?: number): boolean;
/**
 * 熔断冷却窗口（毫秒）。
 *
 * @returns 冷却时长。
 */
declare function recycleBreakerCooldownMs(): number;
/**
 * 重置熔断状态（测试用，或用户在状态命令里主动重试时）。
 */
declare function resetRecycleBreaker(): void;
/**
 * 当前连续失败次数（测试与状态展示用）。
 *
 * @returns 连续失败计数。
 */
declare function recycleFailureCount(): number;
/**
 * 熔断阈值（测试用，避免在测试里硬编码 3）。
 *
 * @returns 连续失败达到多少会跳闸。
 */
declare function recycleBreakerThreshold(): number;
/**
 * 记录一次失败的回收尝试。
 *
 * 抽成函数是为了让**跳闸路径本身**可以被测试直接驱动：真实失败需要 shell 出问题，
 * 测试无法可靠制造那种环境。生产代码也走这里，所以测的不是影子逻辑。
 *
 * ## 每次失败都刷新跳闸时刻（2026-11-18 半开）
 *
 * 让试探失败也重新开始冷却 —— 否则半开退化成"每 30 秒猛打一批"。
 *
 * @returns 记录之后的连续失败次数。
 */
declare function recordRecycleFailure(now?: number): number;
/**
 * 记录一次成功：把计数与跳闸时刻一起归零。
 *
 * ## 为什么成功必须复位（2026-11-18）
 *
 * 旧实现只在 `moveToSystemRecycleBin` 的 `ok` 分支里写 `consecutiveFailures = 0`，
 * 而批量路径（`recycleManyToSystemBin`）的成功分支写的是同一个变量 —— 两处
 * 各写一次，任何一处漏掉都会让熔断粘住。现在收敛成一个函数。
 */
declare function recordRecycleSuccess(): void;
/**
 * 把一个路径移入系统回收站。
 *
 * @param absPath 要移入的绝对路径（文件或目录）。
 * @returns 结果；失败时带原因，调用方**不可**据此永久删除。
 */
declare function moveToSystemRecycleBin(absPath: string): RecycleOutcome;
/**
 * 生成「一次处理多个路径」的 PowerShell 脚本。
 *
 * ## 为什么不聚合进一个暂存目录（2026-11-04 实测否决）
 *
 * 把 N 个目标 rename 进 `recycle-batch/<id>/items/` 再交给回收站，回收站里
 * 只会出现**一个叫 `items` 的文件夹**，原位置记录为那个内部路径 —— 用户点还原，
 * 文件回到他从没选过的地方，而那里还可能被清理任务删掉。
 *
 * 直接对**真实路径**逐条调用，回收站就按原样记录原位置，还原回到删除的地方。
 *
 * ## 为什么一个进程
 *
 * 每条一次 `powershell.exe` 是 200–500ms 的进程启动开销；实测一个进程内循环
 * 处理 21 个条目共 3.4 秒（约 162ms/项）。1000 个文件因此是分钟级而不是小时级。
 *
 * @param absPaths 真实绝对路径。
 * @returns PowerShell 脚本正文。
 */
declare function buildRecycleManyScript(): string;
/**
 * 解析批量脚本的输出。
 *
 * 找不到可解析的 JSON 对象时按**失败**处理：脚本崩溃不该被当成成功。
 *
 * @param stdout 脚本标准输出。
 * @returns 成功数、失败数与逐条路径（结构化，不需要再解析字符串）。
 */
declare function parseRecycleManyOutput(stdout: string): {
  ok: number;
  fail: number;
  errors: string[];
  /** 失败条目的**原始路径**（供调用方精确比对，不需要再解析字符串）。 */
  failedPaths: string[];
  /** 确实已移走的**原始路径**（部分成功时用来区分去向）。 */
  succeededPaths: string[];
  /**
   * 汇总数字与逐条清单对不上时为 `true`。
   *
   * 典型形态：脚本声称 `ok=5`，却只给出 1 条 `moved`、0 条错误。那说明脚本
   * 或协议坏了，调用方不能假装成功 —— 一个"看起来成功"的错误计数会写进审计。
   */
  inconsistent: boolean;
};
/**
 * 把多个真实路径一次性交给系统回收站。
 *
 * @param absPaths 真实绝对路径（不聚合、不改名）。
 * @returns 结果；`recycled` 为真正送进回收站的条数。
 */
declare function recycleManyToSystemBin(absPaths: readonly string[]): Promise<RecycleManyOutcome>;
/**
 * 「删除会被系统永久执行」的三种状态。
 *
 * ## 为什么不是一个布尔（2026-11-05 第二轮复审 R02）
 *
 * 旧实现只有一个 `risky: boolean`，于是把三种不同的情况压成了两种：
 *
 * | 事实 | 旧值 | 正确语义 |
 * |---|---|---|
 * | 读到策略，值为 1 | risky | **risky** |
 * | 读到策略，值为 0 / 未设置 | safe | **safe** |
 * | 读注册表抛错 / 值解析不了 | safe | **unknown** ← 错的 |
 *
 * `risky: false` 的下游动作是「不问，直接进回收站」。把「无法确认」也报成
 * false，等于保护性检查**只是停止保护** —— 不抛错、不打日志，正是本插件
 * 反复被咬的那种静默失效。
 */
type RiskStatus = 'risky' | 'safe' | 'unknown';
type PermanentDeleteRisk = {
  /** 三态判定。`unknown` 必须按风险处理（ask / never 下拒绝）。 */
  status: RiskStatus;
  /**
   * 兼容字段：`status === 'risky'`。
   *
   * 保留它是因为调用点很多，且**只有确定 risky 才该当成确定永久删除**；
   * `unknown` 在 `risky` 上仍是 false，别把它读成「安全」—— 判 `status`。
   */
  risky: boolean;
  reason?: string;
};
/**
 * 一次 `reg` 调用的结果。
 *
 * 用「退出码 + 输出」而不是异常，是因为**异常里没有可判定的语义**：
 * `execFileSync` 抛出的东西对不同失败原因长得一样，调用方只能猜。
 */
type RegQueryOutcome = {
  status: number | null;
  stdout?: string;
  stderr?: string;
  /** 进程根本没起来（ENOENT / EACCES / 被策略拦截）。 */
  spawnError?: string;
};
/**
 * 执行一次 `reg query`。`name` 省略表示查询整个键。
 *
 * 抽成参数是为了让测试能在**不碰真实注册表**的前提下构造
 * 「访问被拒绝」「起不来」「输出异常」—— 这三种在这台机器上构造不出来。
 */
type RegQueryRunner = (key: string, name?: string) => RegQueryOutcome;
/**
 * 读注册表值的结果（三态）。
 *
 * ## 为什么不能是 `string | undefined`（2026-11-05 第三轮复审 R01）
 *
 * `undefined` 同时承担了两个相反的语义：
 *
 * | 事实 | 该字段的旧值 | 下游结论 |
 * |---|---|---|
 * | 值确实不存在 | `undefined` | safe（对） |
 * | 访问被拒绝 | `undefined` | safe（**错**） |
 * | `reg.exe` 起不来 | `undefined` | safe（**错**） |
 * | 查询失败 / 输出解析不了 | `undefined` | safe（**错**） |
 *
 * 而 `safe` 的下游动作是「不问、直接进回收站」，那一步可能是永久删除。
 * 所以结果类型必须**能把"不存在"和"读不到"分开**。
 */
type RegistryReadResult = {
  kind: 'value';
  value: string;
} | {
  kind: 'missing';
} | {
  kind: 'error';
  reason: string;
};
/** 读取注册表值的替身（测试注入）。 */
type RegistryRead = (key: string, name: string) => RegistryReadResult;
/**
 * `detectPermanentDeleteRisk` 接受的读取函数。
 *
 * 允许直接返回字符串是给**测试**用的便利写法：`() => '1'` 明确表达
 * "读到了 1"。注意它**没有** `undefined` 这一档 —— 想表达"值不存在"必须写
 * `{ kind: 'missing' }`，这样"读不到"就没法被悄悄写成"不存在"。
 */
type RegistryReader = (key: string, name: string) => RegistryReadResult | string;
/**
 * 造一个三态注册表读取器。
 *
 * ## 判据：同语言的控制探针（第三轮复审 R01）
 *
 * "值不存在"与"访问被拒绝"的**消息不同**，而两台机器只是语言不同。
 * 所以这里不比对绝对文本，而是比对**相对差异**：
 *
 * 1. 正值控制 `reg query HKCU\Software` 必须成功 —— 否则这台机器上
 *    `reg` 本身就不可信，一切结论都得是 `unknown`；
 * 2. 负值控制 `reg query HKCU\Software /v <不存在的值>` 取得本机
 *    "找不到"这条消息；
 * 3. 目标查询的消息与负值控制**逐字相同** → 确认不存在；否则 → 读失败。
 *
 * 控制探针只在失败路径跑，正常路径没有额外成本；负值控制的结果会被记住。
 *
 * @param run `reg` 执行器（测试注入）。
 * @returns 读取器。
 */
declare function createRegReader(run?: RegQueryRunner): RegistryRead;
/**
 * 检测「删除会被系统永久执行」的策略。
 *
 * ## 两个独立的开关（2026-11-05 第四轮自检）
 *
 * 有两处会让删除绕过回收站，必须都查：
 *
 * | 开关 | 范围 | 键 |
 * |---|---|---|
 * | `NoRecycleFiles` | 全局 | `Policies\Explorer` |
 * | `NukeOnDelete` | **每卷** | `BitBucket\Volume\{GUID}` |
 *
 * 只看全局那一条会漏掉"全局正常、只有系统盘被设成清空"的配置 —— 而那正是
 * 想彻底删干净的人会设的。
 *
 * ## 读失败 ≠ 确认安全（2026-11-05 第二轮复审 R02）
 *
 * 旧实现 catch 之后返回 `{ risky: false }` 并在注释里写「不能因为一次读注册表
 * 失败就拦住所有删除」。那条件本身没错，错在**结论**：读失败说明的是「不知道」，
 * 不是「没有这条策略」。把未知当安全，等于在受限账户 / 策略被拦 / 非标准卷上
 * 静默关掉这层保护。
 *
 * 现在分三态。`unknown` 的处置交给调用方：
 * 回收站模式下 ask，`never` 下拒绝（见 `decideHookRisk` 与 `deletePath`）。
 *
 * @param options.platform 平台（测试注入，默认 `process.platform`）。
 * @param options.readRegistry 注册表读取替身。
 * @param options.listVolumeKeys 列卷替身（与 `assessQuota` 同名同义）。
 * @returns 三态判定。`status === 'risky'` 时调用方必须先问人。
 */
declare function detectPermanentDeleteRisk(options?: {
  platform?: NodeJS.Platform;
  readRegistry?: RegistryReader;
  listVolumeKeys?: () => string[];
}): PermanentDeleteRisk;
/**
 * 造一个惰性、带 TTL 的永久删除风险读取器。
 *
 * ## 为什么不再在 apply 时同步读（2026-11-25 复审）
 *
 * 默认部署走安全区，根本不使用回收站策略；旧实现仍在启动时同步跑两次
 * `reg.exe`，本机实测 221–314ms。策略还会在运行期被组策略修改，因此
 * 既不能启动时白读，也不能永久缓存第一次结论。
 *
 * 现在：第一次回收站决策才读，60 秒内复用，过期重读。读取抛错时保守
 * 返回 `unknown`，与 `detectPermanentDeleteRisk` 的三态契约一致。
 */
declare function createPermanentDeleteRiskProvider(options?: {
  detect?: () => PermanentDeleteRisk;
  now?: () => number;
  ttlMs?: number;
}): () => PermanentDeleteRisk;
/**
 * 清空配额缓存。
 *
 * 测试用它做隔离；**生产路径也应该在"高风险删除前"调用它** —— 用户在
 * DSH 运行期间改了回收站容量之后，下一次删除不能还按旧结论走。
 */
declare function resetQuotaCache(): void;
/**
 * 「本机最小的回收站每卷上限」的读取结果。
 *
 * ## 为什么不是一个 `number | null`（2026-11-05 第三轮复审 R02）
 *
 * `null` 表示"读不到"，但它和"只读到了一部分卷"共用了同一个位置 ——
 * 后者在旧实现里被当成**数字**返回：取成功卷中的最小值，然后当成所有卷的上界。
 *
 * | 卷 | 真实上限 | 查询 |
 * |---|---|---|
 * | C | 10 GB | 成功 |
 * | D | 500 MB | 失败 |
 *
 * 结论变成"上界 10 GB"，而 D 盘上的 1 GB 文件其实会被 Windows 永久删除。
 * "成功卷中的最小值"只有在**所有卷都读取成功**时才是全局保守下界。
 */
type QuotaLimit = {
  kind: 'known';
  bytes: number;
} | {
  kind: 'unknown';
  reason: string;
};
/**
 * 单个文件的配额判定结果（三态）。
 *
 * ## 为什么要三态（2026-11-05 第二轮复审 R01/R02）
 *
 * 旧实现返回 `string | undefined`，`undefined` 同时表示「文件没超」和
 * 「上限读不到」——两者的安全含义完全相反：
 *
 *   - 没超 → 可以静默进回收站；
 *   - 上限读不到 → **不知道**会不会被永久删除。
 *
 * 同一份语义压缩让上层无法正确措辞，也无法正确决策。现在分开。
 */
type QuotaAssessment = {
  status: 'over';
  reason: string;
} | {
  status: 'within';
} | {
  status: 'unknown';
  reason: string;
};
/**
 * 评估一个目标相对回收站上限的风险。
 *
 * ## `sizeIsLowerBound`（R01）
 *
 * 回收站模式跳过目录的递归统计，只量顶层（`shallowBytes`）。那是一个**下界**：
 * 嵌套深处的 20 GB 文件不会体现在里面。所以：
 *
 * - 下界已经超过上限 → 确定 over（实际只会更大）；
 * - 下界没超、但真实大小未知 → **unknown**，按风险处理；
 * - 只有能确认完整大小（单文件、或安全区模式的递归统计）才给 within。
 *
 * 这条把「目录只量顶层」从**静默漏检**变成**显式不确定**：前者不会有人发现，
 * 后者会走审批。
 *
 * @param sizeBytes 已知大小（字节）。
 * @param options.sizeIsLowerBound 该大小只是下界（目录内容未完整统计）。
 * @param options.platform 平台（测试注入）。
 * @param options.readCapacityMb 卷容量读取替身。
 * @param options.listVolumeKeys 列卷替身。
 * @returns 三态判定。
 */
declare function assessQuota(sizeBytes: number, options?: {
  platform?: NodeJS.Platform;
  readCapacityMb?: (volumeKey: string) => number | undefined;
  listVolumeKeys?: () => string[];
  sizeIsLowerBound?: boolean;
  /**
   * 当下界不足以判定时，做一次**有界早退枚举**来拿到确定结论。
   *
   * 只在 `sizeIsLowerBound === true` 且上限已读到时才会被调用。不传就保持
   * 原有行为（返回 `unknown`，走审批）。
   *
   * 为什么要有它：`never` 策略下 `unknown` 等于拒绝，而目录的下界判定
   * 永远是 `unknown` —— 244.8 MB 的目录对 48.5 GB 的回收站也删不掉。
   */
  measureBounded?: (limitBytes: number) => BoundedMeasure;
}): QuotaAssessment;
/**
 * 兼容包装：超过上限**或无法判定**时返回一句说明，确定没超时返回 `undefined`。
 *
 * 调用方若需要区分「超了」与「不知道」（措辞、审计），用 `assessQuota`。
 *
 * @param sizeBytes 目标大小。
 * @param options 注入点（测试用）。
 * @returns 风险说明；确定没风险时 `undefined`。
 */
declare function detectQuotaRisk(sizeBytes: number, options?: {
  platform?: NodeJS.Platform;
  readCapacityMb?: (volumeKey: string) => number | undefined;
  listVolumeKeys?: () => string[];
  sizeIsLowerBound?: boolean;
}): string | undefined;
//#endregion
export { resetQuotaCache as A, recordRecycleFailure as C, recycleFailureCount as D, recycleBreakerThreshold as E, tryBeginRecycleProbe as M, recycleIsTripped as O, parseRecycleManyOutput as S, recycleBreakerCooldownMs as T, createRegReader as _, RecycleOutcome as a, endRecycleProbe as b, RegQueryRunner as c, RegistryReader as d, RiskStatus as f, createPermanentDeleteRiskProvider as g, canRecycle as h, RecycleManyOutcome as i, resetRecycleBreaker as j, recycleManyToSystemBin as k, RegistryRead as l, buildRecycleManyScript as m, QuotaAssessment as n, Recycler as o, assessQuota as p, QuotaLimit as r, RegQueryOutcome as s, PermanentDeleteRisk as t, RegistryReadResult as u, detectPermanentDeleteRisk as v, recordRecycleSuccess as w, moveToSystemRecycleBin as x, detectQuotaRisk as y };