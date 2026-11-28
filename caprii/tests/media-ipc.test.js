'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function fixture(autoplay,lang='th',repeatedProgress=0,desktop=false,preferDesktop=true){
 const source=fs.readFileSync(path.join(__dirname,'../src/main/main.js'),'utf8');
 const code=source.slice(source.indexOf("  localizedHandle('media:run'"),source.indexOf("  localizedHandle('apps:music'"));
 const calls=[],packets=[],sender={},overlay={webContents:sender};sender.send=(_name,packet)=>packets.push(packet);let handle;
 const box={process:{platform:desktop?'win32':'linux'},shell:{openExternal:async uri=>calls.push(['native-open',uri])},ipcMain:{handle:(_,f)=>handle=f},overlay,chromeBroker:{},chats:new Map(),spotifyConnecting:false,AbortController,AbortSignal,Number,URL,resolveLang:()=>lang,config:{load:()=>({spotifyAutoPlay:autoplay,spotifyDesktop:preferDesktop}),save(){}},require:name=>name==='./windows-spotify-library'?{playWindowsSpotifyCollection:async r=>{calls.push(['library',r.collection,r.query]);return{ok:true,verified:true,backend:'windows-smtc',track:'fixture song',text:'fixture native library'};}}:name==='./windows-spotify'?{runWindowsSpotify:async r=>{calls.push(['native',r.action]);return{ok:true,verified:true,backend:'windows-smtc',text:'fixture native status'};}}:name==='./media-player'?{...require('../src/main/media-player'),runSpotify:async({request})=>{calls.push(['play',request]);return{ok:true,verified:true};}}:name==='./launch'?{site:async url=>{calls.push(['open',url]);return true;}}:name==='./spotify-session'?{connectSpotify:async({open,onProgress})=>{for(let i=0;i<repeatedProgress;i++)onProgress('waiting');await open();return{};}}:(()=>{throw Error('Unexpected module '+name);})()};
 box.localizedHandle=box.ipcMain.handle;box.ui=(value,slots=[])=>require('../src/renderer/js/ui-catalog').text(value,lang,slots);box.uiMessage=value=>require('../src/renderer/js/ui-catalog').message(value,lang);
 vm.runInNewContext(code,box);return{calls,packets,run:r=>handle({sender},r)};
}
test('Spotify opening uses the backend autoplay default and opens/plays without generic website dialog',async()=>{
 for(const preference of [undefined,true]){const f=fixture(preference);assert.equal((await f.run({id:1,autoOpen:true})).ok,true);assert.deepEqual(f.calls.map(x=>x[0]),['open','play']);assert.equal(f.calls[1][1].collection,'current');}
});
test('disabled opening-autoplay still actually opens Spotify; an explicit play overrides that preference',async()=>{
 const f=fixture(false);assert.equal((await f.run({id:1,autoOpen:true})).ok,true);assert.deepEqual(f.calls.map(x=>x[0]),['open']);
 await f.run({id:2,media:{service:'spotify',action:'play',collection:'current'}});assert.deepEqual(f.calls.map(x=>x[0]),['open','open','play']);
});

test('verified unnamed playback in English does not claim an empty or invented track title',async()=>{
 const f=fixture(true,'en');const r=await f.run({id:1,media:{service:'spotify',action:'play',collection:'current'}});assert.equal(r.verified,true);assert.match(r.text,/current player/);assert.doesNotMatch(r.text,/undefined|“”/);
});

test('the media IPC emits one progress snapshot for repeated reconnect polls',async()=>{const f=fixture(true,'th',50);await f.run({id:1,media:{service:'spotify',action:'play',collection:'current'}});assert.equal(f.packets.length,1);assert.equal(f.packets[0].kind,'status');assert.equal(f.packets[0].text,'waiting');});

test('Windows current controls use the Spotify app directly without Chrome or website opening',async()=>{
 for(const action of ['play','pause','next','previous']){const f=fixture(true,'th',0,true);const r=await f.run({id:1,media:{service:'spotify',action,collection:'current'}});assert.equal(r.backend,'windows-smtc');assert.deepEqual(f.calls,[['native',action]]);}
});
test('explicit web player and collection playback preserve the existing browser path',async()=>{
 for(const media of [{service:'spotify',action:'play',collection:'current',player:'web'},{service:'spotify',action:'play',collection:'liked',player:'web'}]){const f=fixture(true,'th',0,true);await f.run({id:1,media});assert.deepEqual(f.calls.map(c=>c[0]),['open','play']);}
});

test('Liked Songs and named playlists use the Windows app by default in Thai and English without Chrome',async()=>{
 for(const lang of ['th','en'])for(const collection of ['liked','playlist']){const f=fixture(true,lang,0,true);const r=await f.run({id:8,media:{service:'spotify',action:'play',collection,...(collection==='playlist'?{query:'yo'}:{})}});assert.equal(r.backend,'windows-smtc');assert.deepEqual(f.calls.map(c=>c[0]),['library']);}
 const f=fixture(true,'en',0,true,false);await f.run({id:9,media:{service:'spotify',action:'play',collection:'liked'}});assert.deepEqual(f.calls.map(c=>c[0]),['open','play']);
});
