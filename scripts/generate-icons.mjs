import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist", "icons");
mkdirSync(outDir, { recursive: true });
const out512 = join(outDir, "vatra-icon.png");
const out256 = join(outDir, "vatra-icon-256.png");
const iconsetDir = join(outDir, "Vatra.iconset");
const outIcns = join(outDir, "Vatra.icns");
rmSync(iconsetDir, { recursive: true, force: true });
mkdirSync(iconsetDir, { recursive: true });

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

  let indigoStart = CGColor(srgbRed: 0x19 / 255.0, green: 0x34 / 255.0, blue: 0x64 / 255.0, alpha: 1.0)
  let indigoMid = CGColor(srgbRed: 0x25 / 255.0, green: 0x4B / 255.0, blue: 0x85 / 255.0, alpha: 1.0)
  let indigoEnd = CGColor(srgbRed: 0x3E / 255.0, green: 0x74 / 255.0, blue: 0xEA / 255.0, alpha: 1.0)
  let accentStart = CGColor(srgbRed: 0x2B / 255.0, green: 0x5A / 255.0, blue: 0xA8 / 255.0, alpha: 1.0)
  let accentEnd = CGColor(srgbRed: 0x60 / 255.0, green: 0x94 / 255.0, blue: 0xF6 / 255.0, alpha: 1.0)
  let emberStart = CGColor(srgbRed: 0xF2 / 255.0, green: 0xA4 / 255.0, blue: 0x44 / 255.0, alpha: 1.0)
  let emberEnd = CGColor(srgbRed: 0xD9 / 255.0, green: 0x77 / 255.0, blue: 0x36 / 255.0, alpha: 1.0)

  func fillGradientSvgPath(_ d: String, colors: [CGColor], locs: [CGFloat], startPt: CGPoint, endPt: CGPoint) {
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
    var locations = locs
    if let fillGrad = CGGradient(
      colorsSpace: colorSpace,
      colors: colors as CFArray,
      locations: &locations
    ) {
      ctx.drawLinearGradient(
        fillGrad,
        start: startPt,
        end: endPt,
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
      )
    }
    ctx.restoreGState()
  }

  let mainWing = "M 7.8 15.2 C 7.5 13.8, 10.6 11.4, 12.6 11.8 C 14.6 12.2, 16.5 15.0, 19.3 20.8 C 22.8 28.1, 26.2 35.4, 29.6 40.9 C 30.3 42.0, 31.4 42.0, 32.2 40.7 C 37.0 32.9, 43.4 22.4, 51.8 11.9 C 53.5 9.8, 55.3 8.9, 56.8 9.6 C 58.0 10.2, 58.6 11.6, 57.6 13.3 C 53.4 20.6, 44.2 35.8, 34.4 50.6 C 32.2 53.9, 29.9 55.3, 27.6 54.7 C 25.4 54.1, 23.6 51.9, 21.7 48.2 C 16.9 38.7, 11.8 26.4, 7.8 15.2 Z"
  let echoWing = "M 20.6 14.0 C 20.3 12.6, 22.6 10.9, 24.5 11.5 C 26.2 12.1, 27.6 14.8, 29.1 18.6 C 30.4 22.0, 31.3 25.3, 31.8 28.4 C 32.0 29.6, 30.9 30.4, 29.8 29.8 C 28.5 29.0, 27.0 26.9, 25.1 23.2 C 23.2 19.6, 21.4 16.1, 20.6 14.0 Z"
  let wakeWing = "M 35.0 28.6 C 35.6 26.0, 38.0 21.0, 40.9 16.1 C 43.0 12.6, 44.8 10.1, 46.2 9.4 C 47.1 9.0, 48.1 9.8, 47.5 11.0 C 46.6 12.9, 44.6 16.2, 42.3 20.1 C 39.9 24.0, 37.8 27.4, 36.4 29.3 C 35.6 30.2, 34.6 29.6, 35.0 28.6 Z"
  let emberSpark = "M 32.6 31.6 C 33.4 33.0, 34.4 34.1, 35.4 34.9 C 34.2 35.7, 33.2 36.9, 32.5 38.4 C 31.8 36.9, 30.9 35.7, 29.8 34.9 C 30.9 34.0, 31.8 32.9, 32.6 31.6 Z"

  fillGradientSvgPath(mainWing, colors: [indigoStart, indigoMid, indigoEnd], locs: [0.0, 0.52, 1.0], startPt: mapPt(8.0, 12.0), endPt: mapPt(56.0, 52.0))
  fillGradientSvgPath(echoWing, colors: [accentStart, accentEnd], locs: [0.0, 1.0], startPt: mapPt(22.0, 11.0), endPt: mapPt(46.0, 29.0))
  fillGradientSvgPath(wakeWing, colors: [accentStart, accentEnd], locs: [0.0, 1.0], startPt: mapPt(35.0, 29.0), endPt: mapPt(47.0, 10.0))
  fillGradientSvgPath(emberSpark, colors: [emberStart, emberEnd], locs: [0.0, 1.0], startPt: mapPt(30.0, 32.0), endPt: mapPt(35.0, 38.0))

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
let iconsetDir = CommandLine.arguments[3]
try renderIcon(size: 16, outPath: iconsetDir + "/icon_16x16.png")
try renderIcon(size: 32, outPath: iconsetDir + "/icon_16x16@2x.png")
try renderIcon(size: 64, outPath: iconsetDir + "/icon_32x32@2x.png")
try renderIcon(size: 128, outPath: iconsetDir + "/icon_128x128.png")
try renderIcon(size: 1024, outPath: iconsetDir + "/icon_512x512@2x.png")
`;

const result = spawnSync("/usr/bin/swift", ["-", out512, out256, iconsetDir], {
  input: swiftCode,
  encoding: "utf8",
  timeout: 30000,
});
if (result.status !== 0) {
  throw new Error(`Icon generation failed: ${result.stderr || result.stdout}`);
}

if (process.platform === "darwin") {
  copyFileSync(join(iconsetDir, "icon_16x16@2x.png"), join(iconsetDir, "icon_32x32.png"));
  copyFileSync(out256, join(iconsetDir, "icon_128x128@2x.png"));
  copyFileSync(out256, join(iconsetDir, "icon_256x256.png"));
  copyFileSync(out512, join(iconsetDir, "icon_256x256@2x.png"));
  copyFileSync(out512, join(iconsetDir, "icon_512x512.png"));
  const icnsRes = spawnSync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", outIcns], {
    encoding: "utf8",
    timeout: 20000,
  });
  if (icnsRes.status !== 0) {
    throw new Error(`iconutil failed: ${icnsRes.stderr || icnsRes.stdout}`);
  }
}
rmSync(iconsetDir, { recursive: true, force: true });
