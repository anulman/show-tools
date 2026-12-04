import assert from 'node:assert/strict';
const { chromium } = await import(process.env.RUNWAY_PLAYWRIGHT ?? 'playwright');
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
const out=process.argv[2];
const url=pathToFileURL(out+'/index.html').href;
const browser=await chromium.launch({executablePath:process.env.RUNWAY_CHROME,headless:true});
await mkdir(out+'/previews',{recursive:true});
try {
 const records=[];
 for(const {width,height} of [{width:680,height:520},{width:768,height:900},{width:1440,height:900}]){
  const page=await browser.newPage({viewport:{width,height}});
  const errors=[];
  page.on('pageerror',error=>errors.push(String(error)));
  await page.goto(url+'?song=101&bar=13');
  assert.equal(await page.locator('#song option').count(),12);
  assert.equal(await page.locator('#stage button, #stage a, #stage [title]').count(),0);
  const dataset=await page.$eval('#score',e=>JSON.parse(e.textContent));
  const audit=[];
  for(const song of dataset.songs) {
   await page.locator('#song').selectOption(String(song.id));
   const first=song.bars.find(b=>b.counts), last=song.bars.findLast(b=>b.counts);
   const stage=page.locator('#stage');
   const before=await stage.locator('[data-lane]').evaluateAll(nodes=>nodes.map(n=>n.dataset.lane));
   for(const bar of [first,last]) {
    assert(await page.evaluate(({sid,column})=>window.runwayUpdate({sheetId:sid,column,beat:0,playing:false}),{sid:song.id,column:bar.column}));
    assert.deepEqual(await stage.locator('[data-lane]').evaluateAll(nodes=>nodes.map(n=>n.dataset.lane)),before);
    assert(await page.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth + 1 &&
      document.documentElement.scrollHeight <= innerHeight &&
      document.querySelector('#song').getBoundingClientRect().bottom <= innerHeight
    ), 'stage and selector fit the viewport');
   }
   audit.push({song:song.id,lanes:before.length});
  }
  await page.goto(url+'?song=101&bar=13');
  assert(await page.locator('.rs-lyric').filter({hasText:'Walking up to me expecting'}).count());
  await page.goto(url+'?song=106&bar=54');
  assert.equal(await page.locator('.rs-section-position').textContent(),'4 / 6 · 2 left');
  await page.goto(url+'?song=101&bar=20');
  const windowMark = page.locator('[data-window=range][data-source-cell]').first();
  assert(await windowMark.count(), 'compiled partial-bar window');
  assert(!(await windowMark.evaluate(e=>getComputedStyle(e).backgroundImage)).includes('gradient'));
  await page.screenshot({path:out+'/previews/solid-window-'+width+'.png'});
  await page.goto(url.replace('index.html','study.html')+'?song=101&bar=20');
  assert((await windowMark.evaluate(e=>getComputedStyle(e).backgroundImage)).includes('gradient'));
  await page.screenshot({path:out+'/previews/striped-window-'+width+'.png'});
  for(const [slug,song,bar,query] of [['lyric',101,'13',''],['pad',103,'22',''],['six',111,'1',''],['glass',106,'54',''],['pitch',106,'3','&windows=striped&pitch=1']]){
   await page.goto(url+'?song='+song+'&bar='+encodeURIComponent(bar)+query);
   await page.screenshot({path:out+'/previews/'+slug+'-'+width+'.png'});
  }
  await page.goto(url+'?song=101&bar=13');
  const b=dataset.songs[0].bars.find(row=>row.label==='13');
  const playhead=page.locator('[data-playhead]').first();
  const tape=page.locator('[data-tape]').first();
  const x=await playhead.evaluate(e=>e.getBoundingClientRect().x);
  async function tapePosition(){
   return tape.evaluate(e=>({x:e.getBoundingClientRect().x,scroll:e.parentElement.scrollLeft,transform:getComputedStyle(e).transform}));
  }
  const start=await tapePosition();
  assert(await page.evaluate(column=>window.runwayUpdate({sheetId:101,column,beat:0,bpm:90,playing:true}),b.column));
  await page.waitForTimeout(180);
  const next=await tapePosition();
  assert.notDeepEqual(start,next,'live anchor animates the tape');
  assert.equal(await playhead.evaluate(e=>e.getBoundingClientRect().x),x);
  const geometry = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const line = rect('[data-playhead]');
    const horizon = rect('.rs-map-strip');
    const ruler = rect('.rs-ruler');
    return line.top <= horizon.top && line.bottom >= ruler.bottom && line.x > horizon.left && line.x < horizon.right;
  });
  assert(geometry,'one playhead crosses the horizon and score');
  assert(await page.evaluate(()=>window.runwayUpdate({sheetId:101,playing:false})));
  const frozen=await tapePosition();
  await page.waitForTimeout(140);
  assert.deepEqual(await tapePosition(),frozen,'Stop freezes the chart');
  await page.locator('.rs-frame .rs-viewport').first().hover();
  await page.mouse.wheel(320,0);
  await page.waitForFunction(()=>document.querySelector('#stage').dataset.browsing==='true');
  assert.notDeepEqual(await tapePosition(),frozen,'manual browsing moves the tape');
  await page.keyboard.press('Space');
  assert.equal(await page.locator('#stage').getAttribute('data-browsing'),'false');
  assert.deepEqual(await tapePosition(),frozen,'Space snaps to the last live coordinate');
  await page.mouse.wheel(420,0);
  await page.waitForFunction(()=>document.querySelector('#stage').dataset.browsing==='true');
  const icc=dataset.songs.find(song=>song.id===103);
  const first=icc.bars.find(bar=>bar.counts);
  const initial=icc.bars.find(bar=>bar.label==='1');
  const send=position=>page.evaluate(value=>window.runwayUpdate(value),position);
  assert(await send({sheetId:103,select:true,column:initial.column,playing:false}));
  assert.equal(await page.title(),'I Can Change · Rhythm Runway');
  assert.equal(await page.locator('#song').inputValue(),'103');
  assert.equal(await page.locator('#stage').getAttribute('data-browsing'),'false');

  const countIn={runId:'fixture:1',barsRemaining:2,beatsPerBar:4,startColumn:first.column};
  const authoredLeadIn=icc.bars.find(bar=>bar.label==='Count-in');
  assert(await send({sheetId:103,column:authoredLeadIn.column,countIn,beat:0,playing:true}));
  assert.equal(await page.locator('.rs-section-position').textContent(),'1 / 2 · 1 left');
  assert(await page.locator('[data-count-in][data-bar="Count-in 1"]').count());
  assert(await page.locator('[data-count-in][data-bar="Count-in 2"]').count());
  await page.screenshot({path:out+'/previews/count-in-'+width+'.png'});
  assert(await send({sheetId:103,countIn:{...countIn,barsRemaining:1},beat:0,playing:true}));
  assert.equal(await page.locator('.rs-section-position').textContent(),'2 / 2 · 0 left');
  assert(await send({sheetId:103,column:first.column,beat:0,playing:true}));
  assert.equal(await page.locator('#stage').getAttribute('data-section'),'Intro 1');
  assert(await send({sheetId:103,playing:false}));

  await page.locator('#song').selectOption('101');
  await page.locator('#song').selectOption('103');
  assert.equal(await page.locator('#stage').getAttribute('data-browsing'),'false');
  const manualStart=await tapePosition();
  assert(await send({sheetId:103,column:first.column,beat:0,playing:false}));
  assert.deepEqual(await tapePosition(),manualStart,'song selection starts at first written measure');
  assert.deepEqual(errors,[]);
  records.push({width,height,songSwitch:true,multiBarCountIn:true,viewportFit:true,all12:audit,stationaryPlayhead:true,movingTape:true,stopFreezes:true,scrollAndSnap:true,authoredWindowStyles:true,sectionCountdown:true});
  await page.close();
 }
 await writeFile(out+'/verification.json',JSON.stringify(records,null,2)+'\n');
} finally {await browser.close();}
