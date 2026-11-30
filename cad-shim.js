/*
 * CADCraft JS shim — 把 wasm 导出抄到 window，让 editor-bridge.js 能调到。
 *
 * 背景：CADCraft 是 Trunk 应用。apply-bridge-cad.cjs 加的三个 #[wasm_bindgen] 导出
 * （execute_command / has_session / request_repaint）挂在 window.wasmBindings 上，
 * 且要 await init() 之后才异步就绪——不会自动变成 window.execute_command。
 * PhotoCraft 是在 index.html 里注入同款 shim 解决的。
 *
 * Trunk 应用在 wasm 起来后会派发 TrunkApplicationStarted 事件，那时 window.wasmBindings
 * 已就绪。监听它保证顺序（不能在 init 前抄，会拿到 undefined）。
 *
 * 注入方式（CI 构建时二选一）：
 *   - 在 CADCraft 的 index.html 里 <script src="cad-shim.js">，或
 *   - DSH 注入脚本在页面里 eval 本文件内容（走 editor-bridge.js 之前）。
 * 本文件不含 execute_command 的 fire-and-forget 逻辑——那在 editor-bridge.js 里，
 * 两层职责分开：cad-shim 负责"把导出抄到 window"，editor-bridge 负责"连中继+打命令"。
 */
(function () {
  'use strict'

  function installBindings() {
    var b = window.wasmBindings
    if (!b) return false
    if (typeof b.execute_command === 'function') window.execute_command = b.execute_command
    if (typeof b.has_session === 'function') window.has_session = b.has_session
    if (typeof b.request_repaint === 'function') window.request_repaint = b.request_repaint
    return typeof window.execute_command === 'function'
  }

  // Trunk 起来就抄。PhotoCraft 同款：监听 TrunkApplicationStarted 保证 wasmBindings 就绪。
  window.addEventListener('TrunkApplicationStarted', function () {
    installBindings()
  })

  // 兜底：万一事件已经派发过（脚本注入晚了），或某些 CADCraft 版本不派发该事件，
  // 用轮询等 wasmBindings 就绪（限次，避免无限轮询）。
  var tries = 0
  var timer = setInterval(function () {
    tries += 1
    if (installBindings() || tries > 200) {
      clearInterval(timer)
    }
  }, 50)
})()
