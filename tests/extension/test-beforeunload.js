// Regression test: a page with a beforeunload handler ("Leave site? Changes you
// made may not be saved") must not wedge navigate / close_tab.
//
// Chrome only shows that prompt once the page has had a user gesture, and CDP
// input (our click/type) counts as one, so any form the bridge touched could
// trap the next navigate until its 55s timeout, and chrome.tabs.remove would
// hang on the same prompt.
// Fix: Page.enable on attach + auto-accept Page.javascriptDialogOpening of type
// "beforeunload", and attach before navigating or closing.

const puppeteer = require("puppeteer-core");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const path = require("path");
const { copyExtension, artifactDir } = require("./test-helpers");

const PORT = 7229;
const EXT_DST = artifactDir("beforeunload-ext");
const PROFILE_DIR = artifactDir("beforeunload-profile");

const FIXTURES = artifactDir("beforeunload-fixtures");
const GUARDED_FILE = path.join(FIXTURES, "guarded.html");
const PLAIN_FILE = path.join(FIXTURES, "plain.html");
fs.writeFileSync(GUARDED_FILE, `<!doctype html>
<html><head><title>guarded</title></head><body>
  <button id="dirty">edit</button>
  <script>
    window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "x"; });
  </script>
</body></html>`);
fs.writeFileSync(PLAIN_FILE, `<!doctype html><html><head><title>plain</title></head><body>plain</body></html>`);
const GUARDED = `file://${GUARDED_FILE}`;
const PLAIN = `file://${PLAIN_FILE}`;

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

  console.log(cyan("\n=== beforeunload Regression ===\n"));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tabs = await send("list_tabs", { all_tabs: true });
  const tabA = tabs[0].id;

  await test("navigate away from a page the bridge clicked on", async () => {
    await send("navigate", { tab_id: tabA, url: GUARDED });
    await send("click", { tab_id: tabA, selector: "#dirty" }); // user activation arms the prompt
    const res = await send("navigate", { tab_id: tabA, url: PLAIN });
    assert(res.title === "plain", `still on ${res.url}`);
  });

  await test("navigate away from a page the human clicked on (debugger not attached)", async () => {
    const page = await browser.newPage();
    await page.goto(GUARDED);
    await page.click("#dirty");
    const all = await send("list_tabs", { all_tabs: true });
    const tab = all.find((t) => t.title === "guarded");
    assert(tab, "guarded tab not found");
    const res = await send("navigate", { tab_id: tab.id, url: PLAIN });
    assert(res.title === "plain", `still on ${res.url}`);
  });

  await test("close_tab on a guarded page actually closes it", async () => {
    const page = await browser.newPage();
    await page.goto(GUARDED);
    await page.click("#dirty");
    const all = await send("list_tabs", { all_tabs: true });
    const tab = all.find((t) => t.title === "guarded");
    assert(tab, "guarded tab not found");
    await send("close_tab", { tab_id: tab.id });
    await sleep(1000);
    const after = await send("list_tabs", { all_tabs: true });
    assert(!after.some((t) => t.id === tab.id), "tab still open behind a Leave site? prompt");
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
