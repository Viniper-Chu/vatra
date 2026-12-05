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

  let pLeft = CGMutablePath()
  pLeft.move(to: mapPt(8.2, 13.0))
  pLeft.addCurve(to: mapPt(32.0, 52.6), control1: mapPt(16.4, 20.6), control2: mapPt(24.6, 40.4))
  strokeGradientPath(pLeft, width: 4.7 * s)

  let pRight = CGMutablePath()
  pRight.move(to: mapPt(55.8, 13.0))
  pRight.addCurve(to: mapPt(37.22, 43.22), control1: mapPt(49.5, 18.85), control2: mapPt(43.17, 31.94))
  strokeGradientPath(pRight, width: 4.7 * s)

  let pInner = CGMutablePath()
  pInner.move(to: mapPt(21.4, 14.0))
  pInner.addCurve(to: mapPt(30.4, 33.8), control1: mapPt(24.6, 21.8), control2: mapPt(27.8, 28.8))
  pInner.addCurve(to: mapPt(33.6, 33.8), control1: mapPt(31.4, 35.8), control2: mapPt(32.6, 35.8))
  pInner.addCurve(to: mapPt(42.6, 14.0), control1: mapPt(36.2, 28.8), control2: mapPt(39.4, 21.8))
  strokeGradientPath(pInner, width: 4.25 * s)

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
