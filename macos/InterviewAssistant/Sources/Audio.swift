import AVFoundation
import ScreenCaptureKit

// Keep one bounded FIFO per device. Device callbacks and the packet clock run on the same queue.
struct StereoBuffer {
    var remote = [Int16]()
    var local = [Int16]()
    mutating func append(_ samples: [Int16], mic: Bool) {
        if mic {
            local += samples
            if local.count > 8000 { local.removeFirst(local.count - 8000) }
        } else {
            remote += samples
            if remote.count > 8000 { remote.removeFirst(remote.count - 8000) }
        }
    }
    mutating func packet() -> (Data,Data,Double,Double) {
        var stereo = [Int16](repeating:0,count:3200)
        var mono = [Int16](repeating:0,count:1600)
        var left = 0, right = 0
        for i in 0..<min(remote.count,1600) {
            stereo[2*i] = remote[i]
            mono[i] = remote[i]
            left = max(left,abs(Int(remote[i])))
        }
        for i in 0..<min(local.count,1600) {
            stereo[2*i+1] = local[i]
            right = max(right,abs(Int(local[i])))
        }
        remote.removeFirst(min(remote.count,1600))
        local.removeFirst(min(local.count,1600))
        return (stereo.withUnsafeBytes { Data($0) },mono.withUnsafeBytes { Data($0) },Double(left)/32768,Double(right)/32768)
    }
}

private final class Resampler {
    private var converter: AVAudioConverter?
    private let format = AVAudioFormat(commonFormat:.pcmFormatInt16,sampleRate:16000,channels:1,interleaved:true)!
    func samples(_ buffer: CMSampleBuffer) throws -> [Int16] {
        guard let desc = buffer.formatDescription else { throw Issue("缺少音频格式") }
        let source = AVAudioFormat(cmAudioFormatDescription:desc)
        guard let input = AVAudioPCMBuffer(pcmFormat:source,frameCapacity:AVAudioFrameCount(buffer.numSamples)) else { throw Issue("无法读取音频格式") }
        input.frameLength = input.frameCapacity
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(buffer, at:0,frameCount:Int32(buffer.numSamples),
                into:input.mutableAudioBufferList) == noErr else { throw Issue("音频采样失败") }
        if converter?.inputFormat != source {
            converter = AVAudioConverter(from:source,to:format)
            converter?.downmix = true
        }
        let capacity = AVAudioFrameCount(ceil(Double(input.frameLength)*16000/source.sampleRate))+128
        guard let converter, let out = AVAudioPCMBuffer(pcmFormat:format,frameCapacity:capacity) else { throw Issue("音频格式转换失败") }
        var used = false
        var error: NSError?
        let result = converter.convert(to:out,error:&error) { _,status in
            if used { status.pointee = .noDataNow; return nil }
            used = true
            status.pointee = .haveData
            return input
        }
        if result == .error { throw error ?? NSError(domain:"AudioSense",code:1) }
        return Array(UnsafeBufferPointer(start:out.int16ChannelData![0],count:Int(out.frameLength)))
    }
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label:"AudioSense.capture")
    private var stream: SCStream?
    private var timer: DispatchSourceTimer?
    private var audio = StereoBuffer()
    private let mic = Resampler(), remote = Resampler()
    private var recording: AVAudioFile?
    private var paused = false
    private let packet: (Data,Data,Double,Double) -> Void
    private let failure: (Error) -> Void
    init(packet:@escaping (Data,Data,Double,Double)->Void, failure:@escaping (Error)->Void) {
        self.packet = packet
        self.failure = failure
    }
    func start(pid: pid_t, useMic: Bool, file: URL?) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:false)
        guard let app = content.applications.first(where:{$0.processID == pid}),
              let screen = content.displays.first else { throw Issue("会议应用已退出，请重新选择") }
        if useMic {
            guard await AVCaptureDevice.requestAccess(for:.audio) else { throw Issue("麦克风权限被拒绝，可关闭本人音轨后重试") }
        }
        try Task.checkCancellation()
        let filter = SCContentFilter(display:screen,including:[app],exceptingWindows:[])
        let config = SCStreamConfiguration()
        config.width = 4
        config.height = 4
        config.minimumFrameInterval = CMTime(value:1,timescale:1)
        config.capturesAudio = true
        config.captureMicrophone = useMic
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48000
        config.channelCount = 2
        // No screen output is attached. Only audio samples enter this client.
        let source = SCStream(filter:filter,configuration:config,delegate:self)
        try source.addStreamOutput(self,type:.audio,sampleHandlerQueue:queue)
        if useMic { try source.addStreamOutput(self,type:.microphone,sampleHandlerQueue:queue) }
        if let file {
            let format = AVAudioFormat(commonFormat:.pcmFormatInt16,sampleRate:16000,channels:2,interleaved:true)!
            recording = try AVAudioFile(forWriting:file,settings:format.settings,commonFormat:.pcmFormatInt16,interleaved:true)
        }
        stream = source
        try await source.startCapture()
        let clock = DispatchSource.makeTimerSource(queue:queue)
        clock.schedule(deadline:.now() + .milliseconds(160),repeating:.milliseconds(100))
        clock.setEventHandler { [weak self] in self?.tick() }
        timer = clock
        clock.resume()
    }
    func pause(_ value:Bool) {
        queue.async { self.paused = value; self.audio = StereoBuffer() }
    }
    func stop() async {
        timer?.cancel()
        timer = nil
        try? await stream?.stopCapture()
        stream = nil
        queue.sync { recording = nil; audio = StereoBuffer() }
    }
    func stream(_ stream:SCStream,didStopWithError error:Error) { failure(error) }
    func stream(_ stream:SCStream,didOutputSampleBuffer buffer:CMSampleBuffer,of type:SCStreamOutputType) {
        guard !paused, buffer.isValid, buffer.numSamples > 0 else { return }
        do {
            let mine = type == .microphone
            audio.append(try (mine ? mic : remote).samples(buffer),mic:mine)
        } catch { failure(error) }
    }
    private func tick() {
        let (pcm,mono,a,b) = audio.packet()
        if let file = recording, let buf = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:1600) {
            buf.frameLength = 1600
            pcm.copyBytes(to:UnsafeMutableRawBufferPointer(start:buf.int16ChannelData![0],count:pcm.count))
            do { try file.write(from:buf) } catch { failure(error); return }
        }
        packet(pcm,mono,a,b)
    }
}
