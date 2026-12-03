/* Optional browser acceptance with deterministic data; run from the checkout. */
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { chromium } = require(process.env.VINIPER_PLAYWRIGHT_MODULE || "playwright-core");

const assets = path.resolve("resources/viniper-ui/static");
const appearance = {theme: "system", font_size: "normal"};
const rows = Array.from({length: 40}, (_, i) => ({
  id: "item-" + i, title: "资料 " + i, name: "资料 " + i, description: "演示", status: "complete", tools: [],
}));

async function respond(route) {
  const {hostname, pathname} = new URL(route.request().url());
  if (hostname !== "viniper.test") return route.abort();
  if (pathname === "/" || pathname.startsWith("/static/")) {
    const file = path.resolve(assets, pathname === "/" ? "index.html" : pathname.slice("/static/".length));
    assert.ok(file.startsWith(assets + path.sep));
    return route.fulfill({path: file});
  }
  const settings = {appearance, workspace: {}, provider: {}};
  switch (pathname) {
    case "/api/settings":
      return route.fulfill({json: {settings, font_sizes: ["normal", "lg"].map(id => ({id, label: id}))}});
    case "/api/status":
      return route.fulfill({json: {version: "3.0.1", settings, models: [], provider: {}, permissions: {}}});
    case "/api/plugins": return route.fulfill({json: {plugins: rows}});
    case "/api/goals": return route.fulfill({json: {goals: rows}});
    default: return route.fulfill({json: {skills: [], sessions: [], schedules: [], items: []}});
  }
}

async function checkCatalog(page, {view, filter, row, back, search}) {
  await page.locator(`button[data-view="${view}"]`).click();
  await page.locator(filter).click();
  await page.locator(search).fill("资料");
  const selected = page.locator(row);
  await selected.scrollIntoViewIfNeeded();
  const before = await selected.evaluate(node => node.getBoundingClientRect().top);
  await selected.click();
  await page.locator(back).filter({visible: true}).first().click();
  assert.equal(await page.locator(search).inputValue(), "资料");
  assert.equal(await page.locator(filter).getAttribute("aria-pressed"), "true");
  const after = await selected.evaluate(node => ({
    focused: document.activeElement === node, top: node.getBoundingClientRect().top,
  }));
  assert.ok(after.focused);
  assert.ok(Math.abs(before - after.top) <= 2, `${view} row moved from ${before} to ${after.top}`);
}

async function checkAppearance(page) {
  await page.emulateMedia({colorScheme: "light"});
  await page.locator("button[data-view=settings]").click();
  await page.locator("#appearance-tab").click();
  const preview = page.locator("#reading-preview");
  await page.waitForFunction(() => document.querySelector("#reading-preview").dataset.theme === "light");
  const surface = () => page.locator("body").evaluate(node => getComputedStyle(node).backgroundColor);
  const light = await surface();
  await page.emulateMedia({colorScheme: "dark"});
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  assert.equal(await preview.getAttribute("data-theme"), "dark");
  const dark = await surface();
  assert.notEqual(light, dark);
  assert.equal(await preview.evaluate(node => getComputedStyle(node).backgroundColor), dark);

  await page.locator("label:has(input[name=theme][value=light])").click();
  await page.locator("label:has(input[name=font-size][value=lg])").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await preview.getAttribute("data-theme"), "light");
  assert.equal(await preview.evaluate(node => getComputedStyle(node).backgroundColor), light);
  const size = () => page.locator(".preview-answer").evaluate(node => getComputedStyle(node).fontSize);
  assert.equal(await size(), "17px");
  await page.locator("[data-action=discard-settings]").click();
  assert.equal(await preview.getAttribute("data-theme"), "dark");
  assert.equal(await size(), "15px");
}

test("catalog navigation and reading preview in the actual desktop renderer", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    const page = await browser.newPage({viewport: {width: 1150, height: 640}});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    await page.route("**/*", respond);
    await page.goto("http://viniper.test/");
    await checkCatalog(page, {view: "extensions", filter: "[data-extension-filter=plugins]", row: '[data-plugin="item-30"]',
      back: "[data-action=back-extensions]", search: "#extension-search"});
    await checkCatalog(page, {view: "tasks", filter: "[data-task-filter=closed]", row: '[data-record-kind=goals][data-record-id="item-30"]',
      back: "[data-action=back-tasks]", search: "#task-search"});
    await checkAppearance(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("reconnecting after the last event announces the outcome reported by the desktop host", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    for (const [status, announcement] of [["failed", "任务未完成"], ["cancelled", "任务已停止"], ["completed", "任务已完成"]]) {
      const page = await browser.newPage();
      const methods = [];
      let created = false;
      const session = {id: "s", session_id: "s", name: "隔离会话", mode: "viniper", model: "demo-default", workdir: "/fixture", messages: []};
      await page.route("**/*", async route => {
        const p = new URL(route.request().url()).pathname;
        const method = route.request().method();
        if (p === "/api/sessions") {
          if (method === "POST") { created = true; return route.fulfill({json: session}); }
          return route.fulfill({json: {sessions: created ? [session] : []}});
        }
        if (p === "/api/sessions/s") return route.fulfill({json: {...session, last_run_status: status, messages: [
          {role: "user", content: "测试"},
          {role: "assistant", content: "保留的正文", elapsed_seconds: 2, error: status === "failed", cancelled: status === "cancelled"},
        ]}});
        if (p === "/api/runs/s") {
          methods.push(method);
          if (method === "POST") return route.fulfill({contentType: "text/event-stream", headers: {"X-Viniper-Run-Id": "r"},
            body: 'data: {"type":"text","sequence":1,"run_id":"r","content":"保留的正文"}\n\n'});
          return route.fulfill({json: {ok: true, run: {run_id: "r", status, terminal: true, active: false}}});
        }
        return respond(route);
      });
      await page.goto("http://viniper.test/");
      await page.locator("#prompt").fill("测试");
      await page.locator("#send-button").click();
      await page.waitForFunction(() => document.querySelector("#sr-announcer").textContent.startsWith("任务"), undefined, {timeout: 5000});
      assert.equal(await page.locator("#sr-announcer").textContent(), announcement);
      assert.match(await page.locator("#messages").textContent(), /保留的正文/u);
      assert.deepEqual(methods, ["POST", "GET"]);
      await page.close();
    }
  } finally { await browser.close(); }
});

