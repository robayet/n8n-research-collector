import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

let media = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let output = media.appendingPathComponent("demo.mp4")
let width = 1280
let height = 720
let fps: Int32 = 5
let timings = [("intro", 6), ("review", 8), ("issue", 8), ("audit", 8), ("tests", 7)]

func frame(_ name: String) throws -> CVPixelBuffer {
    let url = media.appendingPathComponent(name + ".png")
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
          image.width == width, image.height == height else {
        throw CocoaError(.fileReadCorruptFile, userInfo: [NSURLErrorKey: url])
    }
    var result: CVPixelBuffer?
    let options = [kCVPixelBufferCGImageCompatibilityKey: true, kCVPixelBufferCGBitmapContextCompatibilityKey: true]
    guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32ARGB, options as CFDictionary, &result) == kCVReturnSuccess,
          let buffer = result else { throw CocoaError(.coderInvalidValue) }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue)
    else { throw CocoaError(.coderInvalidValue) }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return buffer
}

let frames = try timings.map { (try frame($0.0), $0.1 * Int(fps)) }
let temporary = media.appendingPathComponent(".demo-\(UUID().uuidString).mp4")
defer { if FileManager.default.fileExists(atPath: temporary.path) { try? FileManager.default.removeItem(at: temporary) } }
let writer = try AVAssetWriter(outputURL: temporary, fileType: .mp4)
writer.shouldOptimizeForNetworkUse = true
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
])
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input)
guard writer.canAdd(input) else { throw CocoaError(.featureUnsupported) }
writer.add(input)
guard writer.startWriting() else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
writer.startSession(atSourceTime: .zero)
let completed = DispatchSemaphore(value: 0)
var slide = 0
var withinSlide = 0
var index: Int64 = 0
input.requestMediaDataWhenReady(on: DispatchQueue(label: "portfolio-video")) {
    while input.isReadyForMoreMediaData && slide < frames.count {
        if !adaptor.append(frames[slide].0, withPresentationTime: CMTime(value: index, timescale: fps)) {
            writer.cancelWriting()
            completed.signal()
            return
        }
        index += 1
        withinSlide += 1
        if withinSlide == frames[slide].1 {
            slide += 1
            withinSlide = 0
        }
    }
    if slide == frames.count {
        writer.endSession(atSourceTime: CMTime(value: index, timescale: fps))
        input.markAsFinished()
        writer.finishWriting { completed.signal() }
    }
}
guard completed.wait(timeout: .now() + 60) == .success, writer.status == .completed else {
    throw writer.error ?? CocoaError(.fileWriteUnknown)
}
if FileManager.default.fileExists(atPath: output.path) {
    _ = try FileManager.default.replaceItemAt(output, withItemAt: temporary)
} else {
    try FileManager.default.moveItem(at: temporary, to: output)
}
print("MP4 encoded: \(index) frames, \(Double(index) / Double(fps)) seconds")
