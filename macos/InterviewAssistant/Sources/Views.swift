import SwiftUI
import UniformTypeIdentifiers

struct SettingsView: View {
    @ObservedObject var model: Assistant
    var body: some View {
        VStack(alignment:.leading,spacing:15) {
            HStack {
                Image(systemName:"waveform.circle.fill").font(.system(size:36)).foregroundStyle(.teal)
                VStack(alignment:.leading) {
                    Text("AudioSense").font(.title2.bold())
                    Text("面试助手  ·  日本語 → 中文").foregroundStyle(.secondary)
                }
                Spacer()
                if model.connected {
                    Button("退出登录",action:model.logout).disabled(model.busy || model.running)
                }
            }
            Divider()
            if !model.connected {
                TextField("AudioSense 服务地址",text:$model.server)
                TextField("邮箱",text:$model.email)
                SecureField("密码",text:$model.password).onSubmit(model.login)
                Text("使用 AudioSense 账号登录。密码不会保存在此应用。").foregroundStyle(.secondary)
                Button("登录",action:model.login).buttonStyle(.borderedProminent)
                    .disabled(model.busy || model.email.isEmpty || model.password.isEmpty)
            } else {
                Group {
                    Grid(alignment:.leading,horizontalSpacing:14,verticalSpacing:10) {
                        GridRow {
                            Text("工作区")
                            Picker("",selection:Binding(get:{model.space},set:model.changeSpace)) {
                                ForEach(model.spaces) { Text($0.name).tag($0.id) }
                            }.labelsHidden()
                        }
                        GridRow {
                            Text("面试资料")
                            Picker("",selection:$model.profile) {
                                Text("选择公司和岗位").tag("")
                                ForEach(model.profiles) { Text($0.name).tag($0.id) }
                            }.labelsHidden().onChange(of:model.profile) { model.generate = false }
                            Button { model.changeSpace(model.space) } label:{ Image(systemName:"arrow.clockwise") }.help("刷新资料")
                        }
                        GridRow {
                            Text("会议应用")
                            Picker("",selection:$model.pid) {
                                Text("请选择").tag(pid_t(0))
                                ForEach(model.apps,id:\.processIdentifier) { app in
                                    Text(app.localizedName ?? "App").tag(app.processIdentifier)
                                }
                            }.labelsHidden()
                            Button(action:model.refreshApps) { Image(systemName:"arrow.clockwise") }.help("刷新应用")
                        }
                    }
                    HStack {
                        Toggle("麦克风",isOn:$model.mic)
                        Toggle("中文翻译",isOn:$model.translate)
                        Toggle("保存 WAV",isOn:$model.save)
                    }
                    Toggle(model.provider.isEmpty ? "未配置回答模型" : "生成日语回答 · " + model.provider,isOn:$model.generate)
                        .disabled(model.provider.isEmpty || model.profile.isEmpty)
                    Text("仅在获得许可后开始。所选应用的声音（可能含其他标签页）和启用的麦克风将送往字幕服务器。开启生成后，试答或按键会将所选资料、问题和近期对话发送到上述模型服务。")
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                    HStack {
                        TextField("输入日语问题，无需录音",text:$model.question)
                        Button("试答") { model.tryQuestion(model.question) }
                            .disabled(model.question.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || model.profile.isEmpty)
                    }
                    Button(action:model.start) {
                        Label("开始面试",systemImage:"waveform").frame(maxWidth:.infinity)
                    }.buttonStyle(.borderedProminent).disabled(model.profile.isEmpty || model.pid == 0)
                }.disabled(model.running || model.busy)
            }
            if !model.status.isEmpty { Text(model.status).foregroundStyle(.secondary).textSelection(.enabled) }
            if !model.hotkeyWarning.isEmpty { Text(model.hotkeyWarning).foregroundStyle(.orange) }
            HStack {
                Text("⌥ Space  回答     ⌥ ⇧ H  显隐     ⌥ ⇧ P  穿透").font(.caption)
                Spacer()
                Button("退出") { NSApp.terminate(nil) }
            }
        }.padding(24).frame(width:500).textFieldStyle(.roundedBorder).controlSize(.large)
    }
}

struct Overlay: View {
    @ObservedObject var model: Assistant
    @AppStorage("shade") var shade = 0.79
    @AppStorage("font") var font = 21.0
    let pass: () -> Void
    let hide: () -> Void

    var body: some View {
        VStack(alignment:.leading,spacing:12) {
            HStack(spacing:10) {
                Circle().fill(model.paused ? .orange : .mint).frame(width:8,height:8)
                Text(model.paused ? "已暂停" : model.status).font(.headline).lineLimit(1)
                if !model.practice {
                    ForEach(0..<2) { i in
                        if i == 0 || model.mic {
                            Image(systemName:i == 0 ? "speaker.wave.2":"mic")
                            ProgressView(value:min(1,sqrt(model.levels[i]))).frame(width:38).tint(.mint)
                        }
                    }
                }
                Spacer()
                Button(action:pass) { Image(systemName:"cursorarrow.rays") }.help("鼠标穿透 · ⌥ ⇧ P 恢复，也可使用菜单栏")
                Button(action:hide) { Image(systemName:"minus") }.help("收起，仍在采集")
                Button { model.stop() } label:{ Image(systemName:"stop.circle.fill").foregroundStyle(.orange) }.help("结束")
            }
            ScrollView {
                VStack(alignment:.leading,spacing:9) {
                    Text(model.captions.question.isEmpty ? "等待面试官说话…" : model.captions.question)
                        .font(.system(size:16)).foregroundStyle(.white.opacity(0.88))
                    if !model.captions.translation.isEmpty {
                        Text(model.captions.translation).font(.system(size:15)).foregroundStyle(.mint)
                    }
                    if !model.answer.isEmpty {
                        Divider().overlay(.white.opacity(0.22))
                        Text(model.answer).font(.system(size:font,weight:.medium)).lineSpacing(6)
                    }
                    if !model.notice.isEmpty { Text(model.notice).foregroundStyle(.orange) }
                    if !model.sources.isEmpty {
                        DisclosureGroup("参考原稿",isExpanded:$model.showSources) {
                            Text(model.sources).frame(maxWidth:.infinity,alignment:.leading).font(.body)
                        }.tint(.mint)
                    }
                }.frame(maxWidth:.infinity,alignment:.leading)
            }
            HStack(spacing:12) {
                Button(action:model.draft) { Label(model.generate ? "回答  ⌥ Space":"查稿  ⌥ Space",systemImage:"sparkles") }
                    .disabled(model.paused).foregroundStyle(.mint)
                if !model.practice {
                    Button(action:model.pause) { Image(systemName:model.paused ? "play.fill":"pause.fill") }
                }
                Button { model.pinned.toggle(); model.notice = "" } label:{
                    Image(systemName:model.pinned ? "pin.fill":"pin")
                }.help("锁定当前回答")
                Spacer()
                Image(systemName:"circle.lefthalf.filled")
                Slider(value:$shade,in:0.25...1).frame(width:80)
                Button("A−") { font = max(15,font-1) }
                Button("A+") { font = min(34,font+1) }
            }.font(.system(size:13,weight:.medium))
        }.padding(18).foregroundStyle(.white).buttonStyle(.plain)
            .background(RoundedRectangle(cornerRadius:18).fill(Color(red:0.035,green:0.07,blue:0.12).opacity(shade)))
            .overlay(RoundedRectangle(cornerRadius:18).strokeBorder(.white.opacity(0.17)).allowsHitTesting(false))
            .preferredColorScheme(.dark)
    }
}
