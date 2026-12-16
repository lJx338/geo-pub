import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

const directory = await mkdtemp(join(tmpdir(), 'geo-penguin-publish-'));
let app;
try {
  const adapter = join(directory, 'adapter.cjs');
  await build({ entryPoints: ['src/main/publish-adapter.ts'], outfile: adapter, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const entry = join(directory, 'entry.cjs');
  await writeFile(entry, `const { app, BrowserWindow, session } = require('electron');
    global.publish = require(${JSON.stringify(adapter)}).publishFilledDraft;
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(async () => {
      await session.defaultSession.protocol.handle('https', () => new Response('<!doctype html><html><body></body></html>', { headers: {'Content-Type':'text/html; charset=utf-8'} }));
      new BrowserWindow({width:850,height:650,show:false,webPreferences:{backgroundThrottling:false}}).loadURL('https://om.qq.com/main/creation/article');
    });`);
  app = await electron.launch({ args: [entry], executablePath: resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron') });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const setup = async () => {
    await page.goto('https://om.qq.com/main/creation/article');
    await page.setContent(`<style>button{padding:10px} .open{position:fixed;inset:90px 120px;background:white;border:1px solid} img{width:60px;height:40px}</style>
      <span contenteditable=true data-placeholder="请输入标题（5-64个字）">测试图文稿</span><button id=publish>发布</button>
      <script>
      window.clicks=[0,0]; window.marked=0;
      document.querySelector('#publish').onclick=()=>{
        ++window.clicks[0];
        if (window.marked===3) {
          history.replaceState({},'', '/main/management/articleManage');
          document.body.innerHTML='<button>已发布</button><article><span class=title>其他作品</span><div>已发布</div></article><article><span class=title>测试图文稿</span><div>审核中</div></article>';
          return;
        }
        const modal=document.createElement('div'); modal.className='omui-dialog-wrapper open';
        modal.innerHTML='<div class=omui-dialog-header>AI生成声明</div><div id=ai_declaration_part_image></div><div class=omui-dialog-footer><button>提交</button></div>';
        for(let i=0;i<3;i++) {
          const card=document.createElement('section');card.className='omui-thumb';
          card.innerHTML='<img src="https://inews.gtimg.com/om_bt/smoke'+i+'/641">';
          card.querySelector('img').onclick=()=>card.classList.toggle('is--selected');
          modal.querySelector('#ai_declaration_part_image').append(card);
        }
        modal.querySelector('button').onclick=()=>{
          ++window.clicks[1];window.marked=modal.querySelectorAll('.is--selected').length;
          modal.remove();
        };
        document.body.append(modal);
      };
      </script>`);
  };
  const publish = declaration => app.evaluate(({ BrowserWindow }, declaration) => global.publish(
    BrowserWindow.getAllWindows()[0].webContents, 'penguin', '测试图文稿', '', { penguinImageAiDeclaration: declaration, deadline: Date.now() + 25_000 }
  ), declaration);
  await setup();
  const stopped = await publish(undefined);
  assert.equal(stopped.stage, 'ai_declaration');
  assert.deepEqual(await page.evaluate(() => window.clicks), [1, 0]);
  await setup();
  const accepted = await publish('all');
  assert.equal(accepted.status, 'success', JSON.stringify({ accepted, clicks: await page.evaluate(() => window.clicks) }));
  assert.equal(accepted.stage, 'management_reconcile');
  assert.match(accepted.message, /审核中/);
  assert.deepEqual(await page.evaluate(() => [window.clicks, window.marked]), [[2, 1], 3]);
  console.log('Penguin publish smoke passed: explicit AI declaration, single native submit and exact-title receipt.');
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
