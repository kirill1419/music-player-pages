// The prepared file is played by a single native audio element, without a Web Audio graph.
const BackgroundMix=(()=>{
  const rate=44100, bytesPerFrame=4;
  const maxSongs=35;
  function songLimit(value){
    return Number.isInteger(value)?Math.min(maxSongs,Math.max(1,value)):5;
  }
  function plan(queue,index,options,describe=song=>song){
    const songs=queue.slice(index,index+songLimit(options.limit)).map(describe);
    const items=[],jingles=options.interludes;
    let cursor=Math.max(0,jingles.findIndex(j=>j.id===options.nextId));
    function insert(){
      const entry=jingles[cursor];
      cursor=(cursor+1)%jingles.length;
      items.push({kind:'interlude',file:entry.file,name:entry.file.name,nextId:jingles[cursor].id,
        overlap:options.jingleOverlap,fade:options.jingleFade});
    }
    if(songs.length&&index===0&&options.intro&&jingles.length){
      const starred=jingles.findIndex(j=>j.id===options.starred);
      if(starred>=0)cursor=starred;
      insert();
    }
    for(const song of songs){
      items.push({...song,overlap:options.overlap,fade:options.fade});
      if(jingles.length)insert();
    }
    return {items,songs,next:index+songs.length};
  }

  function header(frames){
    const view=new DataView(new ArrayBuffer(44));
    function tag(offset,text){for(let i=0;i<text.length;i++)view.setUint8(offset+i,text.charCodeAt(i));}
    const size=frames*bytesPerFrame;
    tag(0,'RIFF');view.setUint32(4,size+36,true);tag(8,'WAVE');tag(12,'fmt ');
    view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,2,true);
    view.setUint32(24,rate,true);view.setUint32(28,rate*bytesPerFrame,true);
    view.setUint16(32,bytesPerFrame,true);view.setUint16(34,16,true);
    tag(36,'data');view.setUint32(40,size,true);
    return view.buffer;
  }

  // Some browsers expose disk writes only through a dedicated worker.
  // The renderer awaits each write so at most one audio block is in flight.
  async function workerStream(key){
    const worker=new Worker('./mix-writer.js?v=21');
    let active=true;
    async function send(data,transfer=[]){
      try{
        await new Promise((resolve,reject)=>{
          worker.onmessage=({data:error})=>error?reject(new DOMException(error.message,error.name)):resolve();
          worker.onerror=event=>{event.preventDefault();reject(Error('Не удалось записать временный файл.'));};
          worker.postMessage(data,transfer);
        });
      }catch(error){
        active=false;worker.terminate();throw error;
      }
    }
    await send({key});
    async function close(){
      if(!active)return;
      // Wait until the worker has released its exclusive file lock before removal.
      await send({close:true});
      active=false;worker.terminate();
    }
    return {
      write(chunk){
        const data=chunk.type==='write'?chunk.data:chunk;
        return send({data,position:chunk.position},[data.buffer||data]);
      },
      close,abort:close
    };
  }

  async function output(){
    let stream,handle,remove=async()=>{};
    const parts=[];
    try{
      if(globalThis.navigator?.storage?.getDirectory){
        const root=await navigator.storage.getDirectory();
        const dir=await root.getDirectoryHandle('player-mixes',{create:true});
        // Sweep temporary files left by a terminated app, without touching other tabs' recent mixes.
        for await(const [key,file] of dir){
          if(key.endsWith('.wav')&&(await file.getFile()).lastModified<Date.now()-86400000)
            await dir.removeEntry(key).catch(()=>{});
        }
        const key=makeId()+'.wav';
        handle=await dir.getFileHandle(key,{create:true});
        remove=()=>dir.removeEntry(key).catch(()=>{});
        stream=handle.createWritable?await handle.createWritable():await workerStream(key);
        await stream.write(header(0));
      }
    }catch(error){
      await stream?.abort().catch(()=>{});await remove();
      if(error.name==='QuotaExceededError')throw error;
      stream=null;
    }
    let frames=0;
    return {
      async append(samples){
        frames+=samples.length/2;
        // The RIFF size field includes 36 bytes in addition to the PCM data.
        if(frames*bytesPerFrame>0xffffffff-36)
          throw Error('Микс превышает предел формата WAV (4 ГиБ). Уменьшите число песен.');
        if(!stream&&frames*bytesPerFrame>256*1024*1024)
          throw Error('Запись на диск недоступна, а микс больше 256 МиБ. Уменьшите число песен.');
        if(stream)await stream.write(samples);
        else parts.push(new Blob([samples]));
      },
      async finish(){
        const start=header(frames);
        let file;
        if(stream){
          await stream.write({type:'write',position:0,data:start});
          await stream.close();stream=null;
          file=await handle.getFile();
          file=file.slice(0,file.size,'audio/wav');
        }else file=new Blob([start,...parts],{type:'audio/wav'});
        return {file,remove,duration:frames/rate};
      },
      async abort(){await stream?.abort().catch(()=>{});await remove();}
    };
  }

  function clip(x){return Math.round(Math.max(-1,Math.min(1,x))*32767);}
  // Do not retain channel views into previous decoded files. Only the outgoing tail
  // is needed once the next song's duration (and hence the actual overlap) is known.
  async function render(items,{decode,volume=1,progress=()=>{},signal}){
    const sink=await output(),timeline=[];
    let tail=null,written=0,lastYield=performance.now();
    async function write(source,count,previous=null,overlap=0){
      for(let pos=0;pos<count;pos+=rate*4){
        signal?.throwIfAborted();
        const size=Math.min(rate*4,count-pos);
        const samples=new Int16Array(size*2);
        for(let i=0;i<size;i++){
          const j=pos+i,offset=source.start+j;
          let left=source.left[offset]*source.gain,right=source.right[offset]*source.gain;
          if(j<overlap){
            const p=j/overlap,old=previous.left.length-overlap+j;
            const gain=previous.gain*(previous.fade?1-p:1);
            left=left*(previous.fade?p:1)+previous.left[old]*gain;
            right=right*(previous.fade?p:1)+previous.right[old]*gain;
          }
          samples[2*i]=clip(left*volume);
          samples[2*i+1]=clip(right*volume);
        }
        await sink.append(samples);
        written+=size;
        if(performance.now()-lastYield>40){
          await new Promise(resolve=>setTimeout(resolve,0));lastYield=performance.now();
        }
      }
    }
    async function add(item,last){
      const buffer=await decode(item);
      signal?.throwIfAborted();
      const bounds=MusicEngine.bounds(item,buffer.duration);
      const start=Math.round(bounds.start*rate);
      const length=Math.min(buffer.length,Math.round(bounds.end*rate))-start;
      if(buffer.sampleRate!==rate||!(length>0))throw Error('Не удалось прочитать фрагмент «'+item.name+'».');
      const left=buffer.getChannelData(0),right=buffer.numberOfChannels>1?buffer.getChannelData(1):left;
      const gain=Math.max(.5,Math.min(2,Number(item.gain)||1));
      const half=Math.floor(length/2);
      const overlap=tail?Math.min(tail.left.length,half):0;
      if(tail)await write(tail,tail.left.length-overlap);
      timeline.push({item,from:written/rate,to:(written+length)/rate,duration:buffer.duration});
      const keep=last?0:Math.min(half,Math.round(item.overlap*rate));
      await write({left,right,start,gain},length-keep,tail,overlap);
      const end=start+length;
      tail=keep?{left:left.slice(end-keep,end),right:right.slice(end-keep,end),start:0,gain,fade:item.fade}:null;
    }
    try{
      for(const [index,item] of items.entries()){
        signal?.throwIfAborted();
        progress(index,item);
        await add(item,index===items.length-1);
      }
      signal?.throwIfAborted();
      progress(items.length,null);
      return {...await sink.finish(),timeline};
    }catch(error){await sink.abort();throw error;}
  }

  function decoder(){
    const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;
    if(!Offline)throw Error('В этом браузере нет декодера Web Audio.');
    const context=new Offline(2,1,rate);
    return async item=>{
      const file=item.file||await BrowserLibrary.file(item.track.id);
      if(!file)throw Error('Файл «'+item.name+'» недоступен.');
      try{return await context.decodeAudioData(await file.arrayBuffer());}
      catch{throw Error('Не удалось декодировать «'+item.name+'». Проверьте формат и свободную память.');}
    };
  }
  return {plan,render,decoder,rate,maxSongs,songLimit};
})();
