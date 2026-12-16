import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';

const directory = await mkdtemp(join(tmpdir(), 'geo-douyin-'));
const fixture = await readFile('tests/fixtures/douyin-editor.html');
const server = createServer((_, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixture); });
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const url = 'http://127.0.0.1:' + server.address().port;
const retryUrl = url + '/creator-micro/content/upload?scenario=retry-dirty';
const entry = join(directory,'main.cjs');
const launch = () => electron.launch({
  args: [entry],
  executablePath: resolve('node_modules/electron/dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron'),
  env: { ...process.env, GEO_PUBLISHER_TEST_PLATFORM_URL: retryUrl, GEO_PUBLISHER_USER_DATA_DIR: directory },
});
let app;
try {
  const adapter = join(directory,'adapter.cjs');
  await build({stdin:{contents:"export * from './src/main/douyin-adapter.ts'; export * from './src/main/douyin-management.ts';",resolveDir:process.cwd()},outfile:adapter,bundle:true,platform:'node',external:['electron']});
  const sessions = join(directory,'sessions.cjs');
  await build({entryPoints:['src/main/platform-sessions.ts'],outfile:sessions,bundle:true,platform:'node',external:['electron']});
  await writeFile(entry,`const {app,BrowserWindow} = require('electron');
    app.setPath('userData',${JSON.stringify(directory)});
    global.adapter=require(${JSON.stringify(adapter)});
    const {PlatformSessions,platformPartitionName}=require(${JSON.stringify(sessions)});
    global.PlatformSessions=PlatformSessions;
    global.partition=platformPartitionName;
    app.whenReady().then(()=>new BrowserWindow({show:false}).loadURL('about:blank'));`);
  app = await launch();
  const win = await app.firstWindow();
  const image = resolve('build/icon.png');
  const doc = {title:'测试图文',blocks:[{type:'paragraph',text:'测试段落'},{type:'heading',level:2,text:'测试标题'}],tags:['＃水球训练','水球训练','#深圳体育']};
  const expectedTopics = ['水球训练', '深圳体育'];
  const fill = (contentType,scenario='ok',document=doc,musicQuery='轻音乐',recentMusic=[]) => app.evaluate(({BrowserWindow},args) =>
    global.adapter.fillDouyinDraft(BrowserWindow.getAllWindows()[0].webContents,args.document,args.image,{contentType:args.contentType,aiGenerated:true,musicQuery:args.musicQuery},
      {companyName:'同名公司',serviceArea:'',materialPath:async ()=>args.second,recentMusic:async ()=>args.recentMusic},args.entry),
    {document,image,second:resolve('build/appx/Square44x44Logo.png'),contentType,musicQuery,recentMusic,entry:url+'/?scenario='+scenario});
  const publish = () => app.evaluate(({BrowserWindow},args) =>
    global.adapter.publishDouyinDraft(BrowserWindow.getAllWindows()[0].webContents,args.title,args.url,async () => undefined),{title:doc.title,url});
  const match = (kind, choices, query, area) => app.evaluate((_, args) =>
    global.adapter.selectDouyinOption(...args), [kind, choices, query, area]);
  assert.equal(await match('location', ['同名公司\n甲市','同名公司\n乙市'], '同名公司', '乙市'), '同名公司\n乙市');
  assert.equal(await match('location', ['同名公司\n甲市'], '同名公司', '乙市'), undefined);
  assert.equal(await match('music', ['舒缓节奏\n作者'], '舒缓', ''), '舒缓节奏\n作者');
  const photo = await fill('image_text','signed',{...doc,blocks:[...doc.blocks,{type:'image',materialId:'second'}]});
  assert.equal(photo.imageCount,2);
  assert.equal(photo.music,'舒缓轻音乐');
  assert.match(photo.location,/已跳过/);
  assert.equal(await win.evaluate(() => window.bodyPasted), true);
  assert.match(await win.locator('[contenteditable]').innerText(), /测试段落\n+测试标题/);
  assert.deepEqual(photo.topicsApplied, expectedTopics);
  assert.deepEqual(await win.locator('[contenteditable] [data-mention]').allTextContents(), ['水球训练', '#深圳体育']);
  assert.equal(await win.evaluate(()=>window.submissions || 0),0);
  assert.match((await publish()).message,/已提交审核/);
  const firstRhythm = await fill('image_text', 'ok', doc, '');
  assert.equal(await win.evaluate(() => window.musicSearchQuery), '适合发制造业图文，同时有节奏感的卡点音乐');
  assert.equal(firstRhythm.music, '图文卡点快闪节奏（剪辑版）');
  const nextRhythm = await fill('article', 'ok', doc, '', ['图文卡点快闪节奏']);
  assert.equal(nextRhythm.music, '自动化产线鼓点');
  assert.equal(await win.locator('[contenteditable] h2').innerText(), '测试标题');
  await win.locator('[contenteditable] h2').evaluate(heading => {
    const paragraph = document.createElement('p');
    paragraph.textContent = heading.textContent;
    heading.replaceWith(paragraph);
  });
  const flattenedArticle = await publish();
  assert.equal(flattenedArticle.errorCode, 'DOUYIN_PUBLISH_LAYOUT');
  assert.equal(flattenedArticle.primaryClicked, false);
  const unmatchedMusic = await fill('image_text','no-music');
  assert.match(unmatchedMusic.music,/没有可信匹配/);
  const missingMusic = await publish();
  assert.equal(missingMusic.status,'action_required');
  assert.equal(missingMusic.errorCode,'DOUYIN_MUSIC_REQUIRED');
  assert.equal(missingMusic.primaryClicked,false);
  assert.equal(await win.evaluate(()=>window.submissions || 0),0);

  await fill('image_text');
  await win.locator('#selected-music').evaluate(element => { element.textContent = ''; });
  assert.equal((await publish()).errorCode,'DOUYIN_MUSIC_REQUIRED');
  assert.equal(await win.evaluate(()=>window.submissions || 0),0);
  const article = await fill('article');
  assert.equal(article.verified,true);
  assert.equal(article.music,'舒缓轻音乐');
  assert.equal(await win.evaluate(() => window.bodyPasted), true);
  assert.deepEqual(article.topicsApplied, expectedTopics);
  assert.deepEqual(await win.locator('.topicSelector-fixture .topicText-fixture').allTextContents(), ['#水球训练', '#深圳体育']);
  assert.doesNotMatch(await win.locator('[contenteditable]').innerText(), /水球训练|深圳体育/);
  assert.match((await publish()).message,/已提交审核/);

  const illustrated = { ...doc, tags: [], blocks: [
    ...doc.blocks,
    { type: 'image', src: 'data:image/png;base64,' + (await readFile('build/appx/Square44x44Logo.png')).toString('base64'), caption: '配图说明' },
    { type: 'paragraph', text: '点击输入图片描述（最多30字）' },
    { type: 'list', ordered: false, items: ['第一项', '第二项'] },
    { type: 'quote', text: '正文引用' },
  ] };
  assert.equal((await fill('article', 'article-image', illustrated)).verified, true);
  assert.equal(await win.locator('textarea').inputValue(), '');
  assert.match(await win.locator('.ProseMirror').innerText(), /编辑图片/);
  await win.locator('.ProseMirror button').evaluate(button => button.remove());
  assert.match((await publish()).message, /已提交审核/);

  await fill('article', 'article-image', illustrated);
  await win.getByText('配图说明', { exact: true }).evaluate(caption => { caption.textContent = '修改说明'; });
  const changedCaption = await publish();
  assert.equal(changedCaption.errorCode, 'DOUYIN_PUBLISH_BODY');
  assert.equal(changedCaption.primaryClicked, false);
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  await assert.rejects(fill('article', 'article-image-loss', illustrated), error => {
    assert.match(error.message, /DOUYIN_READBACK_FAILED: .*正文字符数.*引用数（预期 1，读到 0）.*正文图片数（预期 1，读到 0）/);
    assert.doesNotMatch(error.message, /配图说明|正文引用|测试段落|封面|配乐/);
    return true;
  });
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  await fill('image_text');
  await win.locator('[contenteditable] [data-mention="#"]').evaluate(element => element.replaceWith(element.textContent));
  const plainTopic = await publish();
  assert.equal(plainTopic.errorCode, 'DOUYIN_PUBLISH_TOPICS');
  assert.equal(plainTopic.primaryClicked, false);
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  const delayedPhotoTopics = await fill('image_text', 'topic-delayed', { ...doc, tags: [...expectedTopics, '批次追溯'] });
  assert.deepEqual(delayedPhotoTopics.topicsApplied, [...expectedTopics, '批次追溯']);
  assert.deepEqual(delayedPhotoTopics.topicsUnmatched, []);
  await win.locator('[contenteditable]').evaluate(el => {
    el.__reactFiber$fixture.return.memoizedProps.textExtra.pop();
  });
  const lostTopicLink = await publish();
  assert.equal(lostTopicLink.errorCode, 'DOUYIN_PUBLISH_TOPICS');
  assert.equal(lostTopicLink.primaryClicked, false);

  const photoWithoutTopicLink = await fill('image_text', 'topic-unserialized', { ...doc, tags: ['水球训练', '批次追溯', '深圳体育'] });
  assert.deepEqual(photoWithoutTopicLink.topicsApplied, expectedTopics);
  assert.deepEqual(photoWithoutTopicLink.topicsUnmatched, ['批次追溯']);
  assert.doesNotMatch(await win.locator('[contenteditable]').innerText(), /批次追溯/);
  assert.match((await publish()).message, /已提交审核/);

  for (const type of ['image_text', 'article']) {
    const partial = await fill(type, 'topic-mixed', { ...doc, tags: ['水球训练', '未匹配话题', '深圳体育'] });
    assert.deepEqual(partial.topicsApplied, expectedTopics);
    assert.deepEqual(partial.topicsUnmatched, ['未匹配话题']);
    assert.doesNotMatch(await win.locator('[contenteditable]').innerText(), /未匹配话题/);
    assert.match((await publish()).message, /已提交审核/);
    assert.equal(await win.evaluate(() => window.submissions), 1);

    const allSkipped = await fill(type, 'topic-missing', { ...doc, tags: ['未匹配话题'] });
    assert.deepEqual(allSkipped.topicsApplied, []);
    assert.deepEqual(allSkipped.topicsUnmatched, ['未匹配话题']);
    assert.doesNotMatch(await win.locator('[contenteditable]').innerText(), /#/);
    assert.equal(await win.locator('[role=dialog]').count(), 0);
    assert.match((await publish()).message, /已提交审核/);
  }
  assert.deepEqual((await fill('article', 'topic-missing', { ...doc, tags: [] })).topicsApplied, []);

  assert.equal((await fill('article', 'cover-portal')).coverStatus, 'applied');
  assert.equal(await win.getByRole('heading', { name: '编辑封面' }).count(), 0);
  assert.match((await publish()).message, /已提交审核/);

  await fill('article', 'publish-portal');
  await win.evaluate(async () => {
    const publishButton = document.querySelector('#submit');
    publishButton.disabled = true;
    const preview = document.createElement('aside');
    preview.className = 'image-list-preview';
    const thumbnail = document.querySelector('#cover img').cloneNode();
    preview.append(thumbnail);
    document.querySelector('main').append(preview);
    await thumbnail.decode();
    document.querySelector('[contenteditable]').append('\u200b');
    setTimeout(() => { publishButton.disabled = false; }, 750);
  });
  const portalResult = await publish();
  assert.equal(portalResult.status, 'success');
  assert.equal(portalResult.primaryClicked, true);
  assert.equal(await win.evaluate(() => window.submissions), 1);

  await fill('article', 'publish-portal');
  await win.evaluate(() => {
    const anotherButton = document.createElement('button');
    anotherButton.textContent = '发布';
    anotherButton.onclick = () => { window.submissions = (window.submissions || 0) + 1; };
    document.body.append(anotherButton);
  });
  const ambiguousPublish = await publish();
  assert.equal(ambiguousPublish.errorCode, 'DOUYIN_PUBLISH_BUTTON_AMBIGUOUS');
  assert.equal(ambiguousPublish.primaryClicked, false);
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  await fill('article');
  await win.evaluate(() => document.querySelector('[contenteditable]').append('替换后的内容'));
  const changedBody = await publish();
  assert.equal(changedBody.errorCode, 'DOUYIN_PUBLISH_BODY');
  assert.equal(changedBody.primaryClicked, false);
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  assert.equal((await fill('article', 'entry-retry')).verified, true);
  assert.equal(await win.evaluate(() => window.submissions || 0), 0);

  const articleWithoutMusic = await fill('article','no-music');
  assert.match(articleWithoutMusic.music,/没有可信匹配/);
  const blockedArticle = await publish();
  assert.equal(blockedArticle.errorCode,'DOUYIN_MUSIC_REQUIRED');
  assert.equal(blockedArticle.primaryClicked,false);
  assert.equal(await win.evaluate(()=>window.submissions || 0),0);

  assert.equal((await fill('article','lost')).music,'舒缓轻音乐');
  assert.equal((await publish()).status,'result_uncertain');
  assert.equal(await win.evaluate(()=>window.submissions),1);
  await fill('image_text', 'redirect');
  const managementReceipt = await publish();
  assert.equal(managementReceipt.status, 'success');
  assert.equal(managementReceipt.stage, 'management_verified');
  assert.equal(managementReceipt.douyinWork.state, 'published');
  assert.equal(managementReceipt.message, '已发布');
  const checkManagement = (contentType, from, to, lookupTitle = doc.title) => app.evaluate(({BrowserWindow}, args) =>
    global.adapter.recheckDouyinWork(BrowserWindow.getAllWindows()[0].webContents, args.url, args.lookup),
    {url, lookup:{title:lookupTitle, contentType, from, to}});
  const minute = Date.parse(managementReceipt.douyinWork.submittedAt);
  assert.equal((await checkManagement('image_text', minute, minute + 60_000)).state, 'published');
  const readManagement = (contentType, from, to) => app.evaluate(({BrowserWindow}, args) =>
    global.adapter.readDouyinWork(BrowserWindow.getAllWindows()[0].webContents, args.url, args.lookup),
    {url, lookup:{title:doc.title, contentType, from, to}});
  assert.deepEqual((await readManagement('article', minute, minute + 60_000)).receipts, []);
  assert.deepEqual((await readManagement('image_text', minute - 60_000, minute)).receipts, []);
  await fill('article', 'redirect-review');
  const reviewReceipt = await publish();
  assert.equal(reviewReceipt.douyinWork.state, 'in_review');
  assert.equal(reviewReceipt.message, '已提交审核');
  await fill('article', 'success-toast');
  const toastReceipt = await publish();
  assert.equal(toastReceipt.douyinWork.state, 'published');
  assert.equal(toastReceipt.message, '已发布');
  await assert.rejects(fill('article','forbidden'),/PERMISSION_REQUIRED/);
  await assert.rejects(fill('image_text','reject'),/UPLOAD_FAILED/);
  await assert.rejects(fill('image_text','ok',{...doc,title:'字'.repeat(21)}),/20/);
  await assert.rejects(fill('image_text','ok',{...doc,blocks:Array(36).fill({type:'image',materialId:'x'})}),/35/);

  await app.evaluate(async ({ BrowserWindow, session }, url) => {
    const project = 'retry-project';
    await session.fromPartition(global.partition(project, 'douyin')).cookies.set({ url, name: 'fixture-auth', value: '1' });
    const window = global.retryWindow = new BrowserWindow({ width: 1200, height: 900 });
    const sessions = global.retrySessions = new global.PlatformSessions(window, 'test');
    await sessions.selectProject(project);
    await sessions.open('douyin');
    const manual = global.manualDraft = window.contentView.children[0].webContents;
    await manual.executeJavaScript(`
      document.querySelector('#photos').click();
      document.querySelector('input[placeholder="标题"]').value = '手动编辑的稿件';
      window.addEventListener('beforeunload', protectDraft);
    `, true);
  }, url);

  const runDesktopTask = (method, contentType) => app.evaluate((_electron, args) =>
    global.retrySessions[args.method]('douyin', args.doc, args.image,
      { douyin: { contentType: args.contentType, aiGenerated: true, musicQuery: '轻音乐' } }),
  { method, contentType, doc, image });
  await assert.rejects(runDesktopTask('fillDraft', 'image_text'), /DOUYIN_UPLOAD_FAILED: 第 1\/1 张图，抖音页面提示：图片上传失败/);
  const failedPage = await app.evaluate(() => {
    const contents = global.failedDraft = global.retryWindow.contentView.children[0].webContents;
    return contents.executeJavaScript(`({ path: location.pathname, images: document.querySelectorAll('#gallery img').length })`);
  });
  assert.deepEqual(failedPage, { path: '/creator-micro/content/post/image', images: 1 });

  const retriedPhoto = await runDesktopTask('fillDraft', 'image_text');
  assert.equal(retriedPhoto.imageCount, 1);
  assert.equal(await app.evaluate(() => global.failedDraft.isDestroyed()), true);
  const filledArticle = await runDesktopTask('fillDraft', 'article');
  assert.equal(filledArticle.contentType, 'article');
  assert.equal(filledArticle.verified, true);
  await app.evaluate(async () => {
    global.retrySessions.hideActivePlatform();
    await global.retrySessions.open('douyin');
  });
  assert.equal(await app.evaluate(() => global.retryWindow.contentView.children[0].webContents.executeJavaScript(`
    document.querySelector('input[placeholder="标题"]').value
  `)), doc.title);

  const submitted = await runDesktopTask('publishDraft', 'article');
  assert.equal(submitted.status, 'success');
  const originalDraft = await app.evaluate(() => {
    const contents = global.retryWindow.contentView.children[0].webContents;
    if (contents !== global.manualDraft) throw new Error('Manual draft was replaced');
    return contents.executeJavaScript(`document.querySelector('input[placeholder="标题"]').value`);
  });
  assert.equal(originalDraft, '手动编辑的稿件');
  await app.evaluate(() => global.manualDraft.executeJavaScript(`localStorage.setItem('fixture-delay-receipt', '1')`));
  const delayedReceipt = await runDesktopTask('publishDraft', 'article');
  assert.equal(delayedReceipt.status, 'success');
  assert.equal(delayedReceipt.stage, 'management_verified');
  assert.equal(delayedReceipt.douyinWork.state, 'in_review');
  assert.equal(delayedReceipt.confirmationClicked, false);
  assert.equal(await app.evaluate(() => global.manualDraft.executeJavaScript(`localStorage.getItem('fixture-submissions')`)), '2');
  await app.evaluate(async () => {
    await global.retrySessions.clearProject();
    global.retrySessions.dispose();
    global.retryWindow.destroy();
  });

  await app.evaluate(async ({session}, url) => {
    const first = session.fromPartition(global.partition('first','douyin'));
    await first.cookies.set({url,name:'test-only',value:'fixture',expirationDate:Date.now()/1000+3600});
    await first.cookies.flushStore();
    const other = session.fromPartition(global.partition('second','douyin'));
    if ((await other.cookies.get({url})).length) throw Error('customer sessions overlap');
  }, url);
  await app.close();
  app = await launch();
  await app.firstWindow();
  const counts = await app.evaluate(async ({session},url) => Promise.all(['first','second'].map(async id =>
    (await session.fromPartition(global.partition(id,'douyin')).cookies.get({url,name:'test-only'})).length)),url);
  assert.deepEqual(counts,[1,0]);
  console.log('Douyin editor flows, floating publish controls, cover confirmation, delayed receipts and session restart passed');
} finally {
  await app?.close();
  await new Promise(resolve=>server.close(resolve));
  await rm(directory,{recursive:true,force:true});
}