test("an older startup status cannot undo settings saved while the service was loading", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  const initial = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    const page = await browser.newPage({colorScheme: "light"});
    page.setDefaultTimeout(8000);
    let first = true, theme = "light";
    await page.route("**/*", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/settings" && route.request().method() === "PUT") {
        theme = route.request().postDataJSON().settings.appearance.theme;
        return route.fulfill({json: {ok: true}});
      }
      if (pathname !== "/api/status") return respond(route);
      const captured = theme;
      if (first) {
        first = false;
        initial.resolve();
        await release.promise;
      }
      return route.fulfill({json: {version: "3.0.1", models: [], permissions: {}, settings: {appearance: {theme: captured}}}});
    });
    await page.goto("http://viniper.test/", {waitUntil: "commit"});
    await initial.promise;
    await page.locator("button[data-view=settings]").click();
    await page.locator("#appearance-tab").click();
    await page.locator("label:has(input[name=theme][value=dark])").click();
    await page.locator("#settings-form [type=submit]").click();
    await page.waitForFunction(() => document.querySelector("#settings-result").textContent === "设置已保存");
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    release.resolve();
    await page.evaluate(async () => { await import(document.querySelector('script[src*="/v2/app.js"]').src); });
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  } finally {
    release.resolve();
    await browser.close();
  }
});

test("a settings refresh preserves the warning for the selected model and switching back clears it", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const models = ["default-model", "busy-model"].map(id => ({id, label: id}));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/status") return route.fulfill({json: {
        version: "3.0.1", model: "default-model", model_notice: null, models, settings: {}, permissions: {},
      }});
      if (url.pathname === "/api/model-notice") return route.fulfill({json: {
        notice: url.searchParams.get("model") === "busy-model" ? {message: "模型正在恢复"} : null,
      }});
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator("#prompt").fill("测试草稿");
    const select = async value => {
      await page.locator("#model-button").click();
      await page.locator(`[data-menu-action=model][data-value="${value}"]`).click();
    };
    await select("busy-model");
    await page.waitForFunction(() => document.querySelector("#model-notice").textContent === "模型正在恢复");
    assert.equal(await page.locator("#send-button").isDisabled(), true);
    await page.locator("button[data-view=settings]").click();
    await page.locator("#appearance-tab").click();
    await page.locator("label:has(input[name=theme][value=dark])").click();
    await page.locator("#settings-form [type=submit]").click();
    await page.waitForFunction(() => document.querySelector("#settings-result").textContent === "设置已保存");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#model-notice").textContent(), "模型正在恢复");
    assert.equal(await page.locator("#send-button").isDisabled(), true);
    await select("default-model");
    await page.waitForFunction(() => !document.querySelector("#send-button").disabled);
    assert.equal(await page.locator("#model-notice").isVisible(), false);
  } finally {
    await browser.close();
  }
});

test("queue recovery actions and a late poll follow the confirmed session receipt", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    const page = await browser.newPage({viewport: {width: 1150, height: 650}});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    const session = {id:"s", session_id:"s", name:"队列验收", mode:"viniper", workdir:"/fixture", messages:[]};
    let items = [{id:"q", text:"核对归属", status:"unconfirmed"}], hold = false;
    let held, release;
    const waiting = new Promise(resolve => { held = resolve; });
    const proceed = new Promise(resolve => { release = resolve; });
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/sessions") return route.fulfill({json:{sessions:[session]}});
      if (path === "/api/sessions/s") return route.fulfill({json:session});
      if (path.endsWith("/queue/q/retry") && route.request().method() === "POST") {
        items = [{...items[0], status:"queued"}];
        return route.fulfill({json:{ok:true, item:items[0]}});
      }
      if (path.endsWith("/s/queue")) {
        const saved = [...items];
        if (hold) { hold = false; held(); await proceed; }
        return route.fulfill({json:{items:saved}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-session="s"]').first().click();
    await page.setViewportSize({width:720, height:600});
    await page.getByText("待核对", {exact:true}).waitFor();
    await page.getByRole("button",{name:"核对后重新排队"}).click();
    await page.getByText("待核对", {exact:true}).waitFor({state:"detached"});
    hold = true;
    const read = page.evaluate(async () => (await import("/static/v2/queue.js")).refreshQueue("s"));
    await waiting;
    await page.evaluate(async () => {
      const {projectEvent} = await import("/static/v2/conversation.js");
      window.queueCheckRun = {sessionId:"s", message:{}, sequence:0};
      projectEvent(window.queueCheckRun,{type:"queue_dispatch",sequence:1,item:{id:"q",text:"核对归属"}});
    });
    await page.getByText("正在发送", {exact:true}).waitFor();
    assert.equal(await page.locator('#queue [data-cancel-queue]').count(), 0);
    items = [];
    await page.evaluate(async () => (await import("/static/v2/conversation.js")).projectEvent(window.queueCheckRun,
      {type:"queue_removed",sequence:2,item_id:"q"}));
    release();
    await read;
    assert.ok(await page.locator("#queue").isHidden());
    assert.deepEqual(errors,[]);
  } finally {
    await browser.close();
  }
});

