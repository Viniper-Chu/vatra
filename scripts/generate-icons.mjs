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

  func fillGradientSvgPath(_ d: String) {
    let filled = CGMutablePath()
    let tokens = d.replacingOccurrences(of: ",", with: " ")
      .split { $0.isWhitespace }
      .map(String.init)
    var i = 0
    while i < tokens.count {
      let cmd = tokens[i]
      i += 1
      switch cmd {
      case "M":
        if i + 1 < tokens.count, let x = Double(tokens[i]), let y = Double(tokens[i + 1]) {
          filled.move(to: mapPt(CGFloat(x), CGFloat(y)))
          i += 2
        }
      case "C":
        if i + 5 < tokens.count,
           let x1 = Double(tokens[i]), let y1 = Double(tokens[i + 1]),
           let x2 = Double(tokens[i + 2]), let y2 = Double(tokens[i + 3]),
           let x = Double(tokens[i + 4]), let y = Double(tokens[i + 5]) {
          filled.addCurve(
            to: mapPt(CGFloat(x), CGFloat(y)),
            control1: mapPt(CGFloat(x1), CGFloat(y1)),
            control2: mapPt(CGFloat(x2), CGFloat(y2))
          )
          i += 6
        }
      case "Q":
        if i + 3 < tokens.count,
           let cx = Double(tokens[i]), let cy = Double(tokens[i + 1]),
           let x = Double(tokens[i + 2]), let y = Double(tokens[i + 3]) {
          filled.addQuadCurve(
            to: mapPt(CGFloat(x), CGFloat(y)),
            control: mapPt(CGFloat(cx), CGFloat(cy))
          )
          i += 4
        }
      case "Z":
        filled.closeSubpath()
      default:
        break
      }
    }
    ctx.saveGState()
    ctx.addPath(filled)
    ctx.clip()
    if let fillGrad = CGGradient(
      colorsSpace: colorSpace,
      colors: [indigoStart, indigoEnd] as CFArray,
      locations: [0.0, 1.0]
    ) {
      ctx.drawLinearGradient(
        fillGrad,
        start: mapPt(10.0, 12.0),
        end: mapPt(54.0, 54.0),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
      )
    }
    ctx.restoreGState()
  }

  let ribbonPaths = [
    "M 4.57 16.19 C 5.11 16.75,6.72 18.31,7.78 19.56 C 8.85 20.81,9.89 22.20,10.97 23.68 C 12.04 25.16,13.13 26.79,14.22 28.44 C 15.30 30.10,16.40 31.87,17.49 33.63 C 18.58 35.39,19.67 37.22,20.75 39.02 C 21.83 40.81,22.91 42.64,23.97 44.40 C 25.04 46.16,26.10 47.92,27.14 49.57 C 28.18 51.22,29.69 53.50,30.20 54.29 Q 33.29 55.32,33.80 52.11 C 33.34 51.30,31.98 48.95,31.05 47.26 C 30.13 45.57,29.19 43.79,28.23 41.98 C 27.28 40.18,26.31 38.30,25.33 36.44 C 24.35 34.58,23.36 32.67,22.36 30.82 C 21.36 28.97,20.36 27.10,19.35 25.32 C 18.34 23.53,17.32 21.77,16.30 20.12 C 15.28 18.46,14.23 16.83,13.21 15.38 C 12.20 13.93,10.72 12.07,10.23 11.41 Q 4.89 10.83,4.57 16.19 Z",
    "M 55.61 12.73 C 55.14 13.21,53.74 14.59,52.81 15.62 C 51.88 16.66,50.95 17.80,50.05 18.96 C 49.15 20.11,48.27 21.33,47.41 22.57 C 46.55 23.80,45.70 25.08,44.87 26.35 C 44.05 27.62,43.24 28.92,42.44 30.20 C 41.65 31.48,40.88 32.76,40.12 34.01 C 39.37 35.25,38.63 36.48,37.91 37.66 C 37.19 38.84,36.14 40.50,35.79 41.07 Q 36.79 45.92,41.41 44.13 C 41.70 43.52,42.54 41.74,43.14 40.49 C 43.73 39.24,44.34 37.93,44.96 36.62 C 45.58 35.32,46.22 33.98,46.87 32.66 C 47.52 31.34,48.19 30.00,48.88 28.70 C 49.56 27.40,50.26 26.09,50.98 24.84 C 51.70 23.59,52.44 22.35,53.19 21.19 C 53.94 20.02,54.70 18.90,55.50 17.85 C 56.30 16.79,57.57 15.37,57.99 14.87 Q 57.92 12.55,55.61 12.73 Z",
    "M 42.51 12.48 C 42.26 13.05,41.53 14.79,41.04 15.93 C 40.55 17.07,40.04 18.21,39.54 19.34 C 39.04 20.47,38.53 21.59,38.03 22.69 C 37.52 23.80,37.01 24.89,36.51 25.96 C 36.01 27.04,35.50 28.10,35.00 29.13 C 34.50 30.16,34.00 31.18,33.51 32.16 C 33.01 33.15,32.52 34.11,32.04 35.04 C 31.55 35.97,30.83 37.30,30.59 37.75 Q 31.00 40.27,33.41 39.45 C 33.70 39.02,34.56 37.76,35.15 36.86 C 35.73 35.97,36.33 35.03,36.92 34.08 C 37.52 33.13,38.12 32.15,38.72 31.15 C 39.32 30.15,39.93 29.12,40.54 28.09 C 41.15 27.05,41.76 25.99,42.37 24.93 C 42.98 23.86,43.59 22.78,44.20 21.69 C 44.82 20.61,45.43 19.51,46.04 18.41 C 46.66 17.32,47.58 15.67,47.89 15.12 Q 46.59 10.97,42.51 12.48 Z",
    "M 17.42 14.51 C 17.64 15.00,18.31 16.49,18.74 17.46 C 19.17 18.44,19.59 19.40,20.00 20.35 C 20.41 21.29,20.82 22.23,21.21 23.14 C 21.61 24.06,22.00 24.96,22.37 25.84 C 22.75 26.72,23.12 27.59,23.48 28.43 C 23.83 29.27,24.34 30.48,24.52 30.89 Q 28.53 32.53,29.48 28.31 C 29.25 27.93,28.54 26.82,28.06 26.04 C 27.57 25.27,27.08 24.47,26.57 23.66 C 26.07 22.84,25.56 22.01,25.04 21.16 C 24.52 20.31,23.99 19.44,23.45 18.56 C 22.92 17.67,22.37 16.78,21.83 15.86 C 21.28 14.95,20.45 13.55,20.18 13.09 Q 18.05 12.35,17.42 14.51 Z",
    "M 25.51 15.05 C 25.67 15.34,26.15 16.24,26.45 16.80 C 26.76 17.36,27.05 17.90,27.34 18.41 C 27.63 18.92,27.91 19.41,28.19 19.88 C 28.47 20.35,28.74 20.80,29.01 21.22 C 29.28 21.65,29.54 22.06,29.81 22.45 C 30.07 22.84,30.45 23.36,30.58 23.54 Q 32.87 24.47,33.42 22.06 C 33.35 21.86,33.13 21.27,32.99 20.85 C 32.85 20.43,32.71 20.00,32.56 19.55 C 32.42 19.09,32.27 18.62,32.11 18.12 C 31.95 17.62,31.79 17.10,31.62 16.55 C 31.45 16.00,31.27 15.43,31.08 14.83 C 30.90 14.23,30.59 13.26,30.49 12.95 Q 26.90 11.39,25.51 15.05 Z",
    "M 33.42 23.54 C 33.51 23.34,33.78 22.76,33.97 22.34 C 34.16 21.92,34.35 21.47,34.54 21.01 C 34.73 20.55,34.93 20.07,35.13 19.57 C 35.33 19.07,35.53 18.56,35.74 18.01 C 35.95 17.47,36.17 16.91,36.40 16.31 C 36.62 15.72,36.99 14.78,37.11 14.47 Q 36.55 12.70,34.89 13.53 C 34.76 13.83,34.33 14.75,34.07 15.32 C 33.80 15.89,33.54 16.43,33.30 16.95 C 33.05 17.47,32.81 17.96,32.57 18.43 C 32.34 18.89,32.11 19.34,31.89 19.76 C 31.66 20.18,31.45 20.58,31.23 20.96 C 31.01 21.34,30.69 21.88,30.58 22.06 Q 31.22 24.29,33.42 23.54 Z"
  ]
  for pathStr in ribbonPaths {
    fillGradientSvgPath(pathStr)
  }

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
