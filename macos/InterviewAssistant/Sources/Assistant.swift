import SwiftUI
import AVFoundation

struct Captions {
    var question = "", translation = ""
    var id = -1, end = -1, translated = -1
    var final = false
    var history: [String] = []
    mutating func accept(_ event: JSON) {
        guard let type = event["type"] as? String, let key = event["id"] as? Int,
              let time = event["endMs"] as? Int else { return }
        let text = event["text"] as? String ?? ""
        if type == "translation" {
            if key == id, time <= end, time >= translated, event["final"] as? Bool == final {
                translated = time
                translation = text
            }
            return
        }
        let mine = event["track"] as? String == "self"
        if type == "final" && !text.isEmpty {
            history.append((mine ? "候補者: " : "面接官: ") + text)
            history = Array(history.suffix(18))
        }
        guard !mine, time >= end, type == "partial" || type == "final" else { return }
        if key != id || type == "final" { translation = ""; translated = -1 }
        id = key
        question = text
        end = time
        final = type == "final"
    }
}

func spokenText(_ raw: String) -> String {
    let lines = raw.components(separatedBy:.newlines)
    let abstain = raw.hasPrefix("資料なし") || raw.hasPrefix("聞き取り不明")
    return (abstain ? Array(lines.prefix(1)) : lines).map {
        $0.replacingOccurrences(of:"[\\[［][^\\]］]*(?:[\\]］]|$)",with:"",options:.regularExpression)
          .trimmingCharacters(in:CharacterSet(charactersIn:"・- *\t"))
    }.joined()
}

@MainActor
final class Assistant: ObservableObject {
    @Published var server = UserDefaults.standard.string(forKey:"server") ?? "http://localhost:3001"
    @Published var email = UserDefaults.standard.string(forKey:"email") ?? ""
    @Published var question = ""
    @Published var showSources = false
    @Published var password = ""
    @Published var spaces: [Entry] = []
    @Published var profiles: [Entry] = []
    @Published var space = ""
    @Published var profile = ""
    @Published var apps: [NSRunningApplication] = []
    @Published var pid: pid_t = 0
    @Published var mic = true
    @Published var translate = true
    @Published var generate = false
    @Published var save = false
    @Published var connected = false
    @Published var busy = false
    @Published var running = false
    @Published var paused = false
    @Published var status = ""
    @Published var provider = ""
    @Published var hotkeyWarning = ""
    @Published var captions = Captions()
    @Published var answer = ""
    @Published var notice = ""
    @Published var sources = ""
    @Published var levels = [0.0,0.0]
    @Published var pinned = false
    var showPanel: () -> Void = {}
    var showSettings: () -> Void = {}
    private var api: API?
    private var scope: [String:String]?
    private var capture: Capture?
    private var ws: URLSessionWebSocketTask?
    private var packets: AsyncStream<Data>.Continuation?
    private var sessionTask: Task<Void,Never>?
    private var draftTask: Task<Void,Never>?
    private var generation = UUID()
    private var recent: [Data] = []
    private var active: Entry?
    private var ending = false
    @Published var practice = false
    private var ready = false

