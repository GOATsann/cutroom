// cutroom-sdrcopy: the macOS preview copy of an HDR file, made by Apple's own engine.
//
// Reads a video frame by frame through AVFoundation as SDR BT.709 pictures (AVFoundation does the
// HDR to SDR conversion, the one QuickTime shows) and writes them as H.264, picture only, each
// frame at the time AVFoundation gave it. Cutroom then checks the frame times against the
// original and adds the sound and the sRGB tag with ffmpeg (src/main/appleCopy.ts).
//
// AVAssetExportSession is NOT used: its presets wrote corrupt, blocky pictures on 8-bit HLG clips.
//
// Usage: cutroom-sdrcopy <in> <out> <shortSide> <bitsPerSecond> [realtime] [range <start> <end> <timescale>]
//   range: only the frames from <start> up to (not including) <end>, both in ticks of <timescale>
//   per second (an SDR export's copy of the part of a file the timeline uses). Every frame keeps
//   its own time in the file: the copy starts with empty time up to its first frame.
//        cutroom-sdrcopy --version
// stdout: "progress <seconds>" about twice a second, then "done frames <n> size <w>x<h>".
// Exit 0 when the whole file was written; anything else is a failure (the reason on stderr).
import AVFoundation
import Foundation

let version = "cutroom-sdrcopy 1"

func fail(_ message: String, _ code: Int32 = 1) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}

setvbuf(stdout, nil, _IOLBF, 0)
let a = CommandLine.arguments
if a.count == 2 && a[1] == "--version" {
  print(version)
  exit(0)
}
guard a.count >= 5, let short = Double(a[3]), short >= 16, let bitrate = Int(a[4]), bitrate > 0 else {
  fail("usage: cutroom-sdrcopy <in> <out> <shortSide> <bitsPerSecond> [realtime] [range <start> <end> <timescale>]", 2)
}
var realtime = false
var range: CMTimeRange? = nil
var i = 5
while i < a.count {
  if a[i] == "realtime" {
    realtime = true
    i += 1
  } else if a[i] == "range", i + 3 < a.count, let from = Int64(a[i + 1]), let to = Int64(a[i + 2]), let scale = Int32(a[i + 3]), scale > 0, from >= 0, to > from {
    range = CMTimeRange(start: CMTime(value: from, timescale: scale), end: CMTime(value: to, timescale: scale))
    i += 4
  } else {
    fail("usage: cutroom-sdrcopy <in> <out> <shortSide> <bitsPerSecond> [realtime] [range <start> <end> <timescale>]", 2)
  }
}

let asset = AVURLAsset(url: URL(fileURLWithPath: a[1]))
guard let track = asset.tracks(withMediaType: .video).first else { fail("no video track") }

// The picture as it is shown (rotation applied), made small: at most `short` on the short side,
// never larger than the file, even sizes.
let shown = CGRect(origin: .zero, size: track.naturalSize).applying(track.preferredTransform)
let w0 = Double(abs(shown.width)), h0 = Double(abs(shown.height))
guard w0 >= 2, h0 >= 2 else { fail("no picture size") }
let s = min(1, short / min(w0, h0))
let W = max(2, Int((w0 * s / 2).rounded()) * 2), H = max(2, Int((h0 * s / 2).rounded()) * 2)

let color: [String: Any] = [
  AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
  AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
  AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
]

let reader: AVAssetReader
do { reader = try AVAssetReader(asset: asset) } catch { fail("reader: \(error.localizedDescription)") }

// A video composition is what makes AVFoundation render each frame to BT.709 (its tone map).
let comp = AVMutableVideoComposition(propertiesOf: asset)
comp.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
comp.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
comp.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
comp.renderSize = CGSize(width: W, height: H)
let ins = AVMutableVideoCompositionInstruction()
ins.timeRange = CMTimeRange(start: .zero, duration: asset.duration)
let li = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
var t = track.preferredTransform
t = t.concatenating(CGAffineTransform(translationX: -shown.minX, y: -shown.minY))
t = t.concatenating(CGAffineTransform(scaleX: CGFloat(Double(W) / w0), y: CGFloat(Double(H) / h0)))
li.setTransform(t, at: .zero)
ins.layerInstructions = [li]
comp.instructions = [ins]

let out = AVAssetReaderVideoCompositionOutput(
  videoTracks: [track],
  videoSettings: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    AVVideoColorPropertiesKey: color,
  ])
out.videoComposition = comp
out.alwaysCopiesSampleData = false
guard reader.canAdd(out) else { fail("reader: cannot read this video") }
reader.add(out)
if let r = range { reader.timeRange = r }

try? FileManager.default.removeItem(atPath: a[2])
let writer: AVAssetWriter
do { writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: a[2]), fileType: .mp4) } catch { fail("writer: \(error.localizedDescription)") }
let win = AVAssetWriterInput(
  mediaType: .video,
  outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: W,
    AVVideoHeightKey: H,
    AVVideoColorPropertiesKey: color,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: bitrate,
      AVVideoMaxKeyFrameIntervalKey: 12,
      AVVideoAllowFrameReorderingKey: false,
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
    ] as [String: Any],
  ])
win.expectsMediaDataInRealTime = false
// The file's own time scale, so every frame time is kept exactly.
win.mediaTimeScale = track.naturalTimeScale
guard writer.canAdd(win) else { fail("writer: cannot write H.264 here") }
writer.add(win)
// A part of the file keeps its frames' own times (empty time before the first one): the movie's
// time scale is the track's, so that empty time is exact too.
if range != nil { writer.movieTimeScale = track.naturalTimeScale }

guard reader.startReading() else { fail("reader: \(reader.error?.localizedDescription ?? "could not start")") }
guard writer.startWriting() else { fail("writer: \(writer.error?.localizedDescription ?? "could not start")") }
writer.startSession(atSourceTime: .zero)

var n = 0
var lastReport = Date.distantPast
let started = Date()
while let sb = out.copyNextSampleBuffer() {
  while !win.isReadyForMoreMediaData {
    if writer.status != .writing { fail("writer: \(writer.error?.localizedDescription ?? "stopped")") }
    usleep(1000)
  }
  let at = CMSampleBufferGetPresentationTimeStamp(sb).seconds
  if realtime {
    let ahead = at - Date().timeIntervalSince(started)
    if ahead > 0 { usleep(UInt32(min(ahead, 5) * 1_000_000)) }
  }
  if !win.append(sb) { fail("writer: \(writer.error?.localizedDescription ?? "could not write a frame")") }
  n += 1
  if Date().timeIntervalSince(lastReport) >= 0.5 {
    lastReport = Date()
    print("progress \(String(format: "%.3f", at))")
  }
}
if reader.status != .completed { fail("reader: \(reader.error?.localizedDescription ?? "stopped early")") }
win.markAsFinished()
let sem = DispatchSemaphore(value: 0)
writer.finishWriting { sem.signal() }
sem.wait()
if writer.status != .completed { fail("writer: \(writer.error?.localizedDescription ?? "could not finish")") }
if n == 0 { fail("no frames") }
print("done frames \(n) size \(W)x\(H)")
