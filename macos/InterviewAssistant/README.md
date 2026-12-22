# AudioSense Interview

macOS 15+。安装 Swift 命令行工具后，在此目录执行以下命令。

```sh
./test.sh
./build.sh
open ".build/AudioSense Interview.app"
```

默认使用临时签名，重新构建后可能需要重新授权。可用 SIGN_IDENTITY 指定固定签名身份。

图标源文件是 `Resources/AppIcon.svg`。修改后需重新导出为 1024×1024 的 `Resources/AppIcon.png`，构建时会生成 `.icns`。

GitHub Actions 在 Apple 芯片的 macOS 15 上测试并打包：每次构建的 zip 保留 14 天，推送 `v*` 标签时附到 Release。未经公证，首次打开需按住 Control 点按应用并选择“打开”。

启动 AudioSense 后端及字幕服务，登录本机 http://localhost:3001 或远端 HTTPS 地址。选择工作区、面试资料和会议应用。首次采集需授予屏幕与系统音频录制权限，启用麦克风时还需麦克风权限。浏览器可能包含多个标签页的声音。建议使用耳机。

- ⌃ ⌥ A 根据近期提问请求回答。启用生成后，对话和相关资料可能发送给后端配置的外部模型。
- ⌃ ⌥ H 切换悬浮窗显示。隐藏仍会继续采集。
- ⌃ ⌥ P 切换鼠标穿透。
- macOS 15 起，全局快捷键必须包含 Option、Shift 以外的修饰键，因此使用 ⌃ ⌥。
- 双轨音频发往字幕服务。可选本地 WAV 保存，左声道为会议应用，右声道为麦克风。暂停时发送静音。断线后需重新开始。

默认测试离线运行。可选集成测试需本地测试账号和虚构图书馆资料，调用生成服务。设置 TEST_EMAIL 后运行 .build/check，从标准输入读取一行密码。可同时设置 TEST_PCM 为合成日语问题的 16 kHz 单声道有符号小端 16 位裸音频路径，验证双轨字幕、中文翻译和语音重识别。生成测试使用固定的图书馆问题。
