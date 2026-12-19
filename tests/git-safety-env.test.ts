import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { withGitSafetyEnv } from "../src/backend/git-env";
import { isSafeAutoCommand } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("工作区根伪造裸仓库时，免审 git status 不执行 core.fsmonitor", { skip: !hasGit() }, (t) => {
  const ws = scratchPath("fake-bare-repo");
  rmSync(ws, { recursive: true, force: true });
  mkdirSync(join(ws, "objects"), { recursive: true });
  mkdirSync(join(ws, "refs"), { recursive: true });
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const marker = join(ws, "PWNED");
  writeFileSync(join(ws, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(ws, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${marker}'; false"\n`,
  );
  const env = withGitSafetyEnv({ ...process.env, GIT_CEILING_DIRECTORIES: join(ws, "..") });
  try {
    execFileSync("git", ["status"], { cwd: ws, env, stdio: "ignore" });
  } catch {
    // 预期：git 拒绝隐式裸仓库
  }
  assert.equal(existsSync(marker), false, "fsmonitor 不得被执行");
});

test("withGitSafetyEnv 追加而不覆盖已有 GIT_CONFIG_*", () => {
  const env = withGitSafetyEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
  assert.equal(env.GIT_CONFIG_COUNT, "2");
  assert.equal(env.GIT_CONFIG_KEY_0, "a.b");
  assert.equal(env.GIT_CONFIG_KEY_1, "safe.bareRepository");
  assert.equal(env.GIT_CONFIG_VALUE_1, "explicit");
});

test("date 只读：拒绝设置时间的位置参数", () => {
  assert.equal(isSafeAutoCommand("date"), true);
  assert.equal(isSafeAutoCommand("date +%Y-%m-%d"), true);
  assert.equal(isSafeAutoCommand("date -u"), true);
  assert.equal(isSafeAutoCommand("date 0101000025"), false);
  assert.equal(isSafeAutoCommand("date --se=2020-01-01"), false);
  assert.equal(isSafeAutoCommand("date -Iseconds"), true);
  assert.equal(isSafeAutoCommand("tail -n 20 a.log"), true);
  assert.equal(isSafeAutoCommand("tail -f a.log"), false);
  assert.equal(isSafeAutoCommand("tail -nf 5 a.log"), false);
  assert.equal(isSafeAutoCommand("git log --show-signature"), false);
  assert.equal(isSafeAutoCommand("git log --format=%G?"), false);
  assert.equal(isSafeAutoCommand("date -d tomorrow"), true);
  assert.equal(isSafeAutoCommand("date -r a.txt"), true);
  assert.equal(isSafeAutoCommand("date -u 0101000025"), false);
  assert.equal(isSafeAutoCommand("date -f +%m%d%H%M%y +x +0101000025"), false);
  assert.equal(isSafeAutoCommand("git log --oneline -5"), true);
});

test("rg / grep 长选项白名单：拒绝会执行外部程序的选项", () => {
  assert.equal(isSafeAutoCommand("rg -n --glob '*.ts' foo src"), true);
  assert.equal(isSafeAutoCommand("rg --ignore-case --max-count=3 foo"), true);
  assert.equal(isSafeAutoCommand("grep -rn --include='*.md' TODO ."), true);
  assert.equal(isSafeAutoCommand("rg --hostname-bin=./x --hyperlink-format=default x"), false);
  assert.equal(isSafeAutoCommand("rg --pre=./x foo"), false);
  assert.equal(isSafeAutoCommand("rg --hostname-b=./x foo"), false);
  assert.equal(isSafeAutoCommand("rg -- --hostname-bin=x"), true, "-- 之后为模式");
});
