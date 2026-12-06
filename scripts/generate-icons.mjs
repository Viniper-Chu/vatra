import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "dist", "icons");
mkdirSync(outDir, { recursive: true });
const out512 = join(outDir, "vatre-icon.png");
const out256 = join(outDir, "vatre-icon-256.png");
const iconsetDir = join(outDir, "Vatre.iconset");
const outIcns = join(outDir, "Vatre.icns");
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

  let mainWing = "M 6.8 16.2 C 6.3 14.9, 9.4 12.1, 11.4 12.4 C 13.8 12.8, 15.6 15.8, 18.2 21.0 C 21.8 28.4, 25.6 35.8, 29.8 41.8 C 30.6 42.9, 31.6 42.9, 32.4 41.6 C 36.8 34.4, 42.6 25.0, 50.8 14.8 C 52.8 12.3, 54.5 10.4, 55.9 9.7 C 56.9 9.2, 58.3 10.2, 57.9 11.3 C 57.1 13.5, 54.6 17.5, 51.4 22.8 C 45.2 33.1, 39.2 43.4, 33.4 51.8 C 31.8 54.1, 29.8 54.9, 27.9 54.3 C 26.2 53.7, 24.8 51.8, 23.1 48.6 C 18.4 39.6, 13.2 29.0, 7.6 18.2 C 7.1 17.2, 7.0 16.7, 6.8 16.2 Z"
  let echoWing = "M 21.2 13.4 C 21.0 12.1, 23.5 10.6, 25.2 11.2 C 26.8 11.8, 28.0 14.2, 29.5 17.8 C 30.8 20.9, 31.8 24.4, 32.4 27.6 C 32.6 28.9, 31.6 29.8, 30.5 29.3 C 29.2 28.7, 27.8 26.8, 26.0 23.4 C 24.1 19.8, 22.2 16.2, 21.4 14.3 C 21.3 13.9, 21.2 13.6, 21.2 13.4 Z"
  let wakeWing = "M 35.2 27.9 C 35.8 25.6, 37.8 21.3, 40.1 17.1 C 41.9 13.8, 43.6 11.5, 44.8 10.8 C 45.6 10.4, 46.6 11.1, 46.2 12.1 C 45.5 13.8, 43.9 16.7, 42.0 20.0 C 39.9 23.5, 38.0 26.7, 36.7 28.7 C 35.9 29.7, 34.8 29.1, 35.2 27.9 Z"

  fillGradientSvgPath(mainWing, colors: [indigoStart, indigoMid, indigoEnd], locs: [0.0, 0.52, 1.0], startPt: mapPt(8.0, 12.0), endPt: mapPt(56.0, 52.0))
  fillGradientSvgPath(echoWing, colors: [accentStart, accentEnd], locs: [0.0, 1.0], startPt: mapPt(22.0, 11.0), endPt: mapPt(46.0, 29.0))
  fillGradientSvgPath(wakeWing, colors: [accentStart, accentEnd], locs: [0.0, 1.0], startPt: mapPt(22.0, 11.0), endPt: mapPt(46.0, 29.0))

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
