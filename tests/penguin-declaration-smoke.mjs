import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

const directory = await mkdtemp(join(tmpdir(), 'geo-penguin-declaration-'));
let app;
try {
  const adapter = join(directory, 'adapter.cjs');
  await build({ stdin: { contents: "export {publishFilledDraft} from './src/main/publish-adapter.ts'; export {ensurePenguinDeclaration} from './src/main/penguin-adapter.ts';", resolveDir: process.cwd() },
    outfile: adapter, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const entry = join(directory, 'entry.cjs');
  await writeFile(entry, `const { app, BrowserWindow, session } = require('electron');
    global.adapter = require(${JSON.stringify(adapter)});
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(async () => {
      await session.defaultSession.protocol.handle('https', request => new Response(
        global.wrongRow ? '<article><span>测试图文稿（插图验证）</span><div>已发布</div></article><article><span>测试图文稿</span><div>草稿</div></article>' :
        new URL(request.url).pathname === '/main/management/articleManage'
          ? '<article><span>测试图文稿</span><div>审核中</div></article>' : '<body></body>',
        { headers: {'Content-Type':'text/html; charset=utf-8'} }));
      new BrowserWindow({width:850,height:650,show:false,webPreferences:{backgroundThrottling:false}}).loadURL('https://om.qq.com/main/creation/article');
    });`);
  app = await electron.launch({ args: [entry], executablePath: resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron') });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const declare = () => app.evaluate(({BrowserWindow}) => global.adapter.ensurePenguinDeclaration(BrowserWindow.getAllWindows()[0].webContents));
  for (const [label, mode] of [['该文章由 AI 生成', 'ai_generated'], ['该文章由AI辅助创作', 'ai_assisted'], ['无需标注', null]]) {
    await page.setContent(`<div id="articlePublish-selfDeclaration">添加内容自主声明</div>
      <script>
        window.confirmations = 0;
        document.querySelector('#articlePublish-selfDeclaration').onclick = function() {
          const dialog = document.createElement('div');
          dialog.setAttribute('role','dialog');
          dialog.innerHTML='<h3>发布内容自主声明</h3><label><input type=radio>${label}</label><button>确定</button>';
          dialog.querySelector('button').onclick = () => {
            window.confirmations++;
            this.textContent='作者声明：'+dialog.querySelector('label').textContent;
            dialog.remove();
          };
          document.body.append(dialog);
        };
      </script>`);
    if (mode) assert.deepEqual(await declare(), {aiDeclarationSelected: true, declarationMode: mode});
    else await assert.rejects(declare(), /PENGUIN_DECLARATION_NOT_APPLIED/);
    assert.equal(await page.evaluate(() => window.confirmations), mode ? 1 : 0);
  }
  await page.setContent(`<div id="articlePublish-selfDeclaration">作者声明：无需标注<button class="tag-close">×</button></div>
    <script>
      const declaration = document.querySelector('#articlePublish-selfDeclaration');
      declaration.querySelector('button').onclick = () => {
        declaration.innerHTML = '<button>添加内容自主声明</button>';
        declaration.querySelector('button').onclick = () => {
          const dialog = document.createElement('div');
          dialog.innerHTML = '<h3>添加内容自主声明</h3><label><input type=radio name=ai>该文章由AI辅助创作</label><label><input type=radio name=ai>该文章由AI生成</label><button>确认</button>';
          dialog.querySelector('button').onclick = () => {
            declaration.textContent = '作者声明：' + dialog.querySelector(':checked').parentNode.textContent;
            dialog.remove();
          };
          document.body.append(dialog);
        };
      };
    </script>`);
  assert.deepEqual(await declare(), {aiDeclarationSelected:true, declarationMode:'ai_generated'});
  const publish = (html = '') => app.evaluate(async ({ BrowserWindow }, html) => {
    const original = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => original(fn, Math.min(ms, 10), ...args);
    try { return await global.adapter.publishFilledDraft(BrowserWindow.getAllWindows()[0].webContents, 'penguin', '测试图文稿', html); }
    finally { global.setTimeout = original; }
  }, html);
  await page.setContent(`<input placeholder="标题" value="测试图文稿">
    <div class="articleCoverWrap"><img alt="封面"></div>
    <div class="ql-editor" contenteditable="true"><p>正文内容</p><img alt="残留正文图片"></div>
    <button onclick="window.clicked=true">发布</button>`);
  const stale = await publish('<p>正文内容</p>');
  assert.equal(stale.stage, 'draft_verify');
  assert.equal(stale.primaryClicked, false);
  assert.equal(await page.evaluate(() => !!window.clicked), false);
  await page.locator('.ql-editor img').evaluate(img => img.remove());
  await page.locator('button').evaluate(button => button.onclick = () => {
    history.replaceState({}, '', '/main/management/articleManage');
    document.body.innerHTML = '<article><span>测试图文稿</span><div>审核中</div></article>';
  });
  assert.equal((await publish('<p>正文内容</p>')).status, 'success');
  await page.goto('https://om.qq.com/main/creation/article');
  await page.setContent(`<button id=publish>发布</button>
    <script>
      window.clicks = 0;
      document.querySelector('#publish').onclick = () => {
        window.clicks++;
        document.body.insertAdjacentHTML('beforeend','<div class="omui-dialog-wrapper open"><h3>AI生成声明</h3><div id="ai_declaration_part_image">图片素材</div><button onclick="window.clicks++">提交</button></div>');
      };
    </script>`);
  const stopped = await publish();
  assert.equal(stopped.status, 'action_required');
  assert.equal(stopped.stage, 'ai_declaration');
  assert.equal(stopped.primaryClicked, true);
  assert.equal(stopped.confirmationClicked, false);
  assert.equal((await publish()).primaryClicked, false);
  assert.equal(await page.evaluate(() => window.clicks), 1);
  assert.equal(await page.locator('.omui-dialog-wrapper.open').count(), 1);
  await page.setContent(`<button onclick="history.replaceState({},'', '/main/material/videoManage');document.body.innerHTML='内容管理 视频素材 测试图文稿 已发布'">发布</button>`);
  const receipt = await publish();
  assert.equal(receipt.stage, 'management_reconcile');
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.url, 'https://om.qq.com/main/management/articleManage');
  await app.evaluate(() => { global.wrongRow = true; });
  await page.goto('https://om.qq.com/main/creation/article');
  await page.setContent(`<button onclick="location.href='/main/management/articleManage'">发布</button>`);
  assert.equal((await publish()).status, 'result_uncertain');
  console.log('Penguin author declaration, manual image declaration and management route passed');
} finally {
  await app?.close();
  await rm(directory, {recursive:true,force:true});
}
