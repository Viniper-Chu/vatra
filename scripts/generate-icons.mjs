import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const masterPath = join(root, "assets", "icons", "vatra-crayon-master.jpg");
if (!existsSync(masterPath)) {
  throw new Error(`Missing icon master artwork: ${masterPath}`);
}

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

func sampleCornerPaperColor(cgImage: CGImage) -> (r: CGFloat, g: CGFloat, b: CGFloat) {
  let w = cgImage.width
  let h = cgImage.height
  let colorSpace = CGColorSpaceCreateDeviceRGB()
  var bytes = [UInt8](repeating: 0, count: w * h * 4)
  guard let ctx = CGContext(
    data: &bytes,
    width: w,
    height: h,
    bitsPerComponent: 8,
    bytesPerRow: w * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else {
    return (0xFA / 255.0, 0xF8 / 255.0, 0xF2 / 255.0)
  }
  ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))

  let margin = min(8, max(0, min(w, h) / 20))
  let patch = min(20, max(1, min(w, h) / 10))
  let cornerOrigins: [(Int, Int)] = [
    (margin, margin),
    (max(0, w - margin - patch), margin),
    (margin, max(0, h - margin - patch)),
    (max(0, w - margin - patch), max(0, h - margin - patch))
  ]

  var sumR = 0.0
  var sumG = 0.0
  var sumB = 0.0
  var count = 0.0

  for (ox, oy) in cornerOrigins {
    for y in oy..<min(h, oy + patch) {
      for x in ox..<min(w, ox + patch) {
        let idx = (y * w + x) * 4
        let a = Double(bytes[idx + 3]) / 255.0
        guard a > 0.5 else { continue }
        sumR += Double(bytes[idx]) / 255.0
        sumG += Double(bytes[idx + 1]) / 255.0
        sumB += Double(bytes[idx + 2]) / 255.0
        count += 1.0
      }
    }
  }

  guard count > 0 else {
    return (0xFA / 255.0, 0xF8 / 255.0, 0xF2 / 255.0)
  }
  return (CGFloat(sumR / count), CGFloat(sumG / count), CGFloat(sumB / count))
}

let masterPath = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: masterPath),
      let srcCG = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("Failed to load master image: \\(masterPath)\\n", stderr)
  exit(1)
}

let paper = sampleCornerPaperColor(cgImage: srcCG)
let paperCG = CGColor(srgbRed: paper.r, green: paper.g, blue: paper.b, alpha: 1.0)
let cropFraction: CGFloat = 0.88
let drawScale: CGFloat = 0.94
let srcW = CGFloat(srcCG.width)
let srcH = CGFloat(srcCG.height)
let side = min(srcW, srcH) * cropFraction
let cropRect = CGRect(
  x: (srcW - side) / 2.0,
  y: (srcH - side) / 2.0,
  width: side,
  height: side
)
let cropped = srcCG.cropping(to: cropRect) ?? srcCG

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
  ctx.interpolationQuality = .high
  ctx.clear(CGRect(x: 0, y: 0, width: canvas, height: canvas))

  // Apple HIG ~828/1024 暖棉白底超椭圆底板
  let bodySize = canvas * (828.0 / 1024.0)
  let inset = (canvas - bodySize) / 2.0
  let cornerR = bodySize * (96.0 / 424.0)
  let bodyRect = CGRect(x: inset, y: inset, width: bodySize, height: bodySize)
  let bgPath = CGPath(roundedRect: bodyRect, cornerWidth: cornerR, cornerHeight: cornerR, transform: nil)

  ctx.saveGState()
  ctx.setShadow(
    offset: CGSize(width: 0, height: -4.0 * scaleFactor),
    blur: 14.0 * scaleFactor,
    color: CGColor(srgbRed: 0.08, green: 0.07, blue: 0.06, alpha: 0.18)
  )
  ctx.setFillColor(paperCG)
  ctx.addPath(bgPath)
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(bgPath)
  ctx.clip()
  ctx.setFillColor(paperCG)
  ctx.fill(bodyRect)

  let drawSize = bodySize * drawScale
  let drawRect = CGRect(
    x: inset + (bodySize - drawSize) / 2.0,
    y: inset + (bodySize - drawSize) / 2.0,
    width: drawSize,
    height: drawSize
  )
  ctx.draw(cropped, in: drawRect)
  ctx.restoreGState()

  // 浅色桌面微弱物理描边，确保暖白超椭圆边界清晰
  let rimLine = max(0.75, 1.5 * scaleFactor)
  let rimHalf = rimLine / 2.0
  let rimRect = CGRect(
    x: inset + rimHalf,
    y: inset + rimHalf,
    width: bodySize - rimLine,
    height: bodySize - rimLine
  )
  let rimPath = CGPath(
    roundedRect: rimRect,
    cornerWidth: cornerR - rimHalf,
    cornerHeight: cornerR - rimHalf,
    transform: nil
  )
  ctx.addPath(rimPath)
  ctx.setStrokeColor(CGColor(srgbRed: 0.12, green: 0.11, blue: 0.10, alpha: 0.085))
  ctx.setLineWidth(rimLine)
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
}

try renderIcon(size: 512, outPath: CommandLine.arguments[2])
try renderIcon(size: 256, outPath: CommandLine.arguments[3])
let iconsetDir = CommandLine.arguments[4]
try renderIcon(size: 16, outPath: iconsetDir + "/icon_16x16.png")
try renderIcon(size: 32, outPath: iconsetDir + "/icon_16x16@2x.png")
try renderIcon(size: 64, outPath: iconsetDir + "/icon_32x32@2x.png")
try renderIcon(size: 128, outPath: iconsetDir + "/icon_128x128.png")
try renderIcon(size: 1024, outPath: iconsetDir + "/icon_512x512@2x.png")
`;

const result = spawnSync("/usr/bin/swift", ["-", masterPath, out512, out256, iconsetDir], {
  input: swiftCode,
  encoding: "utf8",
  timeout: 45000,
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