test("the context ring and its open details follow the same streamed measurement", async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const model = "fixture-model";
    const session = {id: "s", session_id: "s", name: "用量检查", mode: "viniper", workdir: "/fixture", model, messages: [],
      context_usage: {model, context_limit: 4096, used_tokens: 0, ratio: 0, source: "unavailable"}};
    const pendingRead = Promise.withResolvers(), releaseRead = Promise.withResolvers();
    await page.route("**/*", async route => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/status") return route.fulfill({json: {mode: "viniper", configured: true, models: [{id: model}],
        provider: {model}, settings: {appearance, workspace: {}}, permissions: {}}});
      if (p === "/api/sessions") return route.fulfill({json: {sessions: [session]}});
      if (p === "/api/sessions/s") return route.fulfill({json: session});
      if (p === "/api/sessions/s/usage") {
        pendingRead.resolve();
        await releaseRead.promise;
        return route.fulfill({json:{usage:{...session.context_usage, used_tokens:73}}});
      }
      return respond(route);
    });
    // Control individual SSE frames while the actual composer and stream reader are running.
    await page.addInitScript(() => {
      const fetchNormally = window.fetch.bind(window);
      window.fetch = (input, options) => {
        if (new URL(input, location.href).pathname !== "/api/runs/s" || options?.method !== "POST") return fetchNormally(input, options);
        return Promise.resolve(new Response(new ReadableStream({start(controller) {
          let sequence = 0;
          window.emitFrame = frame => {
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({...frame, run_id: "r", sequence: ++sequence}) + "\n\n"));
            if (frame.type === "done") controller.close();
          };
        }}), {headers: {"Content-Type": "text/event-stream", "X-Viniper-Run-Id": "r"}}));
      };
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-session="s"]').first().click();
    const button = page.locator("#context-button");
    await button.click();
    const amount = page.locator(".context-details p");
    assert.equal(await amount.textContent(), "— / 4096 tokens");
    assert.doesNotMatch(await button.getAttribute("data-hint"), /0%/);
    await button.click();
    await page.locator("#model-button").click();
    await page.locator('[data-menu-action="model"][data-value="fixture-model"]').click();
    await pendingRead.promise;
    await page.locator("#prompt").fill("核对上下文用量");
    await page.locator("#send-button").click();
    await page.waitForFunction(() => typeof window.emitFrame === "function");
    await button.click();
    const budget = used => ({model, used_tokens: used, context_limit: 4096, source: "real", ratio: used / 4096});
    await page.evaluate(usage => window.emitFrame({type:"usage", usage}), budget(0));
    await page.getByText("0 / 4096 tokens", {exact:true}).waitFor();
    await page.evaluate(usage => window.emitFrame({type:"usage", usage}), {...budget(1024), storage_pending:true});
    await page.getByText("1024 / 4096 tokens", {exact:true}).waitFor();
    assert.match(await button.getAttribute("data-hint"), /25%/);
    assert.match(await page.locator(".context-details").textContent(), /尚未保存/);
    session.context_usage = {...budget(1024), source:"estimated"};
    await page.evaluate(() => window.emitFrame({type:"done", status:"completed"}));
    await page.waitForFunction(() => document.querySelector(".context-details")?.textContent.includes("估算"));
    assert.doesNotMatch(await page.locator(".context-details").textContent(), /尚未保存/);
    const lateReply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions/s/usage");
    releaseRead.resolve();
    await (await lateReply).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await amount.textContent(), "1024 / 4096 tokens");
    Object.assign(session, {discussion:true, members:[{name:"出题",model},{name:"复核",model:"reviewer"}],
      context_usage:{...budget(91),model:"reviewer"}});
    await page.reload();
    await page.locator('[data-session="s"]').first().click();
    await button.click();
    assert.match(await page.locator(".context-details").textContent(), /计数模型：reviewer/);
  } finally { await browser.close(); }
});

test("overlapping sidebar navigation keeps drafts with the visible conversation through reload", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"]});
  try {
    const page = await browser.newPage({viewport: {width:1150,height:650}});
    page.setDefaultTimeout(5000);
    const sessions = ["a","b","c"].map(id => ({id,session_id:id,name:"会话 "+id,mode:"viniper",workdir:"/fixture",messages:[]}));
    let resume, delay = false, sent = 0;
    const release = new Promise(resolve => { resume = resolve; });
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === "POST" && path.startsWith("/api/runs/")) sent++;
      if (path === "/api/sessions") return route.fulfill({json:{sessions}});
      const row = sessions.find(s => path === "/api/sessions/" + s.id);
      if (row) {
        if (row.id === "b" && delay) { delay = false; await release; }
        return route.fulfill({json:row});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    const prompt = page.locator("#prompt");
    const select = async id => {
      await page.locator('[data-session="' + id + '"]').click();
      await page.waitForFunction(id => document.querySelector("#session-title").textContent === "会话 "+id,id);
    };
    await prompt.fill("新会话草稿");
    await select("b");
    await prompt.fill("乙的原草稿");
    await select("a");
    await prompt.fill("甲的原草稿");
    delay = true;
    await Promise.all([page.waitForRequest(r => new URL(r.url()).pathname === "/api/sessions/b"),
      page.locator('[data-session="b"]').click()]);
    await prompt.fill("仍在甲中编辑");
    assert.ok(await page.locator("#send-button").isDisabled(), "send still targets the previous conversation");
    await prompt.press("Enter");
    await select("c");
    const late = page.waitForResponse(r => new URL(r.url()).pathname === "/api/sessions/b");
    resume();
    await late;
    await select("b");
    assert.equal(await prompt.inputValue(), "乙的原草稿");
    await select("a");
    assert.equal(sent, 0);
    assert.equal(await prompt.inputValue(), "仍在甲中编辑");
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#session-title").textContent === "会话 a");
    assert.equal(await prompt.inputValue(), "仍在甲中编辑");
    await page.locator('[data-action="new-chat"]').first().click();
    assert.equal(await prompt.inputValue(), "新会话草稿");
  } finally { await browser.close(); }
});

