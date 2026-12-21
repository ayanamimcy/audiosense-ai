import Foundation

typealias JSON = [String: Any]
struct Issue: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
func encode(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value) }
func object(_ data: Data) throws -> JSON {
    guard let value = try JSONSerialization.jsonObject(with: data) as? JSON else { throw Issue("服务器返回格式错误") }
    return value
}
struct Entry: Identifiable, Decodable {
    let id: String
    let name: String
    let revision: String?
    let workspaceId: String?
    let script: String?
    let resume: String?

    var identity: [String:String] {
        ["id":id, "workspaceId":workspaceId ?? "", "revision":revision ?? ""]
    }
    func source(_ key: String) -> String? {
        guard let n = Int(key.dropFirst(3)), n > 0 else { return nil }
        if key.hasPrefix("qa-") {
            let sections = ("\n" + (script ?? "")).components(separatedBy: "\n# ")
            return sections.indices.contains(n) ? sections[n] : nil
        }
        if key.hasPrefix("cv-") {
            let lines = (resume ?? "").replacingOccurrences(of: "([^\\n])【プロジェクト概要】", with: "$1\n【プロジェクト概要】", options: .regularExpression)
                .components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            guard n <= lines.count else { return nil }
            return lines.dropFirst(n-1).prefix(6).joined(separator:"\n")
        }
        return nil
    }
}

final class API: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let origin: String
    private var cookie = ""
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    init(_ server: String) throws {
        guard let url = URL(string: server.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = url.host, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/",
              url.scheme == "https" || (url.scheme == "http" && ["localhost","127.0.0.1","[::1]"].contains(host)) else {
            throw Issue("请填写 HTTPS 服务地址或 http://localhost:3001")
        }
        origin = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn:"/"))
    }
    func request(_ path: String, _ method: String = "GET", _ body: Any? = nil) throws -> URLRequest {
        guard let url = URL(string: origin + "/api/" + path) else { throw Issue("地址无效") }
        var req = URLRequest(url:url,timeoutInterval:70)
        req.httpMethod = method
        if !cookie.isEmpty { req.setValue(cookie, forHTTPHeaderField:"Cookie") }
        if let body {
            req.httpBody = try encode(body)
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
        }
        return req
    }
    func check(_ response: URLResponse) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch code {
        case 200..<300: return
        case 401: throw Issue("登录失败或会话已过期，请重新登录")
        case 409: throw Issue("资料版本已变更，请重新加载")
        case 404: throw Issue("服务未启用面试功能，请确认地址和 INTERVIEW_REPLAY")
        default: throw Issue("服务请求失败（\(code)）")
        }
    }
    func send(_ req: URLRequest) async throws -> Data {
        let (data,response) = try await session.data(for:req)
        try check(response)
        return data
    }
    func login(_ email: String, _ password: String) async throws {
        let (data,response) = try await session.data(for: request("auth/login","POST",["email":email,"password":password]))
        try check(response)
        guard try object(data)["user"] != nil,
              let header = (response as? HTTPURLResponse)?.value(forHTTPHeaderField:"Set-Cookie"),
              let pair = header.split(separator:";").first, pair.hasPrefix("audiosense_session=") else { throw Issue("缺少登录会话") }
        cookie = String(pair)
    }
    func logout() async {
        _ = try? await send(request("auth/logout","POST"))
        cookie = ""
        session.invalidateAndCancel()
    }
    func socket(_ scope: [String:String], translate: Bool) throws -> URLSessionWebSocketTask {
        var parts = URLComponents(string:origin + "/api/captions")!
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        parts.queryItems = scope.merging(["tracks":"2","language":"ja","target":translate ? "zh":"off","mode":"answer"]) { _,v in v }
            .map { URLQueryItem(name:$0.key,value:$0.value) }
        var req = URLRequest(url:parts.url!,timeoutInterval:120)
        req.setValue(cookie, forHTTPHeaderField:"Cookie")
        req.setValue(origin, forHTTPHeaderField:"Origin")
        return session.webSocketTask(with:req)
    }
    func recognize(_ pcm: Data, _ scope: [String:String]) async throws -> String {
        var req = try request("interview/recognize","POST")
        req.setValue("application/octet-stream", forHTTPHeaderField:"Content-Type")
        req.setValue(String(decoding:try encode(scope),as:UTF8.self),forHTTPHeaderField:"X-Interview-Scope")
        req.httpBody = pcm
        guard let text = try object(await send(req))["text"] as? String, !text.isEmpty else { throw Issue("未识别到问题，请重试") }
        return text
    }
    func answer(_ input: JSON, update: @escaping @MainActor (String,[String]) -> Void) async throws {
        let (bytes,response) = try await session.bytes(for:request("interview/answer","POST",input))
        try check(response)
        var event = "", text = ""
        var ids: [String] = []
        for try await line in bytes.lines {
            try Task.checkCancellation()
            if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in:.whitespaces) }
            guard line.hasPrefix("data:") else { continue }
            let payload = try object(Data(line.dropFirst(5).utf8))
            if event == "error" { throw Issue("生成失败") }
            if event == "done" {
                if payload["fallback"] as? Bool == true { await update("",ids) }
                return
            }
            if let delta = payload["text"] as? String { text += delta }
            if let found = payload["cards"] as? [String] { ids = found }
            await update(text,ids)
        }
        throw Issue("回答连接提前结束")
    }
}
