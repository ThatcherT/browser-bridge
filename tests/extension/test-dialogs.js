// JS dialogs (alert / confirm / prompt) and file choosers must not wedge the
// bridge. A dialog freezes the page's renderer, so every later call used to
// hang until a human clicked it; a native file chooser is an OS window no
// tool can reach.
//
// Contract under test:
//  - an action that opens a dialog reports it (result.dialog, or an error
//    naming the dialog when the action itself is blocked by it)
//  - while a dialog is open, other actions fail fast with that same message
//  - handle_dialog answers it (accept / dismiss / prompt text)
//  - clicking an upload control reports result.file_chooser instead of opening
//    the OS picker, and upload_file sets the files (by pending chooser or
//    selector)

const puppeteer = require("puppeteer-core");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const path = require("path");
const { copyExtension, artifactDir } = require("./test-helpers");

const PORT = 7230;
const EXT_DST = artifactDir("dialogs-ext");
const PROFILE_DIR = artifactDir("dialogs-profile");

const FIXTURES = artifactDir("dialogs-fixtures");
const PAGE_FILE = path.join(FIXTURES, "page.html");
const UP_A = path.join(FIXTURES, "a.txt");
const UP_B = path.join(FIXTURES, "b.txt");
fs.writeFileSync(UP_A, "aaa");
fs.writeFileSync(UP_B, "bbbbb");
fs.writeFileSync(PAGE_FILE, `<!doctype html>
<html><head><title>dialogs</title></head><body>
  <button id="alert" onclick="alert('saved!'); out.textContent = 'alert done'">alert</button>
  <button id="confirm" onclick="out.textContent = 'confirm:' + confirm('Delete it?')">confirm</button>
  <button id="prompt" onclick="out.textContent = 'prompt:' + prompt('Your name?', 'anon')">prompt</button>
  <button id="later" onclick="setTimeout(() => { out.textContent = 'late:' + confirm('Late?') }, 600)">later</button>
  <button id="pick" onclick="document.getElementById('hidden').click()">Upload</button>
  <input type="file" id="hidden" style="display:none" onchange="out.textContent = 'picked:' + [...this.files].map(f => f.name + '/' + f.size).join(',')">
  <input type="file" id="multi" multiple onchange="out.textContent = 'multi:' + [...this.files].map(f => f.name).join(',')">
  <div id="out"></div>
  <script>const out = document.getElementById("out");</script>
</body></html>`);
const PAGE = `file://${PAGE_FILE}`;

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;

let ws = null;
let msgId = 0;
const results = [];

function send(action, params = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error("No connected client"));
    const id = ++msgId;
    const timeout = setTimeout(() => reject(new Error(`Timeout: ${action}`)), 15000);
    const handler = (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.id === id) {
        clearTimeout(timeout);
        ws.off("message", handler);
        msg.success ? resolve(msg.data) : reject(new Error(msg.error || "Unknown error"));
      }
    };
    ws.on("message", handler);
    ws.send(JSON.stringify({ id, action, params }));
  });
}