test("a delayed goal submission leaves the next message in the composer and its saved draft", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const session = {id:"s",session_id:"s",name:"目标草稿",mode:"viniper",task_mode:"goal",workdir:"/fixture",messages:[]};
    const finish = Promise.withResolvers();
    await page.route("**/*",async route => {
      const path = new URL(route.request().url()).pathname, method = route.request().method();
      if (path === "/api/sessions") return route.fulfill({json:{sessions:[session]}});
      if (path === "/api/sessions/s") return route.fulfill({json:session});
      if (path === "/api/goals" && method === "POST") {
        assert.equal(route.request().postDataJSON().prompt,"先核对端点");
        return route.fulfill({json:{goal:{id:"g"}}});
      }
      if (path === "/api/goals/g" && method === "PATCH") {
        await finish.promise;
        return route.fulfill({json:{ok:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-session="s"]').click();
    await page.waitForFunction(() => document.querySelector("#session-title").textContent === "目标草稿");
    const prompt = page.locator("#prompt");
    await prompt.fill("先核对端点");
    await Promise.all([page.waitForRequest(req => req.method() === "PATCH" && new URL(req.url()).pathname === "/api/goals/g"),
      page.locator("#send-button").click()]);
    await prompt.fill("下一条检查图像");
    finish.resolve();
    await page.getByText("目标已开始，可随时暂停",{exact:true}).waitFor();
    assert.equal(await prompt.inputValue(),"下一条检查图像");
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#session-title").textContent === "目标草稿");
    assert.equal(await prompt.inputValue(),"下一条检查图像");
  } finally { await browser.close(); }
});

test("removing the selected empty chat preserves an existing new-chat draft", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const session = {id:"s",session_id:"s",name:"待移除",mode:"viniper",messages:[],workdir:"/fixture"};
    let sessions = [session];
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/sessions") return route.fulfill({json:{sessions}});
      if (path === "/api/sessions/s" && route.request().method() === "DELETE") {
        sessions = [];
        return route.fulfill({json:{ok:true,deleted:true}});
      }
      if (path === "/api/sessions/s") return route.fulfill({json:session});
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator("#prompt").fill("新对话中的独立草稿");
    await page.locator('[data-session="s"]').click();
    await page.waitForFunction(() => document.querySelector("#session-title").textContent === "待移除");
    const removeChat = async () => {
      await page.locator('[data-session-menu="s"]').click();
      await page.locator('[data-menu-action="delete-session"]').click();
      await page.locator("#dialog").getByRole("button",{name:"删除",exact:true}).click();
      await page.locator('[data-session="s"]').waitFor({state:"detached"});
    };
    await removeChat();
    assert.equal(await page.locator("#prompt").inputValue(), "新对话中的独立草稿");
    sessions = [session];
    await page.reload();
    assert.equal(await page.locator("#prompt").inputValue(), "新对话中的独立草稿");
    await page.locator('[data-session="s"]').click();
    await page.waitForFunction(() => document.querySelector("#session-title").textContent === "待移除");
    await page.locator("#prompt").fill("先核对定义域");
    await removeChat();
    assert.equal(await page.locator("#prompt").inputValue(), "先核对定义域\n\n新对话中的独立草稿");
    await page.reload();
    assert.equal(await page.locator("#prompt").inputValue(), "先核对定义域\n\n新对话中的独立草稿");
  } finally { await browser.close(); }
});

test("a waiting submission in one conversation does not hold another composer", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const finish = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const sessions = ["a","b"].map(id => ({id,session_id:id,name:"目标 "+id,mode:"viniper",task_mode:"goal",workdir:"/fixture",messages:[]}));
    const submitted = [];
    await page.route("**/*",async route => {
      const path = new URL(route.request().url()).pathname, method=route.request().method();
      if (path === "/api/sessions") return route.fulfill({json:{sessions}});
      const row=sessions.find(s=>path === "/api/sessions/"+s.id);
      if (row) return route.fulfill({json:row});
      if (path === "/api/goals" && method === "POST") {
        const id = route.request().postDataJSON().session_id;
        submitted.push(id);
        return route.fulfill({json:{goal:{id}}});
      }
      if (path.startsWith("/api/goals/") && method === "PATCH") {
        if (path.endsWith("/a")) await finish.promise;
        return route.fulfill({json:{ok:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    const send=page.locator("#send-button");
    const edit=async id=>{
      await page.locator('[data-session="'+id+'"]').click();
      await page.waitForFunction(id => document.querySelector("#session-title").textContent === "目标 "+id,id);
      await page.locator("#prompt").fill("核对 "+id);
    };
    await edit("a");
    await Promise.all([page.waitForRequest(r=>new URL(r.url()).pathname === "/api/goals/a"),send.click()]);
    const waitingOwnerDisabled = await send.isDisabled();
    await edit("b");
    assert.ok(await send.isEnabled(),"an unrelated admission blocks this conversation");
    await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname === "/api/goals/b"),send.click()]);
    assert.deepEqual(submitted,["a","b"]);
    assert.ok(waitingOwnerDisabled);
    finish.resolve();
  } finally { finish.resolve(); await browser.close(); }
});

test("guidance receipts clear only their own submitted draft across two running chats", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const finish = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const sessions = ["a","b"].map(id=>({id,session_id:id,name:"运行 "+id,mode:"viniper",workdir:"/fixture",
      active_run:{active:true,run_id:"run-"+id,status:"running"},messages:[{role:"assistant",pending:true,content:"正在处理"}]}));
    await page.addInitScript(()=>{
      const normal=window.fetch.bind(window);
      window.fetch=(input,options)=>{
        if (/^\/api\/runs\/[ab]\/events$/.test(new URL(input,location.href).pathname)) {
          return Promise.resolve(new Response(new ReadableStream(),{headers:{"Content-Type":"text/event-stream"}}));
        }
        return normal(input,options);
      };
    });
    const received=[];
    await page.route("**/*",async route=>{
      const path=new URL(route.request().url()).pathname;
      if (path==="/api/sessions") return route.fulfill({json:{sessions}});
      const row=sessions.find(s=>path==="/api/sessions/"+s.id);
      if (row) return route.fulfill({json:row});
      if (path.endsWith("/guidance")) {
        received.push(route.request().postDataJSON().message);
        if (path.includes("/a/")) await finish.promise;
        return route.fulfill({json:{ok:true}});
      }
      return respond(route);
    });
    const edit=async id=>{
      await page.locator('[data-session="'+id+'"]').click();
      await page.waitForFunction(id=>document.querySelector("#session-title").textContent==="运行 "+id,id);
      await page.locator("#prompt").fill("更正 "+id);
    };
    await page.goto("http://viniper.test/");
    await edit("a");
    const steer=page.locator("#steer-button");
    await Promise.all([page.waitForRequest(r=>new URL(r.url()).pathname.endsWith("/a/guidance")),steer.click()]);
    await edit("b");
    assert.ok(await steer.isEnabled(),"guidance in A blocked B");
    await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/b/guidance")),steer.click()]);
    await page.waitForFunction(()=>document.querySelector("#prompt").value==="");
    finish.resolve();
    await page.waitForFunction(()=>{
      const drafts=JSON.parse(sessionStorage.getItem("viniper.ui.sessionState.v1")).drafts;
      return !drafts.a && !drafts.b;
    });
    assert.deepEqual(received,["更正 a","更正 b"]);
    await page.reload();
    await page.waitForFunction(()=>document.querySelector("#session-title").textContent==="运行 b");
    assert.equal(await page.locator("#prompt").inputValue(),"");
  } finally {finish.resolve();await browser.close();}
});

