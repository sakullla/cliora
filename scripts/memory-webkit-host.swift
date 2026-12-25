// A WKWebView of its own for `scripts/measure-memory.mjs --engine webkit`. It reads one JSON
// command per line and answers one JSON line. It uses a non-persistent store and never talks to
// an installed Cliora. The window stays behind the others and never takes the focus.
import AppKit
import WebKit

final class Host: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var view: WKWebView!

  func applicationDidFinishLaunching(_ notification: Notification) {
    Thread.detachNewThread {
      while let line = readLine() {
        guard let command = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
        DispatchQueue.main.async { self.handle(command) }
      }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  func reply(_ value: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{\"error\":\"unserializable\"}".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
  }

  func handle(_ command: [String: Any]) {
    // Answers may overtake each other; a caller that sends an id gets it back.
    let id = command["id"]
    let reply = { (value: [String: Any]) in
      var answer = value
      if let id { answer["id"] = id }
      self.reply(answer)
    }
    switch command["op"] as? String {
    case "open":
      let configuration = WKWebViewConfiguration()
      configuration.websiteDataStore = .nonPersistent()
      for source in command["scripts"] as? [String] ?? [] {
        configuration.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
      }
      let frame = NSRect(x: 0, y: 0, width: 1440, height: 900)
      window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
      view = WKWebView(frame: frame, configuration: configuration)
      // A covered window would stop animation frames; the scenario needs them.
      let occlusion = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
      if view.responds(to: occlusion) {
        typealias Setter = @convention(c) (NSObject, Selector, Bool) -> Void
        unsafeBitCast(view.method(for: occlusion), to: Setter.self)(view, occlusion, false)
      }
      view.navigationDelegate = self
      window.contentView = view
      window.orderBack(nil)
      view.load(URLRequest(url: URL(string: command["url"] as! String)!))
    case "run":
      view.callAsyncJavaScript(command["source"] as! String, arguments: [:], in: nil, in: .page) { result in
        switch result {
        case .success(let value): reply(["value": value is NSNull ? NSNull() : value])
        case .failure(let error): reply(["error": String(describing: (error as NSError).userInfo)])
        }
      }
    case "evaluate":
      // The call a Tauri event is delivered with.
      view.evaluateJavaScript(command["source"] as! String) { _, error in reply(error.map { ["error": $0.localizedDescription] } ?? ["value": true]) }
    case "collect":
      let collect = NSSelectorFromString("_garbageCollectJavaScriptObjectsForTesting")
      let pool = view.configuration.processPool
      let supported = pool.responds(to: collect)
      if supported { pool.perform(collect) }
      reply(["collected": supported])
    case "pid":
      reply(["pid": view.value(forKey: "_webProcessIdentifier") as? Int ?? 0])
    default:
      reply(["error": "unknown command"])
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { reply(["opened": true]) }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { reply(["error": error.localizedDescription]) }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { reply(["error": error.localizedDescription]) }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let host = Host()
app.delegate = host
app.run()
