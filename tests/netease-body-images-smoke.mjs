import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

const directory = await mkdtemp(join(tmpdir(), 'geo-netease-body-smoke-'));
const imagePath = resolve('build/icon.png');
let app;
try {
  const adapter = join(directory, 'body.cjs');
  await build({
    stdin: { contents: `
      export { prepareBodyImageSlots } from './src/main/body-image-file.ts';
      export { uploadNeteaseBodyImages, verifyNeteaseBodyImages } from './src/main/netease-body-images.ts';
      export { applyNeteaseDraftOptions } from './src/main/netease-adapter.ts';
      export { publishFilledDraft } from './src/main/publish-adapter.ts';
    `, resolveDir: process.cwd(), loader: 'ts' },
    outfile: adapter, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
  });
  const entry = join(directory, 'entry.cjs');
  await writeFile(entry, `const { app, BrowserWindow, session } = require('electron');
    global.adapter = require(${JSON.stringify(adapter)});
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(async () => {
      await session.defaultSession.protocol.handle('https', () => new Response(require('node:fs').readFileSync(${JSON.stringify(imagePath)}), { headers: {'Content-Type':'image/png'} }));
      new BrowserWindow({width:900,height:650,show:false,webPreferences:{backgroundThrottling:false}}).loadURL('about:blank');
    });`);
  const executablePath = resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron');
  app = await electron.launch({ args: [entry], executablePath });
  const page = await app.firstWindow();
  const source = 'data:image/png;base64,' + (await readFile(imagePath)).toString('base64');
  const article = { title: '网易号正文配图', tags: [], blocks: [
    { type: 'paragraph', text: '第一段' }, { type: 'image', src: source, caption: '图注一' },
    { type: 'paragraph', text: '第二段' }, { type: 'image', src: source, caption: '图注二' },
    { type: 'image', src: source, caption: '图注三' },
  ] };
  const prepared = await app.evaluate((_, value) => global.adapter.prepareBodyImageSlots(value), article);
  await page.setContent(`<style>p{min-height:22px}.picture-adder{position:fixed;right:20px;top:20px;background:white}img{width:50px}</style>
    <textarea class="netease-textarea">${article.title}</textarea>
    <button class="rich-editor-panel-item"><img src="https://static.ws.126.net/icon_image.svg">插入图片</button>
    <button class="primary_button">发布</button><div contenteditable="true" class="public-DraftEditor-content">${prepared.document.blocks.map(block => `<p><span data-text="true">${block.text}</span></p>`).join('')}</div>
    <input type="radio" value="auto" checked>
    <div class="flex"><button class="box-trigger custom-switcher" value="true">声明</button><div class="ne-input-mask-content">选择声明内容</div></div>
    <script>
      const body=document.querySelector('.public-DraftEditor-content');
      window.uploads=0;window.published=false;
      body.addEventListener('keydown', event=>{
        if(event.key!=='Backspace'||window.ignoredMarkerDelete||!getSelection().toString().startsWith('配图位置'))return;
        window.ignoredMarkerDelete=true;
        event.preventDefault();
      });
      document.querySelector('.primary_button').onclick=()=>window.published=true;
      const declaration=document.querySelector('.ne-input-mask-content');
      declaration.onclick=()=>{
        const option=document.createElement('li');option.setAttribute('role','option');
        option.textContent='含AI生成内容';
        option.onclick=()=>{declaration.textContent=option.textContent;option.remove()};
        document.body.append(option);
      };
      document.querySelector('.rich-editor-panel-item').onclick=()=>{
        const slot=getSelection().anchorNode?.parentElement?.closest('p');
        if(!slot||!body.contains(slot))throw Error('No insertion position');
        const dialog=document.createElement('div');dialog.className='ne-modal picture-adder';
        dialog.innerHTML='本地上传<button class=ne-modal-close>关闭</button><input type=file name=pic accept="image/png" multiple hidden><div class=picture-item><img></div><div class=ne-modal-footer><button class=s-confirm-btn disabled>确定</button></div>';
        const thumb=dialog.querySelector('img');const confirm=dialog.querySelector('.s-confirm-btn');
        dialog.querySelector('.ne-modal-close').onclick=()=>dialog.remove();
        dialog.querySelector('input').onchange=event=>{
          const file=event.currentTarget.files[0];
          window.uploads++;
          confirm.textContent='确定(1)';
          const preview=URL.createObjectURL(file);
          thumb.src=preview;
          const retrying=window.uploads===1;
          if(retrying)setTimeout(()=>window.simulatedRetry=true,400);
          if(window.uploads===3){
            setTimeout(()=>window.simulatedExhausted=true,350);
            setTimeout(()=>{
              const error=document.createElement('div');error.className='picture-item-status error';error.textContent='上传失败 请重试';
              dialog.append(error);
              URL.revokeObjectURL(preview);
            }, 700);
            return;
          }
          setTimeout(()=>{
            URL.revokeObjectURL(preview);
            thumb.onload=()=>confirm.disabled=false;
            const number=window.uploads===4?3:window.uploads;
            thumb.src='https://dingyue.ws.126.net/fixture-'+number+'.png';
          }, retrying?1100:500);
        };
        confirm.onclick=()=>{
          const picture=document.createElement('div');picture.className='rich-editor-image-container';
          picture.contentEditable='false';
          picture.innerHTML='<img src="'+thumb.src+'"><span data-text="true">图片编辑控件</span>';
          slot.before(picture);dialog.remove();
        };
        document.body.append(dialog);
      };
    </script>`);
  const { uploaded, simulatedRetry, simulatedExhausted } = await app.evaluate(async ({ BrowserWindow }, slots) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const now = Date.now;
    let simulatedRetry = false;
    let simulatedExhausted = false;
    Date.now = () => now() + (simulatedRetry ? 130_000 : 0) + (simulatedExhausted ? 240_000 : 0);
    const monitor = setInterval(async () => {
      const state = await contents.executeJavaScript('({ retry: Boolean(window.simulatedRetry), exhausted: Boolean(window.simulatedExhausted) })').catch(() => null);
      if (state?.retry) simulatedRetry = true;
      if (state?.exhausted) simulatedExhausted = true;
    }, 40);
    try {
      const uploaded = await global.adapter.uploadNeteaseBodyImages(contents, slots, '');
      return { uploaded, simulatedRetry, simulatedExhausted };
    } finally {
      clearInterval(monitor);
      Date.now = now;
    }
  }, prepared.images);
  assert.equal(simulatedRetry, true);
  assert.equal(simulatedExhausted, true);
  assert.equal(await page.evaluate(() => window.ignoredMarkerDelete), true);
  assert.equal(uploaded.length, 3);
  assert.deepEqual(await page.evaluate(() => [...document.querySelector('.public-DraftEditor-content').children]
    .map(node => node.querySelector('img')?.src ?? node.textContent).filter(Boolean)), [
    '第一段', 'https://dingyue.ws.126.net/fixture-1.png', '图注一', '第二段', 'https://dingyue.ws.126.net/fixture-2.png', '图注二',
    'https://dingyue.ws.126.net/fixture-3.png', '图注三',
  ]);
  assert.deepEqual(await page.evaluate(() => [window.uploads, window.published]), [4, false]);
  const verify = () => app.evaluate(({ BrowserWindow }, expected) => global.adapter.verifyNeteaseBodyImages(BrowserWindow.getAllWindows()[0].webContents, expected), uploaded);
  assert.equal(await verify(), 3);
  const options = await app.evaluate(({ BrowserWindow }) => global.adapter.applyNeteaseDraftOptions(BrowserWindow.getAllWindows()[0].webContents));
  assert.deepEqual(options, { autoCoverSelected: true, aiDeclarationFound: true, aiDeclarationSelected: true });
  await page.locator('.rich-editor-image-container img').last().evaluate((picture, value) => { picture.src = value; }, source);
  await assert.rejects(verify(), /NETEASE_BODY_IMAGE_VERIFY_FAILED/);
  const publish = await app.evaluate(({ BrowserWindow }, { title, html }) => global.adapter.publishFilledDraft(BrowserWindow.getAllWindows()[0].webContents, 'netease', title, html), {
    title: article.title,
    html: '<p>第一段</p><p><img></p><p>图注一</p><p>第二段</p><p><img></p><p>图注二</p><p><img></p><p>图注三</p>',
  });
  assert.equal(publish.status, 'action_required');
  assert.match(publish.message, /正文图片=2\/3/);
  assert.equal(await page.evaluate(() => window.published), false);
  console.log('NetEase smoke passed: native upload retry, three images in order, and publish validation of uploaded media.');
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