test("a late goal banner read cannot undo a newer goal receipt in the same chat", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const release = Promise.withResolvers();
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const session={id:"s",session_id:"s",name:"目标",mode:"viniper",workdir:"/fixture",task_mode:"goal",messages:[]};
    let hold=false, goals=[{id:"old",title:"旧目标",status:"paused"}];
    await page.route("**/*",async route=>{
      const path=new URL(route.request().url()).pathname, method=route.request().method();
      if(path==="/api/sessions") return route.fulfill({json:{sessions:[session]}});
      if(path==="/api/sessions/s") return route.fulfill({json:session});
      if(path==="/api/goals" && method==="GET"){
        const snapshot=goals;
        if(hold){hold=false;await release.promise;}
        return route.fulfill({json:{goals:snapshot}});
      }
      if(path==="/api/goals" && method==="POST") return route.fulfill({json:{goal:{id:"g"}}});
      if(path==="/api/goals/g" && method==="PATCH"){
        goals=[{id:"g",title:"当前目标",status:"active"}];
        return route.fulfill({json:{ok:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-session="s"]').click();
    await page.locator('#task-banner [data-goal-id="old"]').first().waitFor();
    hold=true;
    const started=page.waitForRequest(r=>new URL(r.url()).pathname==="/api/goals" && r.method()==="GET");
    const oldRead=page.evaluate(async()=> (await import(document.querySelector('script[src*="/v2/app.js"]').src)).refreshGoalBanner());
    await started;
    await page.locator("#prompt").fill("新目标");
    await page.locator("#send-button").click();
    const current=page.locator('#task-banner [data-goal-id="g"][data-task-action="stop"]');
    await current.waitFor();
    release.resolve();
    await oldRead;
    assert.ok(await current.isVisible(),"an older paused goal replaced the active goal");
  }finally{release.resolve();await browser.close();}
});

test("a selected attachment and its bytes stay with the originating conversation during navigation", { timeout: 20000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      const read = FileReader.prototype.readAsDataURL;
      window.releaseFileReads = () => { window.readsReleased = true; window.resumeFileRead?.(); };
      FileReader.prototype.readAsDataURL = function (file) {
        window.readCount = (window.readCount || 0) + 1;
        if (window.readsReleased) return read.call(this, file);
        window.resumeFileRead = () => read.call(this, file);
      };
    });
    const sessions = ["a", "b"].map(id => ({ id, session_id: id, name: id, mode: "viniper",
      task_mode: "goal", workdir: "/fixture", messages: [] }));
    const delivered = [];
    await page.route("**/*", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/sessions") return route.fulfill({ json: { sessions } });
      const session = sessions.find(row => pathname === "/api/sessions/" + row.id);
      if (session) return route.fulfill({ json: session });
      if (pathname === "/api/goals" && route.request().method() === "POST") {
        delivered.push(route.request().postDataJSON());
        return route.fulfill({ json: { goal: { id: "g" } } });
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    const select = async id => {
      await page.locator('[data-session="' + id + '"]').click();
      await page.waitForFunction(id => document.querySelector("#session-title").textContent === id, id);
    };
    await select("a");
    await page.locator("#file-input").setInputFiles({ name: "甲的资料.txt", mimeType: "text/plain", buffer: Buffer.from("只属于甲") });
    await select("b");
    await page.evaluate(() => window.releaseFileReads());
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.locator(".attachment-chip").count(), 0, "乙的输入框收到了甲的文件");
    await select("a");
    assert.match(await page.locator(".attachment-chip").innerText(), /甲的资料/);
    await page.evaluate(() => { window.readsReleased = false; window.resumeFileRead = null; });
    await page.locator("#prompt").fill("核对甲的附件");
    await page.locator("#send-button").click();
    await page.waitForFunction(() => typeof window.resumeFileRead === "function");
    await select("b");
    await page.locator("#prompt").fill("乙的草稿");
    await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === "/api/goals/g"),
      page.evaluate(() => window.releaseFileReads()),
    ]);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].session_id, "a");
    assert.deepEqual(delivered[0].attachments.map(a => [a.name, Buffer.from(a.data.split(",")[1], "base64").toString()]), [["甲的资料.txt", "只属于甲"]]);
    assert.equal(await page.locator("#prompt").inputValue(), "乙的草稿");
  } finally { await browser.close(); }
});

test("file selection enforces the host's single-file and combined attachment limits", async () => {
  const browser = await chromium.launch({ executablePath: process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args: ["--disable-extensions", "--disable-background-networking"] });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => new URL(route.request().url()).pathname === "/api/status"
      ? route.fulfill({ json: { settings: { appearance }, models: [], attachment_limits: { per_file_bytes: 4, total_bytes: 6 } } })
      : respond(route));
    await page.goto("http://viniper.test/");
    await page.waitForFunction(async () => {
      const url = new URL("api.js", document.querySelector('script[src*="/v2/app.js"]').src);
      return (await import(url)).state.status?.attachment_limits?.total_bytes === 6;
    });
    const pick = (name, size) => ({ name, mimeType: "text/plain", buffer: Buffer.alloc(size, "A") });
    const input = page.locator("#file-input"), chips = page.locator(".attachment-chip");
    await input.setInputFiles(pick("过大.txt", 5));
    assert.equal(await chips.count(), 0, "oversize file entered the draft");
    await input.setInputFiles(pick("已有.txt", 3));
    assert.equal(await chips.count(), 1);
    await input.setInputFiles([pick("第一份.txt", 1), pick("第二份.txt", 3)]);
    assert.equal(await chips.count(), 1, "a refused batch must leave the prior selection intact");
    await input.setInputFiles(pick("正好.txt", 3));
    assert.equal(await chips.count(), 2, "the exact batch boundary should be accepted");
  } finally { await browser.close(); }
});

