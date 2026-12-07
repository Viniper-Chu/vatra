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

  // Apple HIG ~828/1024 深曜石海军蓝圆角底板（四角留足透明边距）
  let bodySize = canvas * (828.0 / 1024.0)
  let inset = (canvas - bodySize) / 2.0
  let cornerR = bodySize * (96.0 / 424.0)
  let rect = CGRect(x: inset, y: inset, width: bodySize, height: bodySize)
  let bgPath = CGPath(roundedRect: rect, cornerWidth: cornerR, cornerHeight: cornerR, transform: nil)

  ctx.saveGState()
  ctx.setShadow(
    offset: CGSize(width: 0, height: -4.0 * scaleFactor),
    blur: 14.0 * scaleFactor,
    color: CGColor(srgbRed: 0.03, green: 0.05, blue: 0.12, alpha: 0.34)
  )
  ctx.setFillColor(CGColor(srgbRed: 0x0B / 255.0, green: 0x0F / 255.0, blue: 0x17 / 255.0, alpha: 1.0))
  ctx.addPath(bgPath)
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(bgPath)
  ctx.clip()
  let topBg = CGColor(srgbRed: 0x0B / 255.0, green: 0x0F / 255.0, blue: 0x17 / 255.0, alpha: 1.0)
  let midBg = CGColor(srgbRed: 0x11 / 255.0, green: 0x18 / 255.0, blue: 0x27 / 255.0, alpha: 1.0)
  let botBg = CGColor(srgbRed: 0x17 / 255.0, green: 0x23 / 255.0, blue: 0x3B / 255.0, alpha: 1.0)
  var bgLocs: [CGFloat] = [0.0, 0.55, 1.0]
  if let grad = CGGradient(colorsSpace: colorSpace, colors: [topBg, midBg, botBg] as CFArray, locations: &bgLocs) {
    ctx.drawLinearGradient(
      grad,
      start: CGPoint(x: inset, y: inset + bodySize),
      end: CGPoint(x: inset + bodySize, y: inset),
      options: []
    )
  }
  let glowCenter = CGPoint(x: inset + bodySize * 0.62, y: inset + bodySize * 0.54)
  let glowInner = CGColor(srgbRed: 0xF9 / 255.0, green: 0x73 / 255.0, blue: 0x16 / 255.0, alpha: 0.22)
  let glowOuter = CGColor(srgbRed: 0xF9 / 255.0, green: 0x73 / 255.0, blue: 0x16 / 255.0, alpha: 0.0)
  var glowLocs: [CGFloat] = [0.0, 1.0]
  if let rad = CGGradient(colorsSpace: colorSpace, colors: [glowInner, glowOuter] as CFArray, locations: &glowLocs) {
    ctx.drawRadialGradient(rad, startCenter: glowCenter, startRadius: 0, endCenter: glowCenter, endRadius: bodySize * 0.52, options: [])
  }
  ctx.restoreGState()

  // 细微冷银高光内描边
  let rimInset = inset + 1.2 * scaleFactor
  let rimRect = CGRect(
    x: rimInset,
    y: rimInset,
    width: bodySize - 2.4 * scaleFactor,
    height: bodySize - 2.4 * scaleFactor
  )
  let rimPath = CGPath(
    roundedRect: rimRect,
    cornerWidth: cornerR - 1.2 * scaleFactor,
    cornerHeight: cornerR - 1.2 * scaleFactor,
    transform: nil
  )
  ctx.addPath(rimPath)
  ctx.setStrokeColor(CGColor(srgbRed: 0xE2 / 255.0, green: 0xE8 / 255.0, blue: 0xF0 / 255.0, alpha: 0.15))
  ctx.setLineWidth(2.4 * scaleFactor)
  ctx.strokePath()

  // 居中映射 64x64 双面建筑风 V 标志
  let markBox = bodySize * 0.80
  let markOrigin = (canvas - markBox) / 2.0
  let s = markBox / 64.0
  func mapPt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    return CGPoint(x: markOrigin + x * s, y: canvas - (markOrigin + y * s))
  }

  let silverStart = CGColor(srgbRed: 0xF8 / 255.0, green: 0xFA / 255.0, blue: 0xFC / 255.0, alpha: 1.0)
  let silverMid = CGColor(srgbRed: 0xCB / 255.0, green: 0xD5 / 255.0, blue: 0xE1 / 255.0, alpha: 1.0)
  let silverEnd = CGColor(srgbRed: 0x94 / 255.0, green: 0xA3 / 255.0, blue: 0xB8 / 255.0, alpha: 1.0)
  let flameStart = CGColor(srgbRed: 0xFE / 255.0, green: 0xD7 / 255.0, blue: 0xAA / 255.0, alpha: 1.0)
  let flameMid = CGColor(srgbRed: 0xFB / 255.0, green: 0x92 / 255.0, blue: 0x3C / 255.0, alpha: 1.0)
  let flameEnd = CGColor(srgbRed: 0xEA / 255.0, green: 0x58 / 255.0, blue: 0x0C / 255.0, alpha: 1.0)
  let ribStart = CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.26)
  let ribEnd = CGColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.08)
  let edgeStart = CGColor(srgbRed: 0xFF / 255.0, green: 0xF7 / 255.0, blue: 0xED / 255.0, alpha: 0.36)
  let edgeEnd = CGColor(srgbRed: 0xFF / 255.0, green: 0xF7 / 255.0, blue: 0xED / 255.0, alpha: 0.08)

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
      case "L":
        if i + 1 < tokens.count, let x = Double(tokens[i]), let y = Double(tokens[i + 1]) {
          filled.addLine(to: mapPt(CGFloat(x), CGFloat(y)))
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

  let leftWing = "M 9.5 13.0 L 21.6 13.0 L 31.8 39.2 L 26.8 51.6 L 23.8 51.6 L 9.5 13.0 Z"
  let leftRib = "M 11.4 13.0 L 14.2 13.0 L 26.4 45.2 L 24.4 49.4 L 11.4 13.0 Z"
  let flameWing = "M 42.4 12.2 L 54.5 12.2 L 36.2 52.4 C 34.9 54.8, 32.8 55.6, 30.8 54.8 C 29.3 54.2, 28.4 52.8, 29.2 50.8 L 42.4 12.2 Z"
  let flameSpecular = "M 51.4 12.2 L 54.5 12.2 L 36.8 51.1 L 34.9 52.0 L 51.4 12.2 Z"

  fillGradientSvgPath(leftWing, colors: [silverStart, silverMid, silverEnd], locs: [0.0, 0.55, 1.0], startPt: mapPt(12.0, 12.0), endPt: mapPt(31.0, 54.0))
  fillGradientSvgPath(leftRib, colors: [ribStart, ribEnd], locs: [0.0, 1.0], startPt: mapPt(11.4, 13.0), endPt: mapPt(26.0, 49.0))
  fillGradientSvgPath(flameWing, colors: [flameStart, flameMid, flameEnd], locs: [0.0, 0.42, 1.0], startPt: mapPt(54.0, 11.0), endPt: mapPt(30.0, 53.0))
  fillGradientSvgPath(flameSpecular, colors: [edgeStart, edgeEnd], locs: [0.0, 1.0], startPt: mapPt(53.0, 12.0), endPt: mapPt(35.0, 52.0))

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
