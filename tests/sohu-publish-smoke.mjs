import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

// Exercise real Chromium radio events and Electron mouse input on local pages only.
const directory = await mkdtemp(join(tmpdir(), 'geo-sohu-publish-'));
let app;
try {
  const adapter = join(directory, 'adapter.cjs');
  await build({ entryPoints: ['src/main/publish-adapter.ts'], outfile: adapter, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const entry = join(directory, 'main.cjs');
  await writeFile(entry, `const { app, BrowserWindow } = require('electron');
    global.publish = require(${JSON.stringify(adapter)}).publishFilledDraft;
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(() => {
      global.fixture = new BrowserWindow({ width: 960, height: 600, show: false, webPreferences: { backgroundThrottling: false } });
      global.fixture.loadURL('about:blank');
    });`);
  app = await electron.launch({ args: [entry], executablePath: resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron') });
  const page = await app.firstWindow();
  const radio = `<label class="el-radio"><span class="el-radio__inner">○</span>
    <input type="radio" name="declaration" id="ai" hidden><span class="el-radio__label">含有 AI 生成内容</span></label>`;
  const check = async (name, markup, setup, expected) => {
    await page.setContent(`<!doctype html><style>li { display:block; width:120px; padding:20px; }</style>
      <div contenteditable="true" style="height:850px"><label><input type="radio" checked>含有AI生成内容</label></div>
      <label><input type="radio" name="declaration">无需声明</label>
      <section>${markup}</section>
      <li class="publish-report-btn">发布</li>
      <script>
        window.submissions = [];
        window.changes = 0;
        document.querySelector('section').onchange = () => window.changes++;
        document.querySelector('li').onclick = () => {
          window.submissions.push(document.querySelector('#ai')?.checked === true);
          document.body.insertAdjacentHTML('beforeend','<p>测试标题 审核中</p>');
        };
        ${setup}
      </script>`);
    const result = await app.evaluate(async () => global.publish(global.fixture.webContents, 'sohu', '测试标题'));
    assert.equal(result.status, expected ? 'success' : 'action_required', name);
    assert.equal(result.primaryClicked, expected, name);
    assert.deepEqual(await page.evaluate(() => window.submissions), expected ? [true] : [], name);
    if (!expected) assert.equal(result.errorCode, 'SOHU_AI_DECLARATION_REQUIRED', name);
    console.log('passed:', name);
  };

  await check('late mount', '', `setTimeout(() => document.querySelector('section').innerHTML = ${JSON.stringify(radio)}, 180)`, true);
  await check('existing selection', radio, `document.querySelector('#ai').checked = true`, true);
  assert.equal(await page.evaluate(() => window.changes), 0);
  await check('label fallback when the inner click is ignored', radio, `
    document.querySelector('.el-radio__inner').onclick = event => event.preventDefault();`, true);
  await check('first selection lost to form replacement', radio, `
    document.querySelector('#ai').onchange = () => setTimeout(() => document.querySelector('section').innerHTML = ${JSON.stringify(radio)}, 80);`, true);
  assert.equal(await page.evaluate(() => window.changes), 2);
  await check('disabled radio with stale checked style', radio, `
    document.querySelector('#ai').disabled = true;
    document.querySelector('.el-radio').classList.add('is-checked');`, false);
  await check('unavailable outside the editor', '', '', false);
  await check('ambiguous declaration', radio + radio, '', false);
  await check('selection lost while positioning publish button', radio, `
    const button = document.querySelector('li');
    button.scrollIntoView = () => { document.querySelector('#ai').checked = false; };`, false);
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