test("a search result opens its own detail while the other directory is still loading", {timeout:25000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    for (const [kind, slow, detail] of [["goals","schedules","#task-record h1"],["skills","plugins","#detail-title"]]) {
      const page = await browser.newPage();
      const gate = Promise.withResolvers();
      const name = kind === "goals" ? "独立目标甲" : "独立技能乙";
      const record = {id:"target", name, title:name, display_name:name, mode:"viniper", status:"paused", prompt:"核对内容"};
      await page.route("**/*",async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === "/api/" + slow) { await gate.promise; return route.fulfill({json:{[slow]:[]}}); }
        if (pathname === "/api/" + kind) return route.fulfill({json:{[kind]:[record]}});
        if (pathname === "/api/skills/target") return route.fulfill({json:{...record,content:"独立详情正文"}});
        return respond(route);
      });
      try {
        await page.goto("http://viniper.test/");
        await page.locator('[data-action="quick"]').click();
        await page.locator("#navigator-query").fill(name);
        await page.getByRole("option").filter({hasText:name}).click();
        await page.locator(detail).filter({hasText:name}).waitFor({timeout:4000});
        if (kind === "skills") await page.getByText("独立详情正文", {exact:true}).waitFor();
      } finally {
        gate.resolve();
        await page.unrouteAll({behavior:"wait"});
        await page.close();
      }
    }
  } finally { await browser.close(); }
});

test("background polling joins the selected directory read without losing a search navigation", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    const goal = {id:"tracked",title:"需要打开的目标",status:"paused",prompt:"原文"};
    let requests = 0;
    await page.route("**/*", async route => {
      if (new URL(route.request().url()).pathname === "/api/goals") {
        requests++;
        if (requests > 1) { started.resolve(); await gate.promise; }
        return route.fulfill({json:{goals:[goal]}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-action="quick"]').click();
    await page.locator("#navigator-query").fill(goal.title);
    await page.getByRole("option").filter({hasText:goal.title}).click();
    await started.promise;
    await page.evaluate(async () => {
      const src = document.querySelector('script[src*="/v2/app.js"]').src;
      const tasks = await import(new URL("tasks.js",src));
      window.pendingCatalogPoll = tasks.loadTasks();
    });
    gate.resolve();
    await page.evaluate(() => window.pendingCatalogPoll);
    assert.equal(requests, 2, "polling started a duplicate in-flight goal read");
    await page.locator("#task-record h1").filter({hasText:goal.title}).waitFor({timeout:3000});
  } finally { gate.resolve(); await browser.close(); }
});

test("a saved goal stays current after an earlier list poll finishes", {timeout:18000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    let goal = {id:"edit-target", title:"编辑之前", prompt:"验收内容", status:"paused"};
    let holdNextRead = false;
    await page.route("**/*", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/goals/edit-target" && route.request().method() === "PATCH") {
        const {title, prompt} = route.request().postDataJSON();
        goal = {...goal, title, prompt};
        return route.fulfill({json:{changed:true}});
      }
      if (pathname === "/api/goals") {
        const snapshot = [goal];
        if (holdNextRead) { holdNextRead = false; started.resolve(); await gate.promise; }
        return route.fulfill({json:{goals:snapshot}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-record-id="edit-target"]').click();
    await page.locator('#task-record [data-task-action="edit"]').click();
    const title = page.locator('#task-edit-form [name="title"]');
    await title.fill("编辑后已保存");
    holdNextRead = true;
    await page.evaluate(async () => {
      const src = document.querySelector('script[src*="/v2/app.js"]').src;
      const tasks = await import(new URL("tasks.js",src));
      window.pendingCatalogPoll = tasks.loadTasks();
    });
    await started.promise;
    await page.locator('#task-edit-form [type="submit"]').click();
    const heading = page.locator("#task-record h1");
    await heading.filter({hasText:"编辑后已保存"}).waitFor({timeout:3000});
    gate.resolve();
    await page.evaluate(() => window.pendingCatalogPoll);
    assert.equal(await heading.textContent(), "编辑后已保存");
  } finally { gate.resolve(); await browser.close(); }
});

test("a retained goal exposes its attachment and only actions available without a conversation", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    const file = {name:"端点说明.txt", path:"/fixture/目标附件/端点说明.txt"};
    let openedFile;
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/goals") return route.fulfill({json:{goals:[{
        id:"kept", session_id:"removed", session_available:false, status:"paused", title:"保留目标", attachments:[file],
      }]}});
      if (url.pathname === "/api/files/open") {
        openedFile = route.request().postDataJSON().path;
        return route.fulfill({json:{ok:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-record-id="kept"]').click();
    const detail = page.locator("#task-record");
    await detail.getByText("会话已移除", {exact:true}).waitFor();
    assert.equal(await detail.locator('[data-session], [data-task-action="continue"]').count(), 0);
    assert.equal(await detail.locator('[data-task-action="delete"]').count(), 1);
    await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === "/api/files/open"),
      detail.getByRole("button", {name:file.name}).click()]);
    assert.equal(openedFile, file.path);
  } finally { await browser.close(); }
});

