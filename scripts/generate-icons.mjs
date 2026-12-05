import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist", "icons");
mkdirSync(outDir, { recursive: true });
const out512 = join(outDir, "vatre-icon.png");
const out256 = join(outDir, "vatre-icon-256.png");

const swiftCode = `
import AppKit
import CoreGraphics
import Foundation

func renderIcon(size: Int, outPath: String) throws {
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

  let canvas = CGFloat(size)
  let scaleFactor = canvas / 512.0

  ctx.setAllowsAntialiasing(true)
  ctx.setShouldAntialias(true)
  ctx.clear(CGRect(x: 0, y: 0, width: canvas, height: canvas))

  // Apple HIG 824/1024 主体占比瓷白圆角底板（512px 画布内为 412x412，四角留足透明边距）
  let bodySize = canvas * (824.0 / 1024.0)
  let inset = (canvas - bodySize) / 2.0
  let cornerR = bodySize * (94.0 / 412.0)
  let rect = CGRect(x: inset, y: inset, width: bodySize, height: bodySize)
  let bgPath = CGPath(roundedRect: rect, cornerWidth: cornerR, cornerHeight: cornerR, transform: nil)

  ctx.saveGState()
  ctx.setShadow(
    offset: CGSize(width: 0, height: -4.0 * scaleFactor),
    blur: 14.0 * scaleFactor,
    color: CGColor(srgbRed: 0.06, green: 0.10, blue: 0.20, alpha: 0.16)
  )
  ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
  ctx.addPath(bgPath)
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(bgPath)
  ctx.clip()
  let topColor = CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
  let botColor = CGColor(srgbRed: 0xF1 / 255.0, green: 0xF5 / 255.0, blue: 0xFB / 255.0, alpha: 1.0)
  if let grad = CGGradient(colorsSpace: colorSpace, colors: [topColor, botColor] as CFArray, locations: [0.0, 1.0]) {
    ctx.drawLinearGradient(
      grad,
      start: CGPoint(x: canvas * 0.5, y: inset + bodySize),
      end: CGPoint(x: canvas * 0.5, y: inset),
      options: []
    )
  }
  ctx.restoreGState()

  // 细微外缘收边
  let rimInset = inset + 0.8 * scaleFactor
  let rimRect = CGRect(
    x: rimInset,
    y: rimInset,
    width: bodySize - 1.6 * scaleFactor,
    height: bodySize - 1.6 * scaleFactor
  )
  let rimPath = CGPath(
    roundedRect: rimRect,
    cornerWidth: cornerR - 0.8 * scaleFactor,
    cornerHeight: cornerR - 0.8 * scaleFactor,
    transform: nil
  )
  ctx.addPath(rimPath)
  ctx.setStrokeColor(CGColor(srgbRed: 0x0F / 255.0, green: 0x17 / 255.0, blue: 0x2A / 255.0, alpha: 0.09))
  ctx.setLineWidth(1.6 * scaleFactor)
  ctx.strokePath()

  // 居中映射 64x64 矢量标志到 300x300（@512px）区域，翻转 Y 轴对齐 CoreGraphics 左下原点
  let markBox = bodySize * 0.728
  let markOrigin = (canvas - markBox) / 2.0
  let s = markBox / 64.0
  func mapPt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    return CGPoint(x: markOrigin + x * s, y: canvas - (markOrigin + y * s))
  }

  let indigoStart = CGColor(srgbRed: 0x25 / 255.0, green: 0x4B / 255.0, blue: 0x85 / 255.0, alpha: 1.0)
  let indigoEnd = CGColor(srgbRed: 0x3B / 255.0, green: 0x3F / 255.0, blue: 0x9F / 255.0, alpha: 1.0)

  func strokeGradientPath(_ path: CGPath, width: CGFloat) {
    let stroked = path.copy(
      strokingWithWidth: width,
      lineCap: .round,
      lineJoin: .round,
      miterLimit: 4.0
    )
    ctx.saveGState()
    ctx.addPath(stroked)
    ctx.clip()
    if let strokeGrad = CGGradient(
      colorsSpace: colorSpace,
      colors: [indigoStart, indigoEnd] as CFArray,
      locations: [0.0, 1.0]
    ) {
      ctx.drawLinearGradient(
        strokeGrad,
        start: mapPt(10.0, 12.0),
        end: mapPt(54.0, 54.0),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
      )
    }
    ctx.restoreGState()
  }

  let pL1 = CGMutablePath()
  pL1.move(to: mapPt(7.2, 14.0))
  pL1.addCurve(to: mapPt(32.0, 53.2), control1: mapPt(15.6, 22.4), control2: mapPt(24.4, 41.2))
  strokeGradientPath(pL1, width: 5.45 * s)

  let pR1 = CGMutablePath()
  pR1.move(to: mapPt(56.8, 14.0))
  pR1.addCurve(to: mapPt(38.6, 42.6), control1: mapPt(49.6, 21.0), control2: mapPt(43.6, 33.6))
  strokeGradientPath(pR1, width: 5.45 * s)

  let pR2 = CGMutablePath()
  pR2.move(to: mapPt(45.2, 13.8))
  pR2.addCurve(to: mapPt(32.0, 38.6), control1: mapPt(40.8, 22.8), control2: mapPt(36.2, 31.8))
  strokeGradientPath(pR2, width: 4.9 * s)

  let pL2 = CGMutablePath()
  pL2.move(to: mapPt(18.8, 13.8))
  pL2.addCurve(to: mapPt(27.0, 29.6), control1: mapPt(21.8, 19.6), control2: mapPt(24.6, 25.0))
  strokeGradientPath(pL2, width: 4.9 * s)

  let pCore = CGMutablePath()
  pCore.move(to: mapPt(28.4, 14.2))
  pCore.addCurve(to: mapPt(32.0, 22.4), control1: mapPt(29.8, 17.6), control2: mapPt(31.0, 20.6))
  pCore.addCurve(to: mapPt(35.6, 14.2), control1: mapPt(33.0, 20.6), control2: mapPt(34.2, 17.6))
  strokeGradientPath(pCore, width: 4.55 * s)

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
}

try renderIcon(size: 512, outPath: CommandLine.arguments[1])
try renderIcon(size: 256, outPath: CommandLine.arguments[2])
`;

const result = spawnSync("/usr/bin/swift", ["-", out512, out256], {
  input: swiftCode,
  encoding: "utf8",
  timeout: 30000,
});
if (result.status !== 0) {
  throw new Error(`Icon generation failed: ${result.stderr || result.stdout}`);
}
