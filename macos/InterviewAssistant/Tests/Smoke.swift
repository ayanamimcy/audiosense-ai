import Foundation

@main
struct Smoke {
    @MainActor static func main() async throws {
        var fifo = StereoBuffer()
        fifo.append([5, -9],mic:false)
        fifo.append([-2],mic:true)
        let (pcm,mono,_,_) = fifo.packet()
        precondition(pcm.count == 6400 && mono.count == 3200)
        precondition(Array(pcm.prefix(8)) == [5,0,254,255,247,255,0,0])
        precondition(Array(mono.prefix(4)) == [5,0,247,255])
        var state = Captions()
        state.accept(["type":"partial","id":0,"text":"途中","endMs":100])
        state.accept(["type":"final","id":0,"text":"質問","endMs":300])
        state.accept(["type":"translation","id":0,"text":"问题","endMs":300,"final":true])
        state.accept(["type":"translation","id":0,"text":"迟到","endMs":100,"final":false])
        state.accept(["type":"final","id":1,"text":"答え","track":"self","endMs":450])
        precondition(state.question == "質問" && state.translation == "问题" && state.history.last == "候補者: 答え")
        precondition(spokenText("例です。[qa-1]\n続き。[cv-") == "例です。続き。")
        precondition((try? API("http://remote.example")) == nil)
        print("Stereo, timing, attribution, server policy OK")
        guard let email = ProcessInfo.processInfo.environment["TEST_EMAIL"], let pass = readLine() else { return }
        let api = try API("http://localhost:3001")
        try await api.login(email,pass)
        let work = try object(await api.send(api.request("workspaces")))
        let id = work["currentWorkspaceId"] as! String
        let rows = try JSONDecoder().decode([Entry].self,from:await api.send(api.request("interview/profiles?workspaceId="+id)))
        guard let demo = rows.first(where:{$0.name == "Demo · 架空の図書館プロジェクト"}),
              demo.script?.contains("返却通知") == true else { throw Issue("Demo fixture missing") }
        let scope = try JSONDecoder().decode([String:String].self,from:await api.send(api.request("interview/session","POST",demo.identity)))
        do {
            if let path = ProcessInfo.processInfo.environment["TEST_PCM"] {
                let audio = try Data(contentsOf: URL(fileURLWithPath:path))
                let ws = try api.socket(scope,translate:true)
                ws.resume()
                defer { ws.cancel(with:.normalClosure,reason:nil) }
                func event() async throws -> JSON {
                    switch try await ws.receive() {
                    case .string(let s): return try object(Data(s.utf8))
                    case .data(let d): return try object(d)
                    @unknown default: throw Issue("Unknown frame")
                    }
                }
                let first = try await event()
                print(first)
                guard first["type"] as? String == "ready" else { throw Issue("Not ready") }
                var tracks = StereoBuffer()
                for start in stride(from:0,to:audio.count+96000,by:3200) {
                    if start < audio.count {
                        tracks.append(audio[start..<min(audio.count,start+3200)].withUnsafeBytes { Array($0.bindMemory(to:Int16.self)) },mic:false)
                    }
                    try await ws.send(.data(tracks.packet().0))
                    try await Task.sleep(nanoseconds:100_000_000)
                }
                var captions = Captions()
                while !captions.final || captions.translation.isEmpty {
                    let update = try await event()
                    print(update)
                    captions.accept(update)
                }
                print("ASR:",try await api.recognize(audio,scope))
            }
            var result = "", cited: [String] = []
            try await api.answer(["heard":"図書館アプリで何を担当しましたか？","application":demo.name,"scope":scope,"generate":true,"context":""]) { raw,texts in
                result = spokenText(raw)
                cited = texts
            }
            print("SSE:",result)
            guard !result.isEmpty else { throw Issue("No answer") }
            guard !cited.isEmpty else { throw Issue("Cited material missing") }
        } catch {
            _ = try? await api.send(api.request("interview/session","DELETE",scope))
            await api.logout()
            throw error
        }
        _ = try await api.send(api.request("interview/session","DELETE",scope))
        await api.logout()
        print("Login, profile, draft, logout OK")
    }
}