test("a schedule form keeps its submission on retry and represents pending registration in the detail", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    const submissions = [];
    let schedule;
    await page.route("**/*",async route => {
      const req = route.request(), pathname = new URL(req.url()).pathname;
      if (pathname === "/api/schedules" && req.method() === "POST") {
        const body = req.postDataJSON();
        submissions.push(body.submission_id);
        if (submissions.length === 1) return route.fulfill({status:503,json:{detail:"请重试"}});
        schedule = {...body,id:"queued-registration", name:body.title,enabled:false,status:"pending-registration"};
        return route.fulfill({status:202,json:{schedule}});
      }
      if (pathname === "/api/schedules") return route.fulfill({json:{schedules:schedule ? [schedule] : []}});
      if (pathname === "/api/schedules/queued-registration" && req.method() === "PATCH") {
        assert.equal(req.postDataJSON().action,"retry-registration");
        schedule = {...schedule, enabled:true,status:"active"};
        return route.fulfill({json:{changed:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-action="new-schedule"]').click();
    const form = page.locator("#task-edit-form");
    await form.locator('[name="title"]').fill("端点复核");
    await form.locator('[name="prompt"]').fill("检查分类讨论");
    await form.locator('[type="submit"]').click();
    await form.getByText("请重试",{exact:true}).waitFor();
    await form.locator('[type="submit"]').click();
    const detail=page.locator("#task-record");
    await detail.getByText("待登记",{exact:true}).waitFor();
    assert.match(submissions[0],/^[a-f0-9]{32}$/);
    assert.deepEqual(submissions,[submissions[0],submissions[0]]);
    assert.equal(await detail.locator('[data-task-action="resume"]').count(),0);
    await detail.getByRole("button",{name:"重试登记"}).click();
    await detail.getByText("已启用",{exact:true}).waitFor();
    await page.locator('[data-parent="task-detail"][data-action="back-tasks"]').click();
    assert.equal(await page.locator('[data-record-id="queued-registration"]').count(),1);
  } finally { await browser.close(); }
});

test("an unavailable schedule catalogue shows unconfirmed requests with a working reconciliation action", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    let complete = false;
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/schedules") return route.fulfill({json:{complete, schedules:[{id:"receipt",title:"已提交的任务",
        enabled:complete ? true : null,status:complete ? "active" : "registration-unknown"}]}});
      if (path === "/api/schedules/receipt") {
        assert.equal(route.request().postDataJSON().action,"retry-registration");
        complete = true;
        return route.fulfill({json:{changed:true}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.getByText("其余定时任务暂时无法读取").waitFor();
    await page.locator('[data-record-id="receipt"]').click();
    const detail = page.locator("#task-record");
    await detail.getByText("待核对", {exact:true}).waitFor();
    assert.equal(await detail.getByRole("button",{name:"继续",exact:true}).count(),0);
    await detail.getByRole("button",{name:"核对登记"}).click();
    await detail.getByText("已启用",{exact:true}).waitFor();
  } finally { await browser.close(); }
});

test("removal pending across a refresh stays withdrawn until the service confirms it", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    let removals = 0;
    await page.route("**/*",async route => {
      const req = route.request(), pathname = new URL(req.url()).pathname;
      if (pathname === "/api/schedules/to-withdraw" && req.method() === "DELETE") {
        removals++;
        return route.fulfill(removals === 1 ? {status:202,json:{changed:false,removal_pending:true}} : {json:{changed:true}});
      }
      if (pathname === "/api/schedules") return route.fulfill({json:{schedules:removals === 2 ? [] :
        [{id:"to-withdraw", title:"移除未确认", status:removals ? "pending-removal" : "pending-registration",enabled:false}]}});
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-record-id="to-withdraw"]').click();
    const detail = page.locator("#task-record");
    await detail.getByRole("button",{name:"移除定时任务"}).click();
    await page.locator('#dialog-actions [value="submit"]').click();
    await detail.getByText("待移除",{exact:true}).waitFor();
    assert.equal(await detail.locator('[data-task-action="retry-registration"],[data-task-action="resume"]').count(),0);
    await detail.getByRole("button",{name:"重试移除"}).click();
    await page.locator("#task-catalog").waitFor();
    assert.equal(await page.locator('[data-record-id="to-withdraw"]').count(),0);
    assert.equal(removals,2);
  } finally { await browser.close(); }
});

test("the task list reads no history and a late detail cannot overwrite another schedule", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const firstStarted = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  try {
    const page = await browser.newPage(), scopes = [];
    await page.route("**/*", async route => {
      const url=new URL(route.request().url());
      if (url.pathname !== "/api/schedules") return respond(route);
      const focus = url.searchParams.get("history_for");
      scopes.push(focus);
      if (focus === "a") { firstStarted.resolve(); await releaseFirst.promise; }
      return route.fulfill({json:{schedules:["a","b"].map(id => ({id,title:"任务"+id,status:"paused",enabled:false,
        history_loaded:id===focus, history:id===focus ? [{source:"timer",status:"accepted",detail:"历史记录"+id}] : []}))}});
    });
    await page.goto("http://viniper.test/");
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-record-id="a"]').click();
    await firstStarted.promise;
    const detail=page.locator("#task-record");
    await detail.getByText("正在读取派发记录…").waitFor();
    await page.locator('[data-parent="task-detail"][data-action="back-tasks"]').click();
    await page.locator('[data-record-id="b"]').click();
    await detail.getByText("历史记录b",{exact:true}).waitFor();
    releaseFirst.resolve();
    await page.unrouteAll({behavior:"wait"});
    assert.equal(await detail.getByText("历史记录a",{exact:true}).count(),0);
    assert.equal(scopes[0],"");
    assert.ok(scopes.includes("b") && !scopes.includes(null));
  } finally { releaseFirst.resolve(); await browser.close(); }
});

