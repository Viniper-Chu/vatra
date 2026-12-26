import { join } from "node:path";

export const PRODUCT_NAME = "Vatra";
export const APP_BUNDLE_ID = "app.vatra.desktop";

export function assertDarwinArm64(actionLabel = "打包") {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error(`${PRODUCT_NAME} macOS ${actionLabel}目前仅支持 Apple Silicon (darwin arm64)。`);
  }
}

export function macosPackagePaths(rootDir) {
  const packageOutRoot = join(rootDir, "开发维护", "工作输出", "macos-package");
  return {
    packageOutRoot,
    appPath: join(packageOutRoot, `${PRODUCT_NAME}.app`),
    manifestPath: join(packageOutRoot, "latest-macos-package.json"),
    releaseDir: join(rootDir, "开发维护", "工作输出", "release"),
    destinationApp: join("/Applications", `${PRODUCT_NAME}.app`),
  };
}
