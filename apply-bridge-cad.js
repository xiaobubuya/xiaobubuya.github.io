#!/usr/bin/env node
/**
 * CADCraft AI Command Bridge — apply to upstream source before build.
 *
 * Sibling of PhotoCraft's apply-bridge.js (same strategy, adapted to CADCraft's
 * actual source layout).
 *
 * Strategy: anchor-based insertion (not exact-string replacement).
 * Each anchor is a unique, stable line in the upstream source.
 * If an anchor is missing or appears twice, the script exits with an error
 * (no silent skip) — so a CI run fails loudly instead of shipping an unbridged wasm.
 *
 * What it does:
 *  1. Adds futures-util to apps/cadcraft-web/Cargo.toml [dependencies]
 *     (serde_json is already there upstream).
 *  2. Adds imports to apps/cadcraft-web/src/main.rs.
 *  3. Adds AI Bridge globals (COMMAND_QUEUE, REPAINT, SESSION_READY, DOC_OPEN)
 *     and #[wasm_bindgen] functions (execute_command, has_session, request_repaint).
 *  4. Registers the repaint callback + sets SESSION_READY in the eframe create closure.
 *  5. Processes the command queue in the Shell::logic() per-frame callback.
 *
 * ── CADCraft layout notes (verified against storytold/cadcraft main) ─────────
 * There is NO apps/cadcraft-web/src/web.rs. The browser shell lives in
 * apps/cadcraft-web/src/main.rs inside `#[cfg(target_arch = "wasm32")] mod web`,
 * with:
 *   - struct Shell(CadApp, Inbox, Option<Bridge>, Option<MediaQueryList>, Option<String>)
 *   - impl eframe::App for Shell { fn logic(&mut self, ctx, _frame) { … } }
 *   - pub fn start() → eframe::WebRunner::new().start(canvas, options, Box::new(|cc| …))
 * The app type is cadcraft_ui_egui::CadApp; `app.run(id, params) -> Result<Value, String>`
 * is the programmatic command entry (it dispatches UI commands then falls through to
 * `self.session.execute(id, &params)`).
 *
 * CADCraft ALREADY ships a page command API (`window.cadcraft`, src/api.rs) over a
 * std::sync::mpsc control channel that CadApp drains each frame via `with_control`.
 * That channel is driven by the embedding page, not by an agent. This bridge adds the
 * three #[wasm_bindgen] exports the agent needs, over its own queue, so it works on a
 * plain (unembedded) load where no host page installs `window.cadcraft`.
 *
 * Why a command queue (not Rc<RefCell<CadApp>> / static CadApp):
 *  - CadApp / Session are !Send; Rc<RefCell<…>> is !Sync → neither can live in a
 *    wasm32 static, and the source forbids unsafe (workspace lints: unsafe_code = forbid).
 *  - The queue holds (String, Value, Arc<AtomicBool>, Arc<Mutex<Option<Result>>>)
 *    — all Send+Sync — so the static is valid on wasm32.
 *  - execute_command() is async: it pushes the request and yields; the eframe loop
 *    drains the queue on the next frame and resolves the Promise.
 *
 * main.rs denies clippy::unwrap_used / expect_used / panic, so every lock below uses
 * `.unwrap_or_else(|e| e.into_inner())` and result slots are read with unwrap_or().
 */

// CommonJS by design: the CI runs `node deploy-repo/apply-bridge-cad.js` from the
// CADCraft source root, where there is no package.json, so `.js` is CommonJS.
// This repo (dsh-editor-tools) declares "type":"module", so a direct `node` here
// would fail on `require` — give a clear message instead of a stack trace.
if (typeof require === 'undefined') {
  console.error('❌ This is a CommonJS script. Run it with `node apply-bridge-cad.js` from the CADCraft source root (as the CI does), not from inside the "type":"module" dsh-editor-tools package.');
  process.exit(1);
}

const fs = require('fs');

// Paths are relative to the CADCraft source root — the CI runs this script from there.
const CARGO_TOML = 'apps/cadcraft-web/Cargo.toml';
const MAIN_RS = 'apps/cadcraft-web/src/main.rs';