    func refreshApps() {
        apps = NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular && $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
        }.sorted { ($0.localizedName ?? "") < ($1.localizedName ?? "") }
        if !apps.contains(where:{$0.processIdentifier == pid}) { pid = 0 }
    }
    func login() {
        guard !busy else { return }
        busy = true
        status = "正在连接…"
        let secret = password
        password = ""
        Task {
            defer { busy = false }
            do {
                let client = try API(server)
                try await client.login(email,secret)
                api = client
                let config = try object(await client.send(client.request("interview/config")))
                provider = (config["host"] as? String).map { "\(config["model"] as? String ?? "") · \($0)" } ?? ""
                let data = try object(await client.send(client.request("workspaces")))
                spaces = try JSONDecoder().decode([Entry].self,from:encode(data["workspaces"] ?? []))
                space = data["currentWorkspaceId"] as? String ?? spaces.first?.id ?? ""
                connected = true
                UserDefaults.standard.set(client.origin,forKey:"server")
                UserDefaults.standard.set(email,forKey:"email")
                refreshApps()
                try await loadProfiles()
            } catch {
                status = error.localizedDescription
                if !connected { await api?.logout(); api = nil }
            }
        }
    }
    func changeSpace(_ id:String) {
        guard !busy, !running else { return }
        space = id
        busy = true
        Task {
            defer { busy = false }
            do { try await loadProfiles() } catch { status = error.localizedDescription }
        }
    }
    private func loadProfiles() async throws {
        profiles = []
        profile = ""
        generate = false
        guard let api else { return }
        let data = try await api.send(api.request("interview/profiles?workspaceId=" + space))
        profiles = try JSONDecoder().decode([Entry].self,from:data)
        status = profiles.isEmpty ? "请先在 Web 端添加面试资料，再刷新。" : "请选择面试资料和会议应用"
    }
    func logout() {
        guard !running, !busy else { return }
        let old = api
        api = nil
        connected = false
        profiles = []
        spaces = []
        status = ""
        Task { await old?.logout() }
    }
    func tryQuestion(_ text: String) {
        guard !running, !busy, let api, let entry = profiles.first(where:{$0.id == profile}) else { return }
        practice = true
        running = true
        active = entry
        status = "文字试答"
        captions.question = text
        notice = "正在准备…"
        showPanel()
        sessionTask = Task {
            do {
                let session = try await api.send(api.request("interview/session","POST",entry.identity))
                let binding = try JSONDecoder().decode([String:String].self,from:session)
                scope = binding
                try Task.checkCancellation()
                ready = true
                draft()
                while !Task.isCancelled { try await Task.sleep(for:.seconds(60)) }
            } catch {
                if !ending { status = error.localizedDescription }
            }
            await finish(api)
        }
    }
    func start() {
        guard let api, let entry = profiles.first(where:{$0.id == profile}), pid != 0, !running, !busy else { return }
        var file: URL?
        if save {
            let dialog = NSSavePanel()
            dialog.allowedContentTypes = [.wav]
            dialog.nameFieldStringValue = "Interview-\(Int(Date().timeIntervalSince1970)).wav"
            guard dialog.runModal() == .OK else { return }
            file = dialog.url
        }
        active = entry
        running = true
        status = "等待字幕服务，准备模型…"
        showPanel()
        sessionTask = Task { [self] in
            do {
                let session = try await api.send(api.request("interview/session","POST",entry.identity))
                let binding = try JSONDecoder().decode([String:String].self,from:session)
                scope = binding
                try Task.checkCancellation()
                let socket = try api.socket(binding,translate:translate)
                ws = socket
                socket.resume()
                let first = try await receive(socket)
                guard first["type"] as? String == "ready" else { throw Issue("字幕服务未就绪") }
                try Task.checkCancellation()
                status = "正在申请音频权限…"
                let input = Capture(packet:{ [weak self] pcm,mono,a,b in
                    Task { @MainActor in self?.push(pcm,mono,a,b) }
                },failure:{ [weak self] error in
                    Task { @MainActor in self?.stop(error.localizedDescription) }
                })
                capture = input
                let (stream, writer) = AsyncStream<Data>.makeStream(bufferingPolicy:.bufferingNewest(60))
                packets = writer
                let sender = Task {
                    do {
                        for await packet in stream { try await socket.send(.data(packet)) }
                    } catch { if !Task.isCancelled { self.stop("音频连接中断") } }
                }
                defer { writer.finish(); sender.cancel() }
                // Permission dialogs can outlast the runtime's 30-second idle deadline.
                let keepAlive = Task {
                    while !Task.isCancelled {
                        writer.yield(Data(count:6400))
                        try await Task.sleep(for:.milliseconds(100))
                    }
                }
                defer { keepAlive.cancel() }
                try await input.start(pid:pid,useMic:mic,file:file)
                keepAlive.cancel()
                try Task.checkCancellation()
                ready = true
                status = save ? "录音中" : "实时字幕"
                Task { _ = try? await api.send(api.request("interview/prepare","POST",entry.identity)) }
                while !Task.isCancelled {
                    let event = try await receive(socket)
                    if !paused { captions.accept(event) }
                }
            } catch {
                if !ending {
                    status = ws?.closeCode.rawValue == 1013 ? "字幕服务占用中，请结束网页面试后重试" : error.localizedDescription
                }
            }
            await finish(api)
        }
    }
    private func receive(_ socket: URLSessionWebSocketTask) async throws -> JSON {
        switch try await socket.receive() {
        case .string(let text): return try object(Data(text.utf8))
        case .data(let data): return try object(data)
        @unknown default: throw Issue("字幕消息无法读取")
        }
    }
    private func push(_ stereo:Data,_ mono:Data,_ left:Double,_ right:Double) {
        guard ready, !ending else { return }
        if case .dropped = packets?.yield(paused ? Data(count:6400) : stereo) {
            notice = "网络积压，部分字幕可能缺失"
        }
        guard !paused else { return }
        levels = [left,right]
        recent.append(mono)
        if recent.count > 300 { recent.removeFirst() }
    }
    func pause() {
        guard ready, !ending else { return }
        paused.toggle()
        capture?.pause(paused)
        if paused {
            cancelAnswer()
            recent.removeAll()
            levels = [0,0]
            notice = ""
        }
    }
    private func cancelAnswer() {
        generation = UUID()
        draftTask?.cancel()
        draftTask = nil
    }
    func draft() {
        guard ready, !ending, !paused, let api, let scope, let entry = active else { return }
        guard !pinned else { notice = "请先取消固定"; return }
        guard practice || !recent.isEmpty else { notice = "等待会议声音"; return }
        cancelAnswer()
        let id = generation
        let audio = recent.reduce(into:Data()) { $0.append($1) }
        let context = captions.history.joined(separator:"\n")
        answer = ""
        sources = ""
        notice = "正在识别问题…"
        draftTask = Task {
            do {
                let heard = practice ? captions.question : try await api.recognize(audio,scope)
                guard generation == id else { return }
                notice = generate ? "正在生成…" : "正在匹配…"
                let input: JSON = ["scope":scope,"application":entry.name,"heard":heard,"context":context,"generate":generate]
                try await api.answer(input) { raw, ids in
                    guard self.generation == id else { return }
                    self.answer = spokenText(raw)
                    self.sources = ids.compactMap { entry.source($0) }.joined(separator:"\n\n")
                }
                guard generation == id else { return }
                notice = answer.isEmpty ? (sources.isEmpty ? "未找到匹配资料" : "参考原稿") : ""
            } catch { if generation == id { notice = error.localizedDescription } }
        }
    }
    func stop(_ message:String = "面试已结束") {
        guard running, !ending else { return }
        ending = true
        status = message
        cancelAnswer()
        sessionTask?.cancel()
        ws?.cancel(with:.normalClosure,reason:nil)
    }
    private func finish(_ client: API) async {
        ending = true
        ready = false
        cancelAnswer()
        packets?.finish()
        ws?.cancel(with:.normalClosure,reason:nil)
        await capture?.stop()
        if let scope {
            Task { _ = try? await client.send(client.request("interview/session","DELETE",scope)) }
        }
        capture = nil
        active = nil
        sessionTask = nil
        ws = nil
        packets = nil
        scope = nil
        captions = Captions()
        recent = []
        levels = [0,0]
        answer = ""
        sources = ""
        notice = ""
        paused = false
        pinned = false
        ending = false
        practice = false
        running = false
        showSettings()
    }
}
