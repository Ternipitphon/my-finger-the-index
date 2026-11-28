'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createMenuFixture,walk}=require('./helpers/menu-fixture.cjs'),ui=require('../src/renderer/js/ui-catalog');
const thai=s=>/[\u0e00-\u0e7f]/.test(s);
test('English user opens actual Chrome pairing instructions with unchanged code/title and cancel semantics',async()=>{
 let options,copied=0;const code='fixture-PAIR-123',title='เพลงไทย · Spotify';
 const f=createMenuFixture({lang:'en',environment:{captureQueue:Promise.resolve(),privateCaptureDialog:0,chromeBroker:{start:async()=>({code}),status:()=>({connected:true,responsive:true,title})},dialog:{showMessageBox:async o=>{options=o;return{response:0};}}}});
 const labels=walk(f.organized).filter(x=>x.id!=='caprii-language-th').map(x=>x.label||'');assert.ok(labels.every(x=>!thai(x)),labels.filter(thai).join(';'));
 await walk(f.organized).find(x=>x.id==='caprii-pair').click();assert.equal(options.defaultId,0);assert.equal(options.cancelId,0);assert.deepEqual([...options.buttons],['Close','Copy code']);assert.ok(options.detail.includes(code));assert.ok(options.detail.includes(title));assert.equal(thai(options.detail.replace(title,'')),false);assert.equal(copied,0);
 f.cfg.lang='th';assert.ok(walk(f.rebuild()).some(x=>x.label==='เชื่อมแท็บ Chrome…'));f.cfg.lang='en';assert.ok(walk(f.rebuild()).some(x=>x.label==='Connect a Chrome tab…'));
});
test('actual Agent progress actions/statuses and live language changes preserve user data',async()=>{
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,{textContent:'',disabled:false,children:[],replaceChildren(){this.children=[];},append(x){this.children.push(x);},addEventListener(){}});return nodes.get(id);};let render;
 const goal='อ่านไฟล์ งานไทย.txt',file='C:\\งาน\\เพลงไทย.txt';const box={URL,location:{href:'capri://app/src/renderer/agent.html?lang=en'},CAPRII_UI_TEXT:ui,document:{documentElement:{},querySelectorAll:()=>[],getElementById:get,createElement:()=>({textContent:''})},window:{agentTask:{onUpdate:f=>render=f,state:async()=>null}}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/renderer/agent.js'),'utf8'),box);
 for(const action of ['move','click','doubleclick','rightclick','drag','type','key','focus','scroll'])for(const status of ['done','failed','running','recovering','recovered','incomplete']){render({lang:'en',state:'running',goal,events:[{step:1,tool:'desktop.input',action,status,path:file}]});assert.equal(get('goal').textContent,goal);const line=get('events').children[0].textContent;assert.ok(line.includes(file));assert.equal(thai(line.replace(file,'')),false,line);}
 render({lang:'th',state:'done',goal,events:[{step:2,tool:'browser.read',status:'done'}]});assert.ok(thai(get('events').children[0].textContent));render({lang:'en',state:'done',goal,events:[{step:3,tool:'browser.read',status:'done'}]});assert.equal(thai(get('events').children[0].textContent),false);
});
test('English diagnostics describe local-only scope and cancellation performs no native input',async()=>{
 let consent,windows=0,inputs=0;const {desktopSelfTest}=require('../src/main/desktop-self-test');await desktopSelfTest({lang:'en',BrowserWindow:class{constructor(){windows++;}},signal:new AbortController().signal,dialog:{showMessageBox:async o=>{consent=o;return{response:0};}}});assert.equal(windows,0);assert.equal(inputs,0);assert.ok(!thai(consent.message+consent.detail+consent.buttons.join('')));assert.match(consent.detail,/No images or data are sent to AI/);assert.equal(consent.cancelId,0);assert.equal(consent.defaultId,0);
});
test('image validation failures have first-party English translations without changing filenames',()=>{
 for(const text of ['เลือกรูป PNG/JPEG/WebP ขนาดไม่เกิน 15 MB','คลิปบอร์ดไม่มีรูป PNG/JPEG/WebP','รูปหมดอายุหรือถูกนำออก กรุณาแนบรูปอีกครั้ง'])assert.equal(thai(ui.message(text,'en')),false);
 assert.equal(ui.message('C:\\รูป\\งาน.png','en'),'C:\\รูป\\งาน.png');
});
test('Chrome popup English default, language switch and permission rejection keep pairing input and tab title',async()=>{
 const elements={};for(const id of ['status','ui-language','connect','disconnect','remember','code'])elements[id]={value:'',checked:false};const nodes=[{dataset:{ui:'เชื่อม Chrome กับ Caprii'},textContent:''},{dataset:{ui:'อนุญาตให้ใช้แท็บนี้'},textContent:''}],calls=[];
 const box={navigator:{language:'en-GB'},document:{documentElement:{},getElementById:id=>elements[id],querySelectorAll:()=>nodes},chrome:{storage:{local:{get:async()=>({}),set:async v=>calls.push(v)}},permissions:{request:async()=>false},runtime:{sendMessage:async v=>{calls.push(v);return v.type==='status'?{connected:true,remember:true,title:'เพลงไทย',code:'fixture-code'}:{ok:true};}}}};vm.createContext(box);for(const file of ['ui-catalog.js','popup.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../browser-extension',file),'utf8'),box);await new Promise(r=>setImmediate(r));assert.equal(box.document.documentElement.lang,'en');assert.equal(nodes[1].textContent,'Allow this tab');assert.ok(elements.status.textContent.includes('เพลงไทย'));assert.equal(elements.code.value,'fixture-code');await elements.connect.onclick();assert.equal(elements.status.textContent,'Remember Chrome permission was not granted');assert.equal(calls.filter(v=>v.type==='connect').length,0);elements['ui-language'].value='th';elements['ui-language'].onchange();assert.equal(nodes[1].textContent,'อนุญาตให้ใช้แท็บนี้');assert.equal(elements.code.value,'fixture-code');
});

test('real-model English control payload with omitted collection targets current only and preserves validation',()=>{
 const {validateMediaIntent}=require('../src/main/media-interpreter');
 for(const action of ['pause','next','previous']){const input={media:{service:'spotify',player:'desktop',action}},r=validateMediaIntent(input,{text:'Go back to the previous song'});assert.equal(r.media.collection,'current');assert.equal(r.media.action,action);assert.equal(input.media.collection,undefined);}
 assert.throws(()=>validateMediaIntent({media:{service:'spotify',action:'previous',collection:'liked'}},{text:'previous'}));
 assert.throws(()=>validateMediaIntent({media:{service:'spotify',action:'play'}},{text:'Play weathergirl'}));
 assert.throws(()=>validateMediaIntent({media:{service:'spotify',action:'play',collection:'track',query:'invented'}},{text:'Play weathergirl'}));
});

test('a new English OS profile using auto selects the actual English language in the menu',()=>{
 const f=createMenuFixture({lang:'en',overrides:{lang:'auto'},environment:{resolveLang:()=> 'en'}}),items=walk(f.organized);assert.equal(items.find(x=>x.id==='caprii-language-en').checked,true);assert.equal(items.find(x=>x.id==='caprii-language-th').checked,false);assert.equal(items.find(x=>x.id==='caprii-language-th').label,'Thai — ไทย');assert.equal(f.cfg.lang,'auto');
});
