// The HEIC test fixtures (tests/fixtures/heic), written with Apple's own HEIC encoder as an iPhone writes them
// (tile grids above 512 px, Display P3 profile, irot/imir for the orientation). macOS only:
//   swiftc -O -o /tmp/mkheic scripts/make-heic-fixture.swift
//   /tmp/mkheic <out.heic> <width> <height> <orientation 1-8> <p3|srgb>
// Stored pixels: mid grey with a horizontal gradient; a colour patch (0.8,0.4,0.2) in the given space
// at the STORED top-left (20% x 20%), and a pure green 5% block at the stored bottom-right.
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let a = CommandLine.arguments
guard a.count == 6, let w = Int(a[2]), let h = Int(a[3]), let o = Int(a[4]) else {
  print("usage: mkheic out.heic w h orientation p3|srgb"); exit(2)
}
let space = a[5] == "p3" ? CGColorSpace(name: CGColorSpace.displayP3)! : CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
// CG origin is bottom-left; flip so y=0 is the top row.
ctx.translateBy(x: 0, y: CGFloat(h)); ctx.scaleBy(x: 1, y: -1)
let steps = 64
for i in 0..<steps {
  let v = 0.3 + 0.4 * Double(i) / Double(steps - 1)
  ctx.setFillColor(CGColor(colorSpace: space, components: [v, v, v, 1])!)
  ctx.fill(CGRect(x: Double(w) * Double(i) / Double(steps), y: 0, width: Double(w) / Double(steps) + 1, height: Double(h)))
}
ctx.setFillColor(CGColor(colorSpace: space, components: [0.8, 0.4, 0.2, 1])!)
ctx.fill(CGRect(x: 0, y: 0, width: Double(w) * 0.2, height: Double(h) * 0.2))
ctx.setFillColor(CGColor(colorSpace: space, components: [0, 1, 0, 1])!)
ctx.fill(CGRect(x: Double(w) * 0.95, y: Double(h) * 0.95, width: Double(w) * 0.05, height: Double(h) * 0.05))
let img = ctx.makeImage()!
let url = URL(fileURLWithPath: a[1]) as CFURL
guard let dest = CGImageDestinationCreateWithURL(url, "public.heic" as CFString, 1, nil) else { print("no heic encoder"); exit(1) }
let props: [CFString: Any] = [kCGImagePropertyOrientation: o, kCGImageDestinationLossyCompressionQuality: 0.9]
CGImageDestinationAddImage(dest, img, props as CFDictionary)
if !CGImageDestinationFinalize(dest) { print("finalize failed"); exit(1) }
print("ok")