async function test(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try {
    await fn();
    console.log(green("PASS"));
    results.push({ name, pass: true });
  } catch (err) {
    console.log(red(`FAIL: ${err.message}`));
    results.push({ name, pass: false, error: err.message });
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

async function main() {
  copyExtension({ destDir: EXT_DST, wsPort: PORT });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });

  const wss = new WebSocketServer({ port: PORT });
  const browser = await puppeteer.launch({
    executablePath: process.env.BROWSER_PATH || "/usr/bin/brave-browser",
    headless: process.env.TEST_HEADLESS === "1",
    args: [
      `--disable-extensions-except=${EXT_DST}`,
      `--load-extension=${EXT_DST}`,
      "--no-first-run",
      "--disable-default-apps",
      ...(process.env.CI_NO_SANDBOX === "1" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    ],
    ignoreDefaultArgs: ["--disable-extensions", "--enable-automation", "--disable-component-extensions-with-background-pages"],
    userDataDir: PROFILE_DIR,
    defaultViewport: null,
  });

  // Wait for the extension to connect.
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Extension did not connect")), 15000);
    wss.on("connection", (socket) => { clearTimeout(timeout); ws = socket; resolve(); });
  });
  await new Promise((r) => setTimeout(r, 1000));

  console.log(cyan("\n=== Dialogs + file upload ===\n"));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tabs = await send("list_tabs", { all_tabs: true });
  const tab = tabs[0].id;
  await send("navigate", { tab_id: tab, url: PAGE });
  const out = () => send("eval_js", { tab_id: tab, code: "document.getElementById('out').textContent" });

  // Runs an action that is expected to surface a dialog, either as
  // result.dialog or as an error carrying the dialog text.
  async function expectDialog(action, params, type, message) {
    let text;
    try {
      const res = await send(action, params);
      assert(res && res.dialog, `no dialog reported: ${JSON.stringify(res)}`);
      assert(res.dialog.type === type, `type ${res.dialog.type}`);
      text = res.dialog.message;
    } catch (err) {
      if (/^Timeout/.test(err.message) || /no dialog reported|^type /.test(err.message)) throw err;
      text = err.message;
      assert(text.includes(type), `error does not name the ${type}: ${text}`);
      assert(text.includes("handle_dialog"), `error does not point at handle_dialog: ${text}`);
    }
    assert(text.includes(message), `dialog text missing "${message}": ${text}`);
  }

  await test("click that opens an alert reports it", async () => {
    await expectDialog("click", { tab_id: tab, selector: "#alert" }, "alert", "saved!");
  });

  await test("other actions fail fast while the alert is open", async () => {
    const t0 = Date.now();
    let err = null;
    try { await send("eval_js", { tab_id: tab, code: "1+1" }); } catch (e) { err = e; }
    assert(err, "eval_js succeeded with a dialog open");
    assert(!/^Timeout/.test(err.message), "eval_js hung");
    assert(err.message.includes("saved!") && err.message.includes("handle_dialog"), err.message);
    assert(Date.now() - t0 < 3000, "took too long to fail");
  });

  await test("handle_dialog dismisses the alert and the page continues", async () => {
    const res = await send("handle_dialog", { tab_id: tab });
    assert(res.type === "alert" && res.message === "saved!", JSON.stringify(res));
    await sleep(200);
    assert((await out()) === "alert done", `out=${await out()}`);
  });

  await test("confirm: accept", async () => {
    await expectDialog("click", { tab_id: tab, selector: "#confirm" }, "confirm", "Delete it?");
    await send("handle_dialog", { tab_id: tab, accept: true });
    await sleep(200);
    assert((await out()) === "confirm:true", `out=${await out()}`);
  });

  await test("confirm: dismiss", async () => {
    await expectDialog("click", { tab_id: tab, selector: "#confirm" }, "confirm", "Delete it?");
    await send("handle_dialog", { tab_id: tab, accept: false });
    await sleep(200);
    assert((await out()) === "confirm:false", `out=${await out()}`);
  });

  await test("prompt: answer with text", async () => {
    await expectDialog("click", { tab_id: tab, selector: "#prompt" }, "prompt", "Your name?");
    await send("handle_dialog", { tab_id: tab, accept: true, prompt_text: "Thatcher" });
    await sleep(200);
    assert((await out()) === "prompt:Thatcher", `out=${await out()}`);
  });

  await test("dialog opened later (timer) is caught by the next call", async () => {
    const res = await send("click", { tab_id: tab, selector: "#later" });
    assert(!res.dialog, "dialog reported too early");
    await sleep(900);
    let err = null;
    try { await send("get_page_content", { tab_id: tab }); } catch (e) { err = e; }
    assert(err && err.message.includes("Late?"), err ? err.message : "get_page_content succeeded");
    await send("handle_dialog", { tab_id: tab, accept: true });
    await sleep(200);
    assert((await out()) === "late:true", `out=${await out()}`);
  });

  await test("handle_dialog with nothing open fails clearly", async () => {
    let err = null;
    try { await send("handle_dialog", { tab_id: tab }); } catch (e) { err = e; }
    assert(err && /no .*dialog/i.test(err.message), err ? err.message : "succeeded");
  });

  await test("eval_js that calls confirm() reports the dialog instead of hanging", async () => {
    await expectDialog("eval_js", { tab_id: tab, code: "confirm('From eval?')" }, "confirm", "From eval?");
    await send("handle_dialog", { tab_id: tab, accept: false });
  });

  await test("clicking an upload button reports a file chooser", async () => {
    const res = await send("click", { tab_id: tab, selector: "#pick" });
    assert(res.file_chooser, `no file_chooser reported: ${JSON.stringify(res)}`);
    assert(res.file_chooser.multiple === false, JSON.stringify(res.file_chooser));
  });

  await test("upload_file fills the pending chooser", async () => {
    await send("upload_file", { tab_id: tab, paths: [UP_A] });
    await sleep(200);
    assert((await out()) === "picked:a.txt/3", `out=${await out()}`);
  });

  await test("upload_file by selector, multiple files, no click needed", async () => {
    await send("upload_file", { tab_id: tab, selector: "#multi", paths: [UP_A, UP_B] });
    await sleep(200);
    assert((await out()) === "multi:a.txt,b.txt", `out=${await out()}`);
  });

  await test("upload_file with no target and several inputs asks which one", async () => {
    let err = null;
    try { await send("upload_file", { tab_id: tab, paths: [UP_A] }); } catch (e) { err = e; }
    assert(err && /selector/.test(err.message), err ? err.message : "succeeded");
  });

  await test("a normal click is not slowed or annotated", async () => {
    const res = await send("click", { tab_id: tab, selector: "#out" });
    assert(!res.dialog && !res.file_chooser, JSON.stringify(res));
  });

  await browser.close();
  wss.close();

  console.log(cyan("\n=== Results ==="));
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).length;
  console.log(`${green(`${passed} passed`)}, ${failed > 0 ? red(`${failed} failed`) : "0 failed"}`);
  if (failed > 0) {
    console.log(red("\nFailed:"));
    for (const r of results.filter((r) => !r.pass)) {
      console.log(red(`  - ${r.name}: ${r.error}`));
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(red(`\nFatal: ${err.message}`));
  process.exit(1);
});