function fatal(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

function anchorReplace(code, anchor, insertion, label) {
  const idx = code.indexOf(anchor);
  if (idx === -1) {
    fatal(`Anchor not found: "${anchor.substring(0, 60)}..." (${label})`);
  }
  if (code.indexOf(anchor, idx + 1) !== -1) {
    fatal(`Anchor not unique: "${anchor.substring(0, 60)}..." (${label})`);
  }
  const end = idx + anchor.length;
  return code.slice(0, end) + insertion + code.slice(end);
}

// ── 1. Patch Cargo.toml ──────────────────────────────────────────────────────

const cargoPath = CARGO_TOML;
const cargoContent = fs.readFileSync(cargoPath, 'utf8');

const depSectionMatch = cargoContent.match(/\[dependencies\]([\s\S]*?)(?=\n\[|$)/);
const depSection = depSectionMatch ? depSectionMatch[1] : '';
const hasFutures = depSection.includes('futures-util');

if (hasFutures) {
  console.log('  ↳ Cargo.toml already has futures-util in [dependencies]');
} else {
  // Insert after the serde_json dependency line inside [dependencies].
  const depAnchor = 'serde_json = { workspace = true }';
  if (!cargoContent.includes(depAnchor)) {
    fatal('Cargo.toml anchor "serde_json = { workspace = true }" not found');
  }
  const depIdx = cargoContent.indexOf(depAnchor);
  const depEnd = depIdx + depAnchor.length;
  const newDeps = `${depAnchor}\nfutures-util = "0.3"`;
  const patched = cargoContent.slice(0, depIdx) + newDeps + cargoContent.slice(depEnd);
  fs.writeFileSync(cargoPath, patched);
  console.log('  ↳ Added futures-util to Cargo.toml [dependencies] (serde_json already present)');
}

// ── 2. Patch main.rs ─────────────────────────────────────────────────────────

const webPath = MAIN_RS;
let code = fs.readFileSync(webPath, 'utf8');

function verify(finalCode) {
  const checks = [
    ['futures_util::future::poll_fn', 'poll_fn import'],
    ['COMMAND_QUEUE', 'command queue global'],
    ['SESSION_READY', 'session ready flag'],
    ['DOC_OPEN', 'open-drawing flag'],
    ['pub fn has_session()', 'has_session() binding'],
    ['pub async fn execute_command(', 'execute_command() binding'],
    ['pub fn request_repaint()', 'request_repaint() binding'],
    ['self.0.run(&id, params)', 'queue processing in Shell::logic()'],
    ['SESSION_READY.store(true', 'SESSION_READY set in start()'],
  ];
  let allOk = true;
  for (const [pattern, label] of checks) {
    if (!finalCode.includes(pattern)) {
      console.error(`  ❌ MISSING: ${label} ("${pattern}")`);
      allOk = false;
    }
  }
  if (!allOk) fatal('Verification failed — some expected patterns are missing');
  console.log('✅ All verification checks passed');
}

// Idempotency guard: re-running on an already-patched tree (manual retry, cached
// workspace) must not duplicate the blocks. A fresh CI checkout is unpatched.
if (code.includes('AI Command Bridge')) {
  console.log('  ↳ main.rs already patched with the AI Bridge — verifying only');
  verify(code);
  process.exit(0);
}

// 2a. Add imports after the web module's `use wasm_bindgen::JsCast as _;` line.
//     Drift-tolerant on the surrounding imports: we anchor the single wasm-bindgen
//     use inside `mod web` and append the bridge's own imports after it.
const importAnchor = '    use wasm_bindgen::JsCast as _;';
if (!code.includes(importAnchor)) {
  fatal('main.rs import anchor "use wasm_bindgen::JsCast as _;" (mod web) not found');
}
const newImports = `    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::task::{Context, Poll};
    use futures_util::future::poll_fn;
    use serde_json::Value;
    use wasm_bindgen::prelude::wasm_bindgen;`;
code = anchorReplace(code, importAnchor, `\n${newImports}`, 'imports');
console.log('  ↳ Added imports');

// 2b. Add globals + #[wasm_bindgen] exports after the module's two consts.
const constsAnchor = '    const LOADING_ID: &str = "cadcraft_loading";';
if (!code.includes(constsAnchor)) {
  fatal('main.rs anchor "const LOADING_ID: &str = \\"cadcraft_loading\\";" not found');
}
const globalsBlock = `

    // ============================================================
    // AI Command Bridge: JS → engine command execution
    // ============================================================

    // Pending command pushed by JS, polled by Shell::logic() each frame.
    type PendingCommand = (String, Value, Arc<AtomicBool>, Arc<Mutex<Option<Result<Value, String>>>>);

    static COMMAND_QUEUE: Mutex<Vec<PendingCommand>> = Mutex::new(Vec::new());
    static REPAINT: Mutex<Option<Box<dyn Fn() + Send>>> = Mutex::new(None);
    static SESSION_READY: AtomicBool = AtomicBool::new(false);
    // Whether a drawing is open right now, refreshed each frame by Shell::logic().
    static DOC_OPEN: AtomicBool = AtomicBool::new(false);

    // Check if the CADCraft app is up and can take commands.
    #[wasm_bindgen]
    pub fn has_session() -> bool {
        SESSION_READY.load(Ordering::Relaxed) && DOC_OPEN.load(Ordering::Relaxed)
    }

    // Execute a CADCraft command from JavaScript.
    // Async: pushes the request to the queue, yields, and the eframe loop
    // processes it on the next frame.
    #[wasm_bindgen]
    pub async fn execute_command(id: &str, params_json: &str) -> Result<String, String> {
        let params: Value = serde_json::from_str(params_json)
            .map_err(|e| format!("Invalid JSON params: {e}"))?;

        let done = Arc::new(AtomicBool::new(false));
        let result = Arc::new(Mutex::new(None));

        COMMAND_QUEUE.lock().unwrap_or_else(|e| e.into_inner()).push((
            id.to_string(),
            params,
            done.clone(),
            result.clone(),
        ));

        // Wake the eframe loop. It only runs Shell::logic() (which drains the
        // queue) when a frame is scheduled, so on an idle page — no pointer/key
        // events — this future would stay pending forever. request_repaint()
        // schedules that frame from JS side, but the bridge should not depend on
        // callers remembering to do it.
        if let Some(cb) = REPAINT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            cb();
        }

        // Poll the AtomicBool until the eframe loop sets it.
        poll_fn(|_cx: &mut Context<'_>| {
            if done.load(Ordering::Relaxed) {
                // result slot holds Result<Value, String> (CadApp::run returns Value),
                // but this fn returns Result<String, String> — serialize Value→JSON string.
                let r = result
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .unwrap_or(Err("command produced no result".into()))
                    .map(|v| serde_json::to_string(&v).unwrap_or_else(|_| "{}".into()));
                Poll::Ready(r)
            } else {
                Poll::Pending
            }
        })
        .await
    }

    // Trigger a UI repaint so eframe re-renders the canvas.
    #[wasm_bindgen]
    pub fn request_repaint() {
        if let Some(cb) = REPAINT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            cb();
        }
    }
`;
code = anchorReplace(code, constsAnchor, globalsBlock, 'globals');
console.log('  ↳ Added AI Bridge globals + #[wasm_bindgen] functions');

// 2c. Register repaint callback + SESSION_READY in the eframe create closure.
//     Anchor on the control-channel install: it runs inside `Box::new(move |cc| { … })`
//     and is the last thing that happens before the app is built, so `cc.egui_ctx`
//     is in scope here and the app is about to be returned to the runner.
const controlAnchor = 'let control = crate::api::install(cc.egui_ctx.clone());';
if (!code.includes(controlAnchor)) {
  fatal('main.rs anchor "let control = crate::api::install(cc.egui_ctx.clone());" not found');
}
const repaintRegistration = `
                        // AI Bridge: register repaint callback + mark the app ready
                        let ctx_clone = cc.egui_ctx.clone();
                        {
                            let cb: Box<dyn Fn() + Send> = Box::new(move || ctx_clone.request_repaint());
                            *REPAINT.lock().unwrap_or_else(|e| e.into_inner()) = Some(cb);
                        }
                        SESSION_READY.store(true, Ordering::Relaxed);`;
code = anchorReplace(code, controlAnchor, repaintRegistration, 'repaint registration');
console.log('  ↳ Added repaint callback + SESSION_READY');

// 2d. Process command queue in Shell::logic().
//     Insert at the start of logic(), before the background-upload drain, so a
//     command queued by JS runs on the very next frame.
const logicAnchor = 'fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {';
if (!code.includes(logicAnchor)) {
  fatal('main.rs anchor "fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {" not found');
}
const queueProcessing = `        // AI Bridge: refresh the open-drawing flag, then process queued commands from JS.
        DOC_OPEN.store(self.0.session.state().is_ok(), Ordering::Relaxed);
        {
            let commands = {
                let mut queue = COMMAND_QUEUE.lock().unwrap_or_else(|e| e.into_inner());
                std::mem::take(&mut *queue)
            };
            for (id, params, done, result) in commands {
                let r = self.0.run(&id, params);
                *result.lock().unwrap_or_else(|e| e.into_inner()) = Some(r);
                done.store(true, Ordering::Relaxed);
            }
        }
`;
code = anchorReplace(code, logicAnchor, `\n${queueProcessing}`, 'queue processing');
console.log('  ↳ Added command queue processing in Shell::logic()');

fs.writeFileSync(webPath, code);
console.log('✅ AI Bridge modifications applied successfully!');

// ── 3. Verification ──────────────────────────────────────────────────────────

verify(fs.readFileSync(webPath, 'utf8'));
