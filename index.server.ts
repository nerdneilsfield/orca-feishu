import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCardBuilders } from "./server/cards";
import { createFeishuChannel } from "./server/channel";
import { targetKey } from "./server/contracts";
import type { BridgeConfig, CardBuilders, FeishuChannel, OrcaPort, ShellPort, Store } from "./server/contracts";
import { idHint, logError, logInfo } from "./server/log";
import { registerNotifications } from "./server/notifications";
import { createOrcaPort } from "./server/orca";
import { createSession } from "./server/session";
import { createShellPort, defaultShell } from "./server/shell";
import { createFileStore } from "./server/store";

// 独立进程的入口：读环境变量，装配各个部件，连飞书，收到 SIGINT/SIGTERM 时关闭。
// 它和 orcad 跑在同一台机器上，不依赖 Orca 桌面端在线。

const LARK_DOMAIN = "https://open.larksuite.com";
/** Orca 没有事件流，靠轮询 worktree ps 看状态。 */
const POLL_MS = 2_000;
/** 收尾的宽限期：在途的 CLI 调用最长 60 秒，不能让 Ctrl-C 等那么久。 */
const SHUTDOWN_GRACE_MS = 10_000;

/** 空或 "feishu" 用 SDK 默认（国内）；"lark" 为国际版；其余当作完整 URL（私有部署）。 */
function resolveDomain(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v || v.toLowerCase() === "feishu") return undefined;
  return v.toLowerCase() === "lark" ? LARK_DOMAIN : v;
}

/** 缺任何必需项都明确报错，不退化为无鉴权或空运行。 */
export function readConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  const missing = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_OWNER_OPEN_ID"].filter(
    (k) => !env[k],
  );
  if (missing.length > 0) {
    throw new Error(`orca-feishu: missing required env: ${missing.join(", ")}`);
  }
  const feishuDomain = resolveDomain(env.FEISHU_DOMAIN);
  const orcaUserDataPath = env.ORCA_USER_DATA_PATH?.trim();
  const home = homedir();
  return {
    feishuAppId: env.FEISHU_APP_ID!,
    feishuAppSecret: env.FEISHU_APP_SECRET!,
    ...(feishuDomain ? { feishuDomain } : {}),
    ownerOpenId: env.FEISHU_OWNER_OPEN_ID!,
    // orcad 启动时自己注册的 CLI 位置。
    orcaCli: env.ORCA_CLI || join(home, ".orca", "cli", "bin", "orca-ide"),
    ...(orcaUserDataPath ? { orcaUserDataPath } : {}),
    stateFile: env.STATE_FILE || join(home, ".orca-feishu", "state.json"),
  };
}

/** 装配需要的全部外部部件。main 传真实实现，测试传假的。 */
export interface BridgeParts {
  orca: OrcaPort;
  channel: FeishuChannel;
  store: Store;
  shell: ShellPort;
  cards?: CardBuilders;
  /** 测试注入时钟。 */
  now?: () => number;
}

/**
 * 装配：先让 Orca 适配层取到基线快照，再建 session、挂上通知，最后连飞书——
 * 飞书消息进来时 session 必须已就绪。返回关闭函数，重复调用没有副作用。
 */
export async function startBridge(config: BridgeConfig, parts: BridgeParts): Promise<() => Promise<void>> {
  const { orca, channel, store } = parts;
  const cards = parts.cards ?? createCardBuilders(parts.now);
  logInfo("startup.session.loading", { stateFile: config.stateFile });
  await orca.start();
  const session = await createSession({
    ownerOpenId: config.ownerOpenId,
    store,
    orca,
    feishu: channel.port,
    cards,
    shell: parts.shell,
    defaultCwd: process.cwd(),
    now: parts.now,
  });
  const stopNotifications = registerNotifications(orca, { session: () => session, feishu: channel.port, cards });
  await channel.start(session);
  // 飞书连上了才核对上次的绑定、推进队列：这两件事都要往聊天里发消息。
  await session.startup();
  const readyScope = session.currentScope();
  logInfo("startup.ready", { orcaReady: orca.isReady(), target: readyScope ? idHint(targetKey(readyScope.target)) : undefined });
  let stopped = false;
  return async () => {
    if (stopped) return;
    stopped = true;
    logInfo("shutdown.started");
    stopNotifications();
    // 并行收尾，各自吞掉错误。
    await Promise.allSettled([channel.stop(), session.close(), orca.close()]);
  };
}

async function main(): Promise<void> {
  const config = readConfig(process.env);
  logInfo("startup.config.loaded", {
    appId: idHint(config.feishuAppId),
    ownerId: idHint(config.ownerOpenId),
    domain: config.feishuDomain ?? "https://open.feishu.cn",
    stateFile: config.stateFile,
  });
  const shutdown = await startBridge(config, {
    orca: createOrcaPort({ cli: config.orcaCli, pollMs: POLL_MS, userDataPath: config.orcaUserDataPath }),
    channel: createFeishuChannel(config),
    store: createFileStore(config.stateFile),
    shell: createShellPort({
      // 用本进程继承到的 $SHELL，而不是写死 /bin/sh：命令里的语法和 PATH
      // 与你在终端里跑的一致。拿不到就退回 /bin/sh。
      shell: defaultShell(process.env),
      jobsDir: join(dirname(config.stateFile), "jobs"),
    }),
  });
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    // 第一次：正常收尾。收尾卡住（在途的 CLI 调用最长 60 秒）或者又来一次信号：直接退出。
    if (stopping) {
      logInfo("shutdown.forced", { signal });
      process.exit(1);
    }
    stopping = true;
    logInfo("shutdown.signal", { signal });
    const deadline = setTimeout(() => {
      logInfo("shutdown.timed_out");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    shutdown()
      .catch((err: unknown) => logError("shutdown.failed", err))
      .finally(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// 直接运行（npm start → tsx index.server.ts）时才启动；被测试 import 时不启动。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    logError("startup.failed", err);
    process.exit(1);
  });
}
