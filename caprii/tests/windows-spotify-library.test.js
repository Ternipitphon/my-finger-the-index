'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {playWindowsSpotifyCollection,choosePlaylist}=require('../src/main/windows-spotify-library');
function fixture({collection='liked',query='',duplicate=false,missing=false,playChanged=false,wrongPage=false,notPlaying=false,search=false,already=false}={}){
 const calls=[],opens=[];let selected=collection==='liked',invoked=false,prepared=false;
 const page=active=>({scope:'main-1',heading:wrongPage?'Other playlist':collection==='liked'?'Liked Songs':query,collection,contextActive:active,button:{id:'play-1',name:active?'Pause':'Play',method:'invoke',defaultAction:'',pause:active}});
 const entry={id:'row-1',scope:'library-1',title:query,kind:'playlist',method:'invoke',texts:[query,'Playlist • Choom']};
 const run=async(command,args,options)=>{assert.equal(command,'powershell.exe');const r=JSON.parse(options.input);calls.push(r);let out;
  if(args.at(-1).endsWith('windows-spotify.ps1'))out={ok:true,session:{sourceAppId:'Spotify.exe',status:notPlaying?'Paused':'Playing',title:'weathergirl',artist:'FLAVOR FOLEY',album:'Fixture',positionMs:10000,controls:{play:true,pause:true,next:true,previous:true}} };
  else if(r.kind==='inspect')out={ok:true,window:'spotify-window',entries:missing||search&&!prepared?[]:duplicate?[entry,{...entry,id:'row-2'}]:[entry],search:search&&!prepared?{id:'edit-1',mode:'edit',value:'',scope:'library-1'}:null,page:selected?page(invoked||already):null};
  else if(r.kind==='prepare'){prepared=true;out={ok:true,confirmed:true};}
  else if(r.kind==='open'){selected=true;out={ok:true,opened:true};}
  else if(r.kind==='play'){invoked=true;out=playChanged?{ok:false}:{ok:true,invoked:true};}
  return{passed:true,stdout:JSON.stringify(out)};
 };
 return{calls,opens,run:opts=>playWindowsSpotifyCollection({collection,query,platform:'win32',open:async u=>opens.push(u),sleep:async()=>{},run,...opts})};
}
test('Liked Songs and a named library playlist invoke only their app collection Play and verify context twice',async()=>{
 for(const lang of ['th','en'])for(const collection of ['liked','playlist']){const f=fixture({collection,query:collection==='playlist'?'yo':''}),r=await f.run({lang});assert.equal(r.verified,true,JSON.stringify(r));assert.equal(r.collection,collection);assert.equal(r.track,'weathergirl');assert.equal(r.audioVerified,false);assert.equal(f.calls.filter(x=>x.kind==='play').length,1);assert.equal(f.calls.filter(x=>x.action==='inspect').length,2);assert.ok(f.opens.every(u=>u.startsWith('spotify:')));assert.equal(f.calls.filter(x=>x.kind==='open').length,collection==='playlist'?1:0);}
});
test('library filtering is scoped and written once, never a global search or website',async()=>{
 const f=fixture({collection:'playlist',query:'yo',search:true});assert.equal((await f.run()).verified,true);assert.equal(f.calls.filter(x=>x.kind==='prepare').length,1);assert.equal(f.calls.filter(x=>x.kind==='open').length,1);assert.equal(f.calls.filter(x=>x.kind==='play').length,1);assert.equal(f.opens.length,0);
});
test('duplicate library names and absent targets never select or play a guessed item',async()=>{
 for(const opts of [{duplicate:true},{missing:true}]){const f=fixture({collection:'playlist',query:'yo',...opts}),r=await f.run();assert.equal(r.verified,false);assert.equal(f.calls.filter(x=>['open','play'].includes(x.kind)).length,0);}
 const f=fixture({collection:'playlist'});assert.equal((await f.run()).clarification,'playlist');assert.equal(f.calls.length,0);
});
test('wrong page, changed Play and unconfirmed playback never cause another mutation or success claim',async()=>{
 for(const opts of [{wrongPage:true},{playChanged:true},{notPlaying:true}]){const f=fixture(opts),r=await f.run();assert.equal(r.verified,false);assert.ok(f.calls.filter(x=>x.kind==='play').length<=1);assert.ok(!f.opens.some(u=>u.startsWith('http')));}
});
test('an active target collection verifies Playing without invoking Pause or replaying',async()=>{
 const f=fixture({already:true}),r=await f.run();assert.equal(r.verified,true);assert.equal(r.evidence.alreadyPlaying,true);assert.equal(f.calls.filter(x=>x.kind==='play').length,0);
});
test('cancellation, invalid URLs and missing desktop support never switch to a browser or send keys',async()=>{
 const a=new AbortController();a.abort(Error('stopped'));const f=fixture();await assert.rejects(f.run({signal:a.signal}),/stopped/);assert.equal(f.opens.length,0);assert.equal(f.calls.length,0);
 await assert.rejects(f.run({url:'https://evil.example/playlist/abc'}),/Spotify|URL|playlist/i);assert.equal((await f.run({platform:'linux'})).verified,false);assert.equal(f.opens.length,0);
});
test('library selector only accepts typed playlist entries with one exact visible title',()=>{
 const e={id:'a',scope:'library',title:'yo',kind:'playlist',method:'invoke',texts:['yo','Playlist']};assert.equal(choosePlaylist([e,{...e,id:'b',kind:'album'}],'yo').entry.id,'a');assert.equal(choosePlaylist([e,{...e,id:'b'}],'yo').ambiguous,true);assert.equal(choosePlaylist([e],'other').entry,null);
});
