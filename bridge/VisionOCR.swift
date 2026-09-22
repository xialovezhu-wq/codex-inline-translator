import Foundation
import Vision
import ImageIO

func recognize(_ path: String) throws -> [String: Any] {
    let start = Date()
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw NSError(domain: "LocalOCR", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法读取图片"])
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.automaticallyDetectsLanguage = true
    request.minimumTextHeight = 0.001
    let languages = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = languages
    var lines: [[String: Any]] = []
    let core = (image.height > 1800 && image.height > image.width * 2) ? min(840, max(512, image.width)) : image.height
    for top in stride(from: 0, to: image.height, by: core) {
        let low = max(0, top - 80), high = min(image.height, top + core + 80)
        guard let tile = image.cropping(to: CGRect(x: 0, y: low, width: image.width, height: high-low)) else { continue }
        let handler = VNImageRequestHandler(cgImage: tile, options: [:])
        try handler.perform([request])
        for observation in request.results ?? [] {
            guard let candidate = observation.topCandidates(1).first else { continue }
            let rect = observation.boundingBox
            let y = Double(low) + (1 - rect.maxY) * Double(tile.height)
            let height = rect.height * Double(tile.height)
            let center = y + height / 2
            if center < Double(top) || center >= Double(min(image.height,top+core)) { continue }
            lines.append(["text":candidate.string,"confidence":candidate.confidence,
                          "box":["x":rect.minX * Double(image.width),"y":y,
                                 "width":rect.width * Double(image.width),"height":height]])
        }
    }
    return ["engine": "Apple Vision", "automaticLanguage": true,
            "languages": languages, "width": image.width, "height": image.height,
            "elapsedMs": Date().timeIntervalSince(start) * 1000, "lines": lines]
}

do {
    guard CommandLine.arguments.count == 2 else {
        throw NSError(domain: "LocalOCR", code: 2, userInfo: [NSLocalizedDescriptionKey: "需要一个图片路径"])
    }
    let result = try recognize(CommandLine.arguments[1])
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
} catch {
    let data = (try? JSONSerialization.data(withJSONObject: ["error": error.localizedDescription, "code": (error as NSError).domain == "LocalOCR" && (error as NSError).code == 1 ? "OCR_INVALID_IMAGE" : "OCR_FAILED"])) ?? Data()
    FileHandle.standardOutput.write(data)
    exit(1)
}
