'use strict';
const path=require('node:path');
const {runProcess,scriptEnvironment}=require('./agent-process');
const {state}=require('./windows-spotify');
const {spotifyURL,spotifyPath}=require('./media-url');
const norm=s=>String(s||'').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
function choosePlaylist(entries,query){
 if(!Array.isArray(entries)||entries.length>60)throw Error('Invalid library entries');
 const matching=entries.filter(e=>e&&e.kind==='playlist'&&typeof e.id==='string'&&typeof e.scope==='string'&&['invoke','select'].includes(e.method)&&norm(e.title)===norm(query)&&Array.isArray(e.texts)&&e.texts.length<=120&&e.texts.every(t=>typeof t==='string'&&t.length<=1000));
 const unique=[...new Map(matching.map(e=>[e.id,e])).values()];return{entry:unique.length===1?unique[0]:null,ambiguous:unique.length>1};
}
function validPage(page,collection,query){return page&&page.collection===collection&&typeof page.scope==='string'&&typeof page.heading==='string'&&(collection==='liked'?/^(Liked Songs|เพลงที่ถูกใจ|เพลงที่ชอบ|เพลงที่กดชอบ)$/i.test(page.heading):!!query&&norm(page.heading)===norm(query))&&typeof page.contextActive==='boolean'&&page.button&&typeof page.button.id==='string'&&typeof page.button.name==='string'&&typeof page.button.pause==='boolean'&&page.button.pause===page.contextActive&&['invoke','legacy'].includes(page.button.method);}
async function playWindowsSpotifyCollection({collection,query='',url,lang='th',platform=process.platform,open,signal,onProgress=()=>{},run=runProcess,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(!['liked','playlist'].includes(collection)||typeof query!=='string'||query.length>300)throw Error('Invalid Spotify collection');
 const en=lang==='en',fail=(code,th,english,more={})=>({ok:false,verified:false,backend:'windows-smtc',code,text:en?english:th,...more});
 if(platform!=='win32'||typeof open!=='function')return fail('spotify_library_unavailable','การเล่นคลังผ่านแอปใช้ได้บน Windows เท่านั้น','Desktop library playback requires Windows.');
 let uri=collection==='liked'?'spotify:collection:tracks':null;
 if(url!==undefined){const u=spotifyURL(url),m=spotifyPath(u).match(/^\/playlist\/([A-Za-z0-9]+)$/);if(collection!=='playlist'||!m)throw Error('Invalid playlist link');uri='spotify:playlist:'+m[1];}
 if(collection==='playlist'&&!query.trim())return fail('spotify_playlist_name_required','บอกชื่อเพลย์ลิสต์ในคลัง Spotify ก่อน จะได้เลือกและตรวจให้ตรงรายการ','Tell me the Spotify library playlist name so I can select and verify the right collection.',{clarification:'playlist'});
 async function call(file,payload){signal?.throwIfAborted();const helper=path.join(__dirname,file).replace(/app\.asar([\\/])/,'app.asar.unpacked$1');const r=await run('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper],{input:JSON.stringify(payload),signal,timeoutMs:12000,maxBytes:128000,env:scriptEnvironment()});signal?.throwIfAborted();if(!r.passed)throw Error('Spotify library inspection failed');return JSON.parse(r.stdout.replace(/^\uFEFF/,'').trim());}
 const inspect=()=>call('windows-spotify-library.ps1',{kind:'inspect',collection,query});
 let opened=false,prepared=false,navigated=false,clicked=false,page,snapshot;
 try{
  onProgress(en?'Opening your Spotify collection in the app…':'กำลังเปิดคลังเพลงในแอป Spotify…');
  if(uri){signal?.throwIfAborted();await open(uri);opened=true;if(collection==='playlist')navigated=true;}
  for(let i=0;i<10;i++){
   signal?.throwIfAborted();if(i)await sleep(400);snapshot=await inspect();
   if(snapshot.ok!==true||typeof snapshot.window!=='string'){if(!opened){signal?.throwIfAborted();await open('spotify:');opened=true;}continue;}
   if(validPage(snapshot.page,collection,query)){page=snapshot.page;break;}
   if(collection==='liked'||navigated)continue;
   const selected=choosePlaylist(snapshot.entries||[],query);
   if(selected.ambiguous)return fail('spotify_playlist_ambiguous','มีเพลย์ลิสต์ชื่อนี้หลายรายการ ยังไม่เลือกหรือกดเล่น เปิดรายการที่ต้องการในแอปแล้วลองอีกครั้ง','More than one library playlist has that name. Nothing was selected or played; open the intended playlist and try again.',{clarification:'playlist'});
   if(selected.entry){navigated=true;const r=await call('windows-spotify-library.ps1',{kind:'open',collection,query,window:snapshot.window,entry:selected.entry});if(r.ok!==true||r.opened!==true)return fail('spotify_library_changed','รายการในคลังเปลี่ยน จึงไม่เลือกซ้ำหรือกดเล่น','The library entry changed; selection was not repeated and Play was not invoked.');continue;}
   if(!prepared&&snapshot.search){prepared=true;const r=await call('windows-spotify-library.ps1',{kind:'prepare',collection,query,window:snapshot.window,search:snapshot.search});if(r.ok!==true||r.confirmed!==true)return fail('spotify_library_search_unconfirmed','ยังตรวจคำค้นในคลังไม่ได้ จึงไม่กรอกซ้ำหรือกดเล่น','The library search was not confirmed. Typing was not repeated and Play was not invoked.');}
  }
  if(!page)return fail('spotify_collection_not_found','ยังอ่านหน้ารายการที่ขอในแอป Spotify ไม่ได้ เปิดคลังและตรวจชื่อเพลย์ลิสต์ก่อน ยังไม่ได้กดเล่น','The requested collection page could not be confirmed in Spotify. Open the library and check the playlist name; Play was not invoked.');
  const expectedPage=page,window=snapshot.window;
  if(!page.contextActive){
   const r=await call('windows-spotify-library.ps1',{kind:'play',collection,query,window,page});
   if(r.ok!==true||r.invoked!==true)return fail('spotify_collection_changed','หน้ารายการหรือปุ่ม Play เปลี่ยน จึงไม่กดซ้ำ','The collection page or Play button changed. It was not invoked again.');clicked=true;
  }
  let stable=0,last;
  for(let i=0;i<8;i++){
   signal?.throwIfAborted();await sleep(400);const current=await inspect();
   if(current.ok!==true||current.window!==window||!validPage(current.page,collection,query)||norm(current.page.heading)!==norm(expectedPage.heading)||!current.page.contextActive){stable=0;continue;}
   const r=await call('windows-spotify.ps1',{action:'inspect'});if(r.ok!==true){stable=0;continue;}const s=state(r.session);
   stable=s.status==='Playing'&&!!s.title&&(!last||last.sourceAppId===s.sourceAppId&&last.title===s.title)?stable+1:0;last=s;
   if(stable>=2)return{ok:true,verified:true,audioVerified:false,backend:'windows-smtc',collection,playlistTitle:current.page.heading,track:s.title,artists:s.artist?[s.artist]:[],text:(en?'Playing from ':'กำลังเล่นจาก ')+current.page.heading+' — '+s.title+(en?'. Speaker output is not verified.':' ยังตรวจเสียงลำโพงไม่ได้'),evidence:{sourceAppId:s.sourceAppId,status:s.status,collection,heading:current.page.heading,collectionPauseObserved:true,playInvoked:clicked,alreadyPlaying:!clicked}};
  }
  return fail('spotify_collection_not_confirmed','ตรวจว่ารายการที่ขอกำลังเล่นยังไม่ได้ จึงไม่กดซ้ำอัตโนมัติ','Playback of the requested collection is not confirmed. Play was not repeated.',{clicked});
 }catch(error){if(signal?.aborted)throw signal.reason;return fail('spotify_library_ui_unavailable','ยังอ่านปุ่มคลังในแอป Spotify ไม่ได้ ตรวจว่าเปิดแอปและเข้าสู่ระบบแล้ว ไม่ได้เปลี่ยนไปเปิดเว็บให้อัตโนมัติ','Spotify library controls are unavailable. Open the app and sign in. No automatic switch to the web player was made.',{clicked});}
}
module.exports={playWindowsSpotifyCollection,choosePlaylist,validPage};
