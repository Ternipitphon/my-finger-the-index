'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createResultSpeaker}=require('../src/main/result-speech');
const result={ok:true,verified:true,audioVerified:false,backend:'windows-smtc',track:'weathergirl',text:'Spotify reports playing: weathergirl. Speaker output is not verified.',evidence:{status:'Playing'}};
const base={result,media:{action:'play'},config:{personalityStyle:'playful'},lang:'th'};
const answer=speech=>async()=>JSON.stringify({speech});
test('Thai and English AI write the whole uncertainty naturally, without mandatory disclaimer tokens',async()=>{
 const samples={th:[ 'weathergirl มาแล้ว choom! แต่ยังบอกไม่ได้ว่าเสียงออกทางลำโพงไหม','เปิด weathergirl ให้แล้วนะ ส่วนเสียงจากลำโพงเรายังเช็กไม่ได้','weathergirl เริ่มเล่นแล้ว แต่เรายังไม่แน่ใจเรื่องเสียงจากลำโพง'],en:[ 'weathergirl is rolling, choom. I can’t confirm what’s coming out of your speakers.','Started weathergirl for you. I’m not sure whether you can hear it.','weathergirl is playing. I can’t tell if your speakers are working.','weathergirl has started; your speaker output is still unverified.','Good pick, choom — weathergirl. I’m unsure whether you can hear it.','Got weathergirl playing, choom. No idea if your speakers are actually spitting out the beat or just sitting there silent.']};
 for(const[lang,lines]of Object.entries(samples))for(const speech of lines){const narrate=createResultSpeaker();let calls=0;const r=await narrate({...base,lang,request:async messages=>{calls++;assert.match(messages[0].content,/personality|บุคลิก/);assert.match(messages[0].content,/NO required phrase/);assert.equal(JSON.parse(messages[1].content).track,result.track);return JSON.stringify({speech});}});assert.equal(r.text,speech,speech);assert.equal(r.speechGenerated,true,speech);assert.equal(calls,1);assert.equal(r.evidence,result.evidence);assert.equal(r.audioVerified,false);assert.equal(r.evidenceText,result.text);}
});
test('known names are preserved in either language, including names that mention sound',async()=>{
 const en=await createResultSpeaker()({...base,lang:'en',result:{...result,track:'เพลงไทย'},request:answer('เพลงไทย is playing. I can’t confirm the sound from your speakers.')});assert.equal(en.speechGenerated,true);
 const track='I Can Hear',r=await createResultSpeaker()({...base,lang:'en',result:{...result,track},request:answer('I Can Hear is playing. Speaker output is not verified.')});assert.equal(r.speechGenerated,true);assert.ok(r.text.includes(track));
});
test('false sound claims, missing uncertainty, invented names and malformed output do not reach speech',async()=>{
 for(const speech of ['เราได้ยิน weathergirl แล้ว แต่ยังไม่รู้เรื่องเสียงลำโพง','weathergirl is audible, but I cannot confirm speaker output.','I can hear weathergirl. Speaker output is not verified.','เพลงอื่นมาแล้ว แต่เสียงยังตรวจไม่ได้','weathergirl มาแล้ว','weathergirl is queued up. I cannot confirm speaker sound.','weathergirl {limit}']){const r=await createResultSpeaker()({...base,request:answer(speech)});assert.equal(r.speechGenerated,false,speech);assert.notEqual(r.text,speech);assert.equal(r.evidenceText,result.text);}
 for(const raw of ['broken','{}'])assert.equal((await createResultSpeaker()({...base,request:async()=>raw})).speechSource,'local-fallback');
});
test('ordinary text/fenced JSON replies are accepted when facts and language are valid',async()=>{
 const speech='weathergirl is playing. I cannot verify speaker sound.';
 for(const raw of [speech,'```json\n'+JSON.stringify({speech})+'\n```'])assert.equal((await createResultSpeaker()({...base,lang:'en',request:async()=>raw})).text,speech);
});
test('recent phrasing avoids exact repetition without sending prior song names',async()=>{
 const narrate=createResultSpeaker(),speech='weathergirl มาแล้ว choom แต่เรายังยืนยันเสียงจากลำโพงไม่ได้';assert.equal((await narrate({...base,request:answer(speech)})).speechGenerated,true);
 const r=await narrate({...base,result:{...result,track:'เพลงใหม่'},request:async messages=>{const data=JSON.parse(messages[1].content);assert.ok(!JSON.stringify(data.recentPhrasings).includes('weathergirl'));return JSON.stringify({speech:speech.replace('weathergirl','เพลงใหม่')});}});assert.equal(r.speechGenerated,false);assert.equal(r.speechFallbackReason,'repeated-speech');assert.ok(r.text.includes('เพลงใหม่'));
});
test('provider failures yield varied truthful fallback, not the same technical backend line',async()=>{
 for(const lang of ['th','en']){const narrate=createResultSpeaker(),lines=[];for(let i=0;i<3;i++){const r=await narrate({...base,lang,request:async()=>{throw Error('Provider unavailable');}});assert.equal(r.speechSource,'local-fallback');assert.equal(r.speechFallbackReason,'provider-error');assert.equal(r.evidenceText,result.text);assert.ok(r.text.includes(result.track));lines.push(r.text);}assert.equal(new Set(lines).size,3);assert.ok(lines.every(x=>x!==result.text));}
});
test('pause, next and previous can have personality without inventing sound or started playback',async()=>{
 for(const[action,speech]of [['pause','Paused weathergirl, choom.'],['next','Switched to weathergirl, choom.'],['previous','Back to weathergirl, choom.']]){const r=await createResultSpeaker()({...base,lang:'en',media:{action},request:answer(speech)});assert.equal(r.text,speech);assert.equal(r.speechGenerated,true);}
 const r=await createResultSpeaker()({...base,lang:'en',media:{action:'next'},request:answer('Switched to weathergirl, now playing loudly.')});assert.equal(r.speechGenerated,false);
});
test('failed/unverified results never invoke narration; cancellation returns original without late speech',async()=>{
 let calls=0;for(const patch of [{result:{...result,ok:false}},{result:{...result,verified:false}}])await createResultSpeaker()({...base,...patch,request:async()=>{calls++;}});assert.equal(calls,0);
 const stop=new AbortController(),pending=createResultSpeaker()({...base,signal:stop.signal,request:()=>{calls++;return new Promise(()=>{});}});stop.abort();assert.equal(await pending,result);assert.equal(calls,1);
});
test('timeout falls back once and never retries the model or a playback action',async()=>{
 let calls=0;const r=await createResultSpeaker()({...base,timeoutMs:10,request:()=>{calls++;return new Promise(()=>{});}});assert.equal(calls,1);assert.equal(r.speechGenerated,false);assert.equal(r.speechFallbackReason,'timeout');assert.equal(r.evidence,result.evidence);
});
test('a valid model reply after six seconds is no longer thrown away by the old five-second budget',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const pending=createResultSpeaker()({...base,lang:'en',request:()=>new Promise(resolve=>setTimeout(()=>resolve(JSON.stringify({speech:'weathergirl is playing. I can’t verify speaker sound.'})),6000))});await Promise.resolve();t.mock.timers.tick(6001);const r=await pending;assert.equal(r.speechGenerated,true);
});
test('actual IPC postprocessor returns AI speech in Thai/English and keeps a single media action',async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/main/main.js'),'utf8'),code=source.slice(source.indexOf('function localizedHandle('),source.indexOf('const { TRAY, LANGS }'));
 for(const lang of ['th','en']){let registered,models=0,actions=0;const sender={send(){if(lang==='th')throw Error('Fixture status delivery unavailable');}},chats=new Map(),speech=lang==='en'?'weathergirl is rolling. I can’t confirm speaker sound.':'weathergirl เริ่มเล่นแล้ว แต่ยังยืนยันเสียงลำโพงไม่ได้';
 const box={ipcMain:{handle:(_,f)=>registered=f},uiMessage:v=>v,config:{load:()=>({lang,provider:'gemini',personalityStyle:'playful'})},overlay:{webContents:sender},chats,AbortController,resolveLang:x=>x,llmConfig:x=>x,pickModel:()=> 'fixture-model',llm:{chat:async()=>{models++;return JSON.stringify({speech});}},require:n=>{assert.equal(n,'./result-speech');return{resultSpeech:createResultSpeaker()};}};
 // Register a handler from the real wrapper with an observable media counter.
 box.action=async()=>{actions++;return result;};vm.runInNewContext(code+'\nlocalizedHandle("media:run",action);',box);
 const r=await registered({sender},{id:7,media:{action:'play'}});assert.equal(r.text,speech);assert.equal(r.speechSource,'ai');assert.equal(models,1);assert.equal(actions,1);assert.equal(chats.size,0);assert.equal(r.evidence,result.evidence);
 }
});

test('normal title capitalization is canonicalized instead of discarding a valid AI answer',async()=>{
 const r=await createResultSpeaker()({...base,lang:'en',request:answer('Weathergirl is playing, choom. I cannot confirm speaker sound.')});assert.equal(r.speechGenerated,true);assert.equal(r.text,'weathergirl is playing, choom. I cannot confirm speaker sound.');
});

test('an already-playing track is not described as restarted by an offline reaction',async()=>{
 const r=await createResultSpeaker()({...base,lang:'en',result:{...result,evidence:{...result.evidence,alreadyPlaying:true}},request:async()=>{throw Error('offline');}});assert.match(r.text,/already playing/);assert.doesNotMatch(r.text,/started|restarted/);assert.equal(r.evidence.alreadyPlaying,true);
});