test("a project choice and its delayed write stay with the conversation that opened the picker", {timeout:22000}, async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  const saving=Promise.withResolvers(), finish=Promise.withResolvers();
  try {
    const page = await browser.newPage();
    const rows = ["a","b"].map(id => ({id,session_id:id,name:"会话 "+id,mode:"viniper",workdir:"/workspace/"+id,messages:[]}));
    let requested, refuse = false;
    page.setDefaultTimeout(4500);
    await page.addInitScript(() => {
      window.viniperDesktop = {onCommand() {}, setTitlebarTheme:async()=>{}, chooseProject:() => new Promise(resolve => { window.finishPicker=resolve; })};
    });
    await page.route("**/*", async route => {
      const req=route.request(), path=new URL(req.url()).pathname;
      if(path === "/api/sessions") return route.fulfill({json:{sessions:rows}});
      const row=rows.find(item=>path==="/api/sessions/"+item.id);
      if(row && req.method()==="PUT") {
        if (refuse) return route.fulfill({status:409,json:{detail:"此会话正在执行任务"}});
        requested=row.id;
        saving.resolve(); await finish.promise;
        row.workdir=req.postDataJSON().workdir; return route.fulfill({json:{ok:true,session:row}});
      }
      if(row) return route.fulfill({json:row});
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    const choose = async id => {
      await page.locator('[data-session="'+id+'"]').first().click();
      await page.waitForFunction(id=>document.querySelector("#session-title").textContent==="会话 "+id,id);
    };
    await choose("a");
    await page.locator('[data-action="project"]:visible').first().click();
    await page.waitForFunction(()=>typeof window.finishPicker==="function");
    await choose("b");
    await page.evaluate(()=>window.finishPicker("/workspace/new-a"));
    await saving.promise;
    const response = page.waitForResponse(r=>r.request().method()==="PUT");
    finish.resolve();
    await response;
    assert.equal(requested,"a","the picker changed ownership while it was open");
    assert.equal(await page.locator("#project-name").textContent(),"b");
    await choose("a");
    assert.equal(await page.locator("#project-name").textContent(),"new-a");
    refuse = true;
    await page.evaluate(()=>{delete window.finishPicker;});
    await page.locator('[data-action="project"]:visible').first().click();
    await page.waitForFunction(()=>typeof window.finishPicker==="function");
    const denied=page.waitForResponse(r=>r.request().method()==="PUT");
    await page.evaluate(()=>window.finishPicker("/workspace/refused"));
    assert.equal((await denied).status(),409);
    const value = await page.evaluate(async()=>{
      const src=document.querySelector('script[src*="/v2/app.js"]').src;
      return (await import(new URL("api.js",src))).state.workdir;
    });
    assert.equal(value,"/workspace/new-a");

  } finally { finish.resolve(); await browser.close(); }
});

test("settings preserve the instruction draft on conflict and save only against the version reviewed", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    let stored = "初稿";
    await page.route("**/*",async route => {
      const req=route.request();
      if (new URL(req.url()).pathname !== "/api/agent-instructions") return respond(route);
      if (req.method() === "PUT") {
        const {content,original}=req.postDataJSON();
        if (original !== stored) return route.fulfill({status:409,json:{detail:"规则已在其他位置修改", current_content:stored}});
        stored=content;
      }
      return route.fulfill({json:{ok:true,content:stored}});
    });
    await page.goto("http://viniper.test/");
    await page.locator('button[data-view=settings]').click();
    await page.locator("#instruction-tab").click();
    const field=page.locator('[name="instructions"]'), save=page.locator("#settings-form [type=submit]");
    await field.fill("窗口中的草稿");
    stored="其他窗口已保存的修订";
    await save.click();
    await page.locator("#instruction-conflict pre").getByText(stored,{exact:true}).waitFor();
    assert.equal(await field.inputValue(),"窗口中的草稿");
    assert.ok(await save.isDisabled());
    await page.getByRole("button",{name:"保留草稿继续编辑"}).click();
    await field.fill("核对两版后的规则");
    await save.click();
    await page.getByText("设置已保存",{exact:true}).waitFor();
    assert.equal(stored,"核对两版后的规则");
    await field.fill("另一个草稿");stored="磁盘当前完整规则";await save.click();
    await page.getByRole("button",{name:"采用磁盘版本"}).click();
    assert.equal(await field.inputValue(),stored);
    assert.equal(await page.locator("#instruction-conflict").isVisible(),false);
  } finally { await browser.close(); }
});

test("model service editor commutes appends, reviews conflicts, and saves only against reviewed list", async () => {
  const browser = await chromium.launch({executablePath:process.env.VINIPER_CHROMIUM_EXECUTABLE,
    args:["--disable-extensions","--disable-background-networking"]});
  try {
    const page = await browser.newPage();
    let stored = ["gpt-4o"];
    await page.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === "/api/settings") {
        return route.fulfill({json:{
          settings:{appearance, workspace:{}, provider:{}, service_models:{openai:stored}},
          model_services:[{id:"openai", label:"OpenAI", endpoint:"https://api.openai.com/v1"}],
          font_sizes:["normal","lg"].map(id => ({id, label:id})),
        }});
      }
      if (url.pathname === "/api/model-services/openai" && req.method() === "PUT") {
        const {models, original} = req.postDataJSON();
        if (JSON.stringify(original) === JSON.stringify(stored)) {
          stored = models;
          return route.fulfill({json:{ok:true, models:stored}});
        }
        if (stored.slice(0, original.length).every((m, i) => m === original[i]) &&
            models.slice(0, original.length).every((m, i) => m === original[i])) {
          stored = [...new Set([...stored, ...models.slice(original.length)])];
          return route.fulfill({json:{ok:true, models:stored}});
        }
        return route.fulfill({status:409, json:{detail:"模型列表已在其他位置修改，请核对已保存的版本。", current:stored}});
      }
      return respond(route);
    });
    await page.goto("http://viniper.test/");
    await page.locator("button[data-view=settings]").click();
    await page.locator("#connection-tab").click();
    await page.locator('[data-model-service="openai"]').click();
    const dialog = page.locator("#dialog");
    const textarea = dialog.locator('[name="models"]');
    const submit = dialog.locator('#dialog-actions [value="submit"]');
    assert.equal(await textarea.inputValue(), "gpt-4o");
    stored = ["gpt-4o", "o3-mini"];
    await textarea.fill("gpt-4.1");
    await submit.click();
    await dialog.locator(".edit-conflict pre").getByText("gpt-4o\no3-mini", {exact:true}).waitFor();
    assert.equal(await textarea.inputValue(), "gpt-4.1");
    await dialog.getByRole("button", {name:"保留草稿继续编辑"}).click();
    await textarea.fill("gpt-4o\no3-mini\ngpt-4.1");
    await submit.click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual(stored, ["gpt-4o", "o3-mini", "gpt-4.1"]);
    await page.locator('[data-model-service="openai"]').click();
    stored = ["o4-mini"];
    await textarea.fill("custom-1");
    await submit.click();
    await dialog.getByRole("button", {name:"采用已保存列表"}).click();
    assert.equal(await textarea.inputValue(), "o4-mini");
    assert.equal(await dialog.locator(".edit-conflict").isVisible(), false);
  } finally { await browser.close(); }
});
