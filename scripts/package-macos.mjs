import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const productName = "Vatra";
const appBundleId = "app.vatra.desktop";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Vatra macOS 打包目前仅支持 Apple Silicon (darwin arm64)。");
}

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: rootDir,
    encoding: "utf8",
    timeout: 300000,
    ...options,
  });
  if (res.status !== 0) {
    throw new Error(`${command} 失败：${res.stderr || res.stdout || res.error?.message || res.status}`);
  }
  return res.stdout.trim();
}

if (process.argv.includes("--build")) {
  run("npm", ["run", "build"]);
}

const pkgMeta = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"));
const electronApp = join(rootDir, "node_modules", "electron", "dist", "Electron.app");
if (!existsSync(join(electronApp, "Contents", "MacOS", "Electron"))) {
  throw new Error(`未找到 Electron.app 基底：${electronApp}`);
}
for (const reqFile of [
  join(rootDir, "dist", "main", "main.js"),
  join(rootDir, "dist", "backend", "server.js"),
  join(rootDir, "dist", "renderer", "index.html"),
  join(rootDir, "dist", "icons", "Vatra.icns"),
]) {
  if (!existsSync(reqFile)) {
    throw new Error(`缺少构建产物 ${reqFile}，请先执行 npm run build。`);
  }
}

const packageOutRoot = join(rootDir, "开发维护", "工作输出", "macos-package");
const appPath = join(packageOutRoot, `${productName}.app`);
await mkdir(packageOutRoot, { recursive: true });
await rm(appPath, { recursive: true, force: true });

run("/usr/bin/ditto", [electronApp, appPath]);

const contentsDir = join(appPath, "Contents");
const resourcesDir = join(contentsDir, "Resources");
const appPayloadDir = join(resourcesDir, "app");

await rename(join(contentsDir, "MacOS", "Electron"), join(contentsDir, "MacOS", productName));
await rm(join(resourcesDir, "default_app.asar"), { force: true });
await rm(join(resourcesDir, "electron.icns"), { force: true });
await mkdir(appPayloadDir, { recursive: true });

await cp(join(rootDir, "dist"), join(appPayloadDir, "dist"), { recursive: true });
if (existsSync(join(rootDir, "skills"))) {
  await cp(join(rootDir, "skills"), join(appPayloadDir, "skills"), { recursive: true });
}
if (existsSync(join(rootDir, "assets"))) {
  await cp(join(rootDir, "assets"), join(appPayloadDir, "assets"), { recursive: true });
}

await writeFile(
  join(appPayloadDir, "package.json"),
  `${JSON.stringify(
    {
      name: "vatra",
      version: pkgMeta.version,
      private: true,
      description: pkgMeta.description,
      main: "dist/main/main.js",
    },
    null,
    2,
  )}\n`,
  "utf8",
);

await cp(join(rootDir, "dist", "icons", "Vatra.icns"), join(resourcesDir, "Vatra.icns"));

const plistPath = join(contentsDir, "Info.plist");
const plistUpdates = {
  CFBundleIdentifier: appBundleId,
  CFBundleName: productName,
  CFBundleDisplayName: productName,
  CFBundleExecutable: productName,
  CFBundleShortVersionString: String(pkgMeta.version),
  CFBundleVersion: String(pkgMeta.version),
  CFBundleIconFile: "Vatra.icns",
  LSApplicationCategoryType: "public.app-category.productivity",
  NSHumanReadableCopyright: "Vatra Desktop Workspace",
  NSMicrophoneUsageDescription: "Vatra 使用麦克风进行本地离线 Whisper 中文语音输入（音频仅在本机识别，不上传任何服务器）。",
};

for (const [key, value] of Object.entries(plistUpdates)) {
  const probe = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath], { encoding: "utf8" });
  const op = probe.status === 0 ? "Set" : "Add";
  const typeArg = probe.status === 0 ? "" : " string";
  run("/usr/libexec/PlistBuddy", ["-c", `${op} :${key}${typeArg} ${value}`, plistPath]);
}

function collectSigningTargets(rootBundle) {
  const targets = [];
  const magic = Buffer.alloc(4);
  const machOMagics = new Set([
    0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
  ]);
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(p);
      } else if (ent.isFile()) {
        const fd = openSync(p, "r");
        try {
          if (readSync(fd, magic, 0, 4, 0) === 4 && machOMagics.has(magic.readUInt32BE(0))) {
            targets.push(p);
          }
        } finally {
          closeSync(fd);
        }
      }
    }
    if (dir === rootBundle || /\.(?:app|framework|xpc|bundle)$/u.test(dir)) {
      targets.push(dir);
    }
  };
  walk(rootBundle);
  return targets;
}

const entitlementsPath = join(rootDir, "assets", "macos", "entitlements.plist");
spawnSync("/usr/bin/xattr", ["-cr", appPath], { cwd: rootDir, encoding: "utf8" });

const signingIdentity = String(process.env.VATRA_MACOS_SIGNING_IDENTITY || "-").trim() || "-";
const targets = collectSigningTargets(appPath);
for (let i = 0; i < targets.length; i++) {
  const t = targets[i];
  const needsEntitlements =
    existsSync(entitlementsPath) &&
    (t === appPath ||
      t.endsWith(".app") ||
      t.endsWith(`/${productName}`) ||
      t.includes("/Electron Helper"));
  const signArgs = ["--force", "--sign", signingIdentity, "--timestamp=none"];
  if (needsEntitlements) {
    signArgs.push("--entitlements", entitlementsPath);
  }
  signArgs.push(t);
  process.stdout.write(`[macOS signing ${i + 1}/${targets.length}] ${relative(appPath, t) || "Vatra.app"}\n`);
  run("/usr/bin/codesign", signArgs);
}

run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
const requirementOut = run("/usr/bin/codesign", ["-d", "-r-", appPath]);
const designatedRequirement = requirementOut.match(/^(?:#\s*)?designated => (.+)$/mu)?.[1] ?? "adhoc";

const manifest = {
  status: "VATRA_MACOS_PACKAGE_READY",
  product: productName,
  appId: appBundleId,
  version: String(pkgMeta.version),
  platform: process.platform,
  arch: process.arch,
  appPath,
  signing: signingIdentity === "-" ? "local-adhoc" : "certificate",
  signingIdentity,
  designatedRequirement,
  builtAt: new Date().toISOString(),
};

await writeFile(join(packageOutRoot, "latest-macos-package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
