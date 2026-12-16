import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

const directory = await mkdtemp(join(tmpdir(), 'geo-penguin-body-smoke-'));
const imagePath = resolve('build/icon.png');
let app;
try {
  const adapter = join(directory, 'body.cjs');
  await build({ entryPoints: ['src/main/penguin-body-images.ts'], outfile: adapter, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const entry = join(directory, 'entry.cjs');
  await writeFile(entry, `const { app, BrowserWindow, session } = require('electron');
    global.adapter = require(${JSON.stringify(adapter)});
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(async () => {
      await session.defaultSession.protocol.handle('https', () => new Response(require('node:fs').readFileSync(${JSON.stringify(imagePath)}), { headers: {'Content-Type':'image/png'} }));
      new BrowserWindow({width:900,height:650,show:false,webPreferences:{backgroundThrottling:false}}).loadURL('about:blank');
    });`);
  app = await electron.launch({ args: [entry], executablePath: resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron') });
  const page = await app.firstWindow();
  const source = 'data:image/png;base64,' + (await readFile(imagePath)).toString('base64');
  const article = { title: '企鹅号插图', tags: [], blocks: [
    { type: 'paragraph', text: '第一段' }, { type: 'image', src: source, caption: '第一张图注' },
    { type: 'paragraph', text: '第二段' }, { type: 'image', src: source, caption: '第二张图注' },
  ] };
  const prepared = await app.evaluate((_, value) => global.adapter.preparePenguinBodyImages(value), article);
  await page.setContent(`<style>p{min-height:22px}.omui-dialog-wrapper{position:fixed;top:20px;right:20px;background:white}img{width:100px}</style>
    <exeditor-toolbar-button style="display:block" data-toolbar-item-of="imagePlugin" label="插入图片">插入图片</exeditor-toolbar-button>
    <button id="publish">发布</button><div contenteditable="true" class="ProseMirror">${prepared.document.blocks.map(block => `<p>${block.text}</p>`).join('')}</div>
    <script>
      const body=document.querySelector('.ProseMirror');
      body.pmViewDesc={ node:{ descendants(visit) {
        for(const block of body.children) {
          const photo=block.querySelector('img[src]');
          if(photo) visit({type:{name:'imagePlugin'},attrs:{info:{src:photo.src}}});
          else visit({type:{name:'text'},isText:true,text:block.textContent});
        }
      }}};
      window.uploads=0;window.published=false;
      document.querySelector('#publish').onclick=()=>window.published=true;
      document.querySelector('exeditor-toolbar-button').onclick=()=>{
        const marker=getSelection().anchorNode;
        const slot=(marker?.nodeType===Node.ELEMENT_NODE?marker:marker?.parentElement)?.closest('p');
        if(!slot||!body.contains(slot))throw Error('No insertion position');
        const dialog=document.createElement('div');dialog.className='omui-dialog-wrapper open';
        dialog.innerHTML='本地上传 免费正版图库<input type=file accept="image/png" multiple hidden><img class=omui-upload-image-item-thumb><div class=omui-dialog-footer><button disabled>确认</button></div>';
        const thumb=dialog.querySelector('img');const confirm=dialog.querySelector('button');
        dialog.querySelector('input').onchange=()=>{
          window.uploads++;thumb.src='https://inews.gtimg.com/om_bt/fixture-'+window.uploads+'/641';
          thumb.onload=()=>confirm.disabled=false;
        };
        confirm.onclick=()=>{
          const figure=document.createElement('figure');
          figure.innerHTML='<img src="'+thumb.src+'"><img class="ProseMirror-separator">';
          slot.before(figure);dialog.remove();
        };
        document.body.append(dialog);
      };
    </script>`);
  const uploaded = await app.evaluate(({ BrowserWindow }, slots) => global.adapter.uploadPenguinBodyImages(BrowserWindow.getAllWindows()[0].webContents, slots), prepared.images);
  assert.equal(uploaded.length, 2);
  assert.deepEqual(await page.evaluate(() => [...document.querySelector('.ProseMirror').children].filter(node => node.textContent || node.matches('figure'))
    .map(node => node.matches('figure') ? node.querySelector('img').src : node.textContent)), [
    '第一段', 'https://inews.gtimg.com/om_bt/fixture-1/641', '第一张图注', '第二段', 'https://inews.gtimg.com/om_bt/fixture-2/641', '第二张图注',
  ]);
  assert.deepEqual(await page.evaluate(() => [window.uploads, window.published]), [2, false]);
  const verify = () => app.evaluate(({ BrowserWindow }, expected) => global.adapter.verifyPenguinBodyImages(BrowserWindow.getAllWindows()[0].webContents, expected), uploaded);
  assert.equal(await verify(), 2);
  await page.locator('.ProseMirror figure').last().locator('img[src]').evaluate((picture, value) => { picture.src = value; }, source);
  await assert.rejects(verify(), /PENGUIN_BODY_IMAGE_VERIFY_FAILED/);
  console.log('Penguin body image smoke passed: native upload, original order and captions, separators, and rejection of local placeholders.');
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
