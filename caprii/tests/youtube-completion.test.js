'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {interpretCommand}=require('../src/main/command-interpreter');
test('Thai/English compound YouTube requests recover an incomplete homepage decision BEFORE opening',async()=>{
 for(const text of ['Open YouTube and search for limbus','เปิด YouTube แล้วค้นหา limbus'])for(const websiteAction of [undefined,'open']){let calls=0;const r=await interpretCommand({text,lang:text.startsWith('Open')?'en':'th',request:async messages=>{calls++;if(calls===1)return JSON.stringify({route:'website',target:'youtube',confidence:1,websiteAction});assert.match(messages[0].content,/COMPLETE/);return JSON.stringify({action:'search',query:'limbus'});}});assert.equal(calls,2);assert.equal(r.route,'media');assert.equal(r.media.url,'https://www.youtube.com/results?search_query=limbus');}
});
test('search details alongside a website route are not discarded and do not need another model call',async()=>{
 for(const extra of [{query:'limbus',websiteAction:'search'},{media:{service:'youtube',action:'search',query:'limbus'}},{searchQuery:'limbus'}]){let calls=0;const r=await interpretCommand({text:'Open YouTube and search for limbus',lang:'en',request:async()=>{calls++;return JSON.stringify({route:'website',target:'youtube',confidence:1,...extra});}});assert.equal(calls,1);assert.equal(r.media.url,'https://www.youtube.com/results?search_query=limbus');}
});
test('missing/invented query or failed repair never silently opens the homepage',async()=>{
 for(const repair of [{action:'search'},{action:'search',query:'invented'},{route:'website',target:'youtube'}]){let calls=0;const r=await interpretCommand({text:'เปิด YouTube แล้วค้นหา limbus',request:async()=>JSON.stringify(++calls===1?{route:'website',confidence:1,target:'youtube'}:repair)});assert.equal(r.route,'clarify');assert.equal(r.website,undefined);}
});
test('literal YouTube result URLs keep query/fragment; generated search URLs use only a supplied query',async()=>{
 const target='https://www.youtube.com/results?search_query=cat+music#top';let r=await interpretCommand({text:'Open '+target,request:async()=>JSON.stringify({route:'website',confidence:1,target})});assert.equal(r.website.url,target);
 r=await interpretCommand({text:'Search YouTube for cat music',request:async()=>JSON.stringify({route:'website',confidence:1,target:'https://www.youtube.com/results?search_query=cat%20music'})});assert.equal(r.media.url,'https://www.youtube.com/results?search_query=cat%20music');
});
test('repair observes cancellation/deadline even when the model ignores the signal',async()=>{
 let calls=0;const r=await interpretCommand({text:'Open YouTube and search for limbus',timeoutMs:20,request:()=>++calls===1?Promise.resolve(JSON.stringify({route:'website',confidence:1,target:'youtube'})):new Promise(()=>{})});assert.equal(calls,2);assert.equal(r.route,'clarify');assert.equal(r.reason,'interpretation-timeout');
});

test('repaired Thai/English interpretation reaches actual Chat as ONE full search URL, never a homepage',async()=>{
 const fs=require('node:fs'),path=require('node:path');globalThis.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
 function moduleUrl(file){const s=fs.readFileSync(file,'utf8').replace(/from '(\.\/[^']+)'/g,(_,p)=>`from '${moduleUrl(path.resolve(path.dirname(file),p))}'`);return'data:text/javascript;base64,'+Buffer.from(s).toString('base64');}
 const {Chat}=await import(moduleUrl(path.join(__dirname,'../src/renderer/js/chat.js')));
 for(const[lang,text]of [['en','Open YouTube and search for limbus'],['th','เปิด YouTube แล้วค้นหา limbus']]){let calls=0;const opened=[],c=new Chat({brain:{lang},capri:{pulse(){}},voice:{},panel:{setChatBusy(){},setActions(){},chatTurn(){},stream(){},setFace(){}},host:{onChatDelta(){},commandInterpret:async()=>({ok:true,...await interpretCommand({text,lang,request:async()=>JSON.stringify(++calls===1?{route:'website',confidence:1,target:'youtube'}:{action:'search',query:'limbus'})})}),openSite:async url=>{opened.push(url);return true;},mediaRun:()=>{throw Error('No Spotify action');}}});c.open=true;c.remember=()=>{};c.listApps=()=>{};c.asked=()=>{throw Error('No keyword dispatch');};await c.send(text);assert.deepEqual(opened,['https://www.youtube.com/results?search_query=limbus']);assert.equal(calls,2);assert.equal(c.turn,0);}
});

test('unused empty query fields do not break a plain open, but explicit search cannot lose its query',async()=>{
 for(const websiteAction of ['open','search']){const r=await interpretCommand({text:'Open YouTube',lang:'en',request:async()=>JSON.stringify({route:'website',confidence:1,target:'youtube',websiteAction,query:''})});assert.equal(r.route,websiteAction==='open'?'website':'clarify');}
});
