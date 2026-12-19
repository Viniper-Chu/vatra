import { hydrateMacGuiPath } from "./macos-env";

/**
 * 应用与模型命令所有 git 调用的统一环境加固：只允许显式指定（--git-dir / GIT_DIR）的裸仓库。
 * 否则工作区根若被写入 HEAD / objects / refs / config，git 会把它当裸仓库读取其中的
 * core.fsmonitor 等配置，令「只读」的 git status / diff 执行任意程序。
 */
export function withGitSafetyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${n}`]: "explicit",
  };
}

/** 模型命令（run_command / job_start）子进程的统一环境：补全 GUI 启动时缺失的 PATH，并做 git 加固。 */
export function agentCommandEnv(): NodeJS.ProcessEnv {
  return withGitSafetyEnv({ ...process.env, PATH: hydrateMacGuiPath(process.env) });
}
