import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist", "icons");
mkdirSync(outDir, { recursive: true });
const outPng = join(outDir, "vatre-icon.png");

const swiftCode = `
import AppKit
import CoreGraphics
import Foundation

let outPath = CommandLine.arguments[1]
let size = 512
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
  data: nil,
  width: size,
  height: size,
  bitsPerComponent: 8,
  bytesPerRow: 0,
  space: colorSpace,
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
  fputs("Failed to create CGContext\\n", stderr)
  exit(1)
}

ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)
ctx.clear(CGRect(x: 0, y: 0, width: size, height: size))

// 圆角深靛蓝渐变底板（对应 vatre-app-icon.svg）
let rect = CGRect(x: 24, y: 24, width: 464, height: 464)
let bgPath = CGPath(roundedRect: rect, cornerWidth: 108, cornerHeight: 108, transform: nil)
ctx.saveGState()
ctx.addPath(bgPath)
ctx.clip()

let topColor = CGColor(srgbRed: 0x1E / 255.0, green: 0x3A / 255.0, blue: 0x6E / 255.0, alpha: 1.0)
let botColor = CGColor(srgbRed: 0x14 / 255.0, green: 0x27 / 255.0, blue: 0x4E / 255.0, alpha: 1.0)
if let gradient = CGGradient(colorsSpace: colorSpace, colors: [topColor, botColor] as CFArray, locations: [0.0, 1.0]) {
  ctx.drawLinearGradient(gradient, start: CGPoint(x: 256, y: 488), end: CGPoint(x: 256, y: 24), options: [])
}
ctx.restoreGState()

// 内嵌微光边框
let innerRect = CGRect(x: 25, y: 25, width: 462, height: 462)
let innerPath = CGPath(roundedRect: innerRect, cornerWidth: 107, cornerHeight: 107, transform: nil)
ctx.addPath(innerPath)
ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.14))
ctx.setLineWidth(2.0)
ctx.strokePath()

// 圆润流体线条 V（严格映射 64x64 viewBox 到居中 288x288 区域，翻转 Y 轴对齐左下原点）
func mapPt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
  let px = 112.0 + x * 4.5
  let py = 512.0 - (114.0 + y * 4.5)
  return CGPoint(x: px, y: py)
}

let vPath = CGMutablePath()
vPath.move(to: mapPt(16.5, 17.5))
vPath.addCurve(to: mapPt(29.3, 46.8), control1: mapPt(21.0, 27.8), control2: mapPt(25.8, 39.2))
vPath.addCurve(to: mapPt(34.7, 46.8), control1: mapPt(30.5, 49.4), control2: mapPt(33.5, 49.4))
vPath.addCurve(to: mapPt(47.5, 17.5), control1: mapPt(38.2, 39.2), control2: mapPt(43.0, 27.8))

ctx.addPath(vPath)
ctx.setStrokeColor(CGColor(srgbRed: 0.98, green: 0.99, blue: 1.0, alpha: 1.0))
ctx.setLineWidth(7.4 * 4.5)
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.strokePath()

guard let cgImg = ctx.makeImage() else {
  fputs("Failed to make CGImage\\n", stderr)
  exit(1)
}
let rep = NSBitmapImageRep(cgImage: cgImg)
guard let pngData = rep.representation(using: .png, properties: [:]) else {
  fputs("Failed to encode PNG\\n", stderr)
  exit(1)
}
try pngData.write(to: URL(fileURLWithPath: outPath))
`;

const result = spawnSync("/usr/bin/swift", ["-", outPng], {
  input: swiftCode,
  encoding: "utf8",
  timeout: 30000,
});
if (result.status !== 0) {
  throw new Error(`Icon generation failed: ${result.stderr || result.stdout}`);
}
