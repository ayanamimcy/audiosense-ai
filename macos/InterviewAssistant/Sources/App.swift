import SwiftUI
import Carbon

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class MenuApp: NSObject, NSApplicationDelegate {
    let model = Assistant()
    let settings = NSWindow(contentRect:.zero,styleMask:[.titled,.closable],backing:.buffered,defer:false)
    let panel = FloatingPanel(contentRect:NSRect(x:0,y:0,width:580,height:350),styleMask:[.borderless,.nonactivatingPanel,.resizable],backing:.buffered,defer:false)
    let item = NSStatusBar.system.statusItem(withLength:NSStatusItem.variableLength)
    var keys: [EventHotKeyRef] = []
    var exiting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.image = NSImage(systemSymbolName:"waveform.circle",accessibilityDescription:"AudioSense")
        let menu = NSMenu()
        for (label,action) in [("面试助手",#selector(reveal)),("显示 / 收起  ⌃ ⌥ H",#selector(toggle)),
                               ("生成回答  ⌃ ⌥ A",#selector(answer)),("鼠标穿透  ⌃ ⌥ P",#selector(passthrough)),
                               ("结束面试",#selector(stop)),("退出",#selector(quit))] {
            let entry = menu.addItem(withTitle:label,action:action,keyEquivalent:"")
            entry.target = self
        }
        item.menu = menu
        // A menu bar app has no visible main menu, but text fields still take ⌘C, ⌘V and the rest from it.
        let edit = NSMenu(title:"编辑")
        edit.addItem(withTitle:"撤销",action:Selector(("undo:")),keyEquivalent:"z")
        edit.addItem(withTitle:"重做",action:Selector(("redo:")),keyEquivalent:"z").keyEquivalentModifierMask = [.command,.shift]
        edit.addItem(.separator())
        edit.addItem(withTitle:"剪切",action:#selector(NSText.cut(_:)),keyEquivalent:"x")
        edit.addItem(withTitle:"复制",action:#selector(NSText.copy(_:)),keyEquivalent:"c")
        edit.addItem(withTitle:"粘贴",action:#selector(NSText.paste(_:)),keyEquivalent:"v")
        edit.addItem(withTitle:"全选",action:#selector(NSText.selectAll(_:)),keyEquivalent:"a")
        let editItem = NSMenuItem()
        editItem.submenu = edit
        let bar = NSMenu()
        bar.addItem(NSMenuItem())
        bar.addItem(editItem)
        NSApp.mainMenu = bar
        settings.title = "AudioSense Interview"
        settings.isReleasedWhenClosed = false
        let form = NSHostingController(rootView:SettingsView(model:model))
        form.sizingOptions = [.preferredContentSize, .intrinsicContentSize]
        settings.contentViewController = form
        settings.setContentSize(NSSize(width:500,height:610))
        settings.center()
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces,.fullScreenAuxiliary,.ignoresCycle]
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        // Keep answers out of screen sharing. Some capture paths ignore this, so check it in each meeting app.
        panel.sharingType = .none
        panel.minSize = NSSize(width:490,height:190)
        let overlay = NSHostingView(rootView:Overlay(model:model,pass:{ [weak self] in self?.passthrough() },hide:{ [weak self] in self?.toggle() }))
        overlay.sizingOptions = []
        panel.contentView = overlay
        panel.center()
        panel.setFrameAutosaveName("InterviewOverlay")
        model.showPanel = { [weak self] in
            guard let self else { return }
            self.settings.orderOut(nil)
            self.panel.ignoresMouseEvents = false
            self.panel.orderFrontRegardless()
            self.item.button?.title = self.model.practice ? " 试答" : " 采集"
            self.register()
        }
        model.showSettings = { [weak self] in
            guard let self else { return }
            self.keys.forEach { UnregisterEventHotKey($0) }
            self.keys.removeAll()
            self.item.button?.title = ""
            self.panel.orderOut(nil)
            if self.exiting { NSApp.reply(toApplicationShouldTerminate:true) }
            else { self.reveal() }
        }
        var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard),eventKind:UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(),{ _,event,_ in
            var key = EventHotKeyID()
            guard GetEventParameter(event,EventParamName(kEventParamDirectObject),EventParamType(typeEventHotKeyID),nil,MemoryLayout<EventHotKeyID>.size,nil,&key) == noErr else { return OSStatus(eventNotHandledErr) }
            let id = key.id
            MainActor.assumeIsolated {
                guard let app = NSApp.delegate as? MenuApp else { return }
                switch id { case 1:app.answer(); case 2:app.toggle(); case 3:app.passthrough(); default:break }
            }
            return noErr
        },1,&type,nil,nil)
        reveal()
    }
    func register() {
        model.hotkeyWarning = ""
        // Since macOS 15 a global shortcut needs a modifier besides Option and Shift, so these use Control.
        // ⌃ ⌥ Space is left alone: it often switches input sources.
        var failed: [String] = []
        for (i,(code,name)) in [(kVK_ANSI_A,"⌃ ⌥ A"),(kVK_ANSI_H,"⌃ ⌥ H"),(kVK_ANSI_P,"⌃ ⌥ P")].enumerated() {
            var key: EventHotKeyRef?
            let flags = UInt32(controlKey | optionKey)
            if RegisterEventHotKey(UInt32(code),flags,EventHotKeyID(signature:0x41534956,id:UInt32(i+1)),GetApplicationEventTarget(),0,&key) == noErr, let key {
                keys.append(key)
            } else {
                failed.append(name)
            }
        }
        if !failed.isEmpty {
            model.hotkeyWarning = failed.joined(separator:"、") + " 无法注册，可能已被其他应用占用，请使用菜单栏操作。"
            model.notice = model.hotkeyWarning
        }
    }
    @objc func reveal() {
        if model.running { panel.ignoresMouseEvents = false; panel.orderFrontRegardless(); return }
        settings.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
    }
    @objc func toggle() {
        if model.running && panel.isVisible { panel.orderOut(nil) } else { reveal() }
    }
    @objc func answer() { if model.running { panel.orderFrontRegardless(); model.draft() } }
    @objc func passthrough() {
        guard model.running else { return }
        panel.ignoresMouseEvents.toggle()
        item.menu?.items[3].state = panel.ignoresMouseEvents ? .on : .off
    }
    @objc func stop() { model.stop() }
    @objc func quit() { NSApp.terminate(nil) }
    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        guard model.running else { return .terminateNow }
        exiting = true
        model.stop()
        return .terminateLater
    }
}

@main
struct Application {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = MenuApp()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
