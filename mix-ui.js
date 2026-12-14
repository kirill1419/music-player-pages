(()=>{
  const dialog=$('mix-dialog'),media=$('mix-audio'),status=$('mix-status');
  let batch,recording,url,controller,index=0;
  const seconds=value=>value.toLocaleString('ru-RU',{maximumFractionDigits:1})+' с';
  const elapsed=ms=>ms<1000?Math.round(ms)+' мс':seconds(ms/1000);
  const size=bytes=>bytes>=2**30?(bytes/2**30).toFixed(2).replace('.',',')+' ГиБ':
    (bytes/2**20).toFixed(1).replace('.',',')+' МиБ';
  const limit=$('mix-limit');
  for(let n=1;n<=BackgroundMix.maxSongs;n++)limit.add(new Option(String(n),String(n)));
  limit.value=String(BackgroundMix.songLimit(read('mix-limit',5)));
  limit.onchange=()=>{
    save('mix-limit',Number(limit.value));
    preview();
  };
  const plural=new Intl.PluralRules('ru');

  function summary(){
    const lengths=batch.songs.map(song=>trackLength(song.track));
    if(!lengths.length)return 'Сначала добавьте песни в очередь.';
    const start='С начала песни №'+(index+1);
    if(!lengths.every(Number.isFinite))return start+' по порядку очереди.';
    const hasInterludes=batch.items.length!==lengths.length;
    let duration=lengths.reduce((sum,n)=>sum+n,0);
    if(!hasInterludes){
      for(let i=1;i<lengths.length;i++)
        duration-=Math.min(batch.items[i-1].overlap,lengths[i-1]/2,lengths[i]/2);
    }
    return (hasInterludes?'Только песни без проигрышей':start)+' · ≈ '+size(duration*BackgroundMix.rate*4);
  }

  function preview(){
    const jingles=$('interlude-enabled').checked?interludeQueue:[];
    batch=BackgroundMix.plan(order,index,{
      limit:Number(limit.value),
      overlap:Number($('crossfade-seconds').value),fade:!engine.songNoFade,
      interludes:jingles,nextId:interludeNextId,intro:startWithInterlude,starred:starredInterlude,
      jingleOverlap:Number($('interlude-crossfade-seconds').value),jingleFade:!engine.interludeNoFade
    },track=>({...songItem(track),name:trackName(track)}));
    const count=batch.songs.length;
    $('mix-info').textContent=summary();
    $('mix-limit-row').hidden=false;
    $('mix-list').start=index+1;
    $('mix-list').replaceChildren(...batch.songs.map(song=>{
      const row=document.createElement('li');row.textContent=song.name;return row;
    }));
    $('mix-list').scrollTop=0;
    $('mix-prepare').disabled=!count||!engine.volume;
    const noun={one:'песню',few:'песни',many:'песен'}[plural.select(count)];
    $('mix-prepare').textContent='Подготовить '+count+' '+noun;
    $('mix-prepare').hidden=!count;
    $('mix-progress').hidden=$('mix-cancel').hidden=$('mix-next').hidden=$('mix-result').hidden=true;
    const last=read('mix-last',null);
    $('mix-last').textContent=last?'Прошлая подготовка · '+last.count+' тр. за '+elapsed(last.ms)+' · '+listeningTime(last.duration):'';
    status.textContent=!count?'':!engine.volume?'Увеличьте громкость плеера перед подготовкой.':
      'Дождитесь готовности с включённым экраном. Закрытие окна удалит микс.';
  }

  $('mix-open').onclick=async()=>{
    closeSettingsPicker();
    await interludesRestored;
    if(!settingsDialog.open)return;
    engine.pause();
    index=Math.max(0,queueIndex(engine.active?.item.after||current));
    preview();dialog.showModal();
  };

  async function prepare(){
    if(controller||!batch.songs.length)return;
    const task=new AbortController();
    controller=task;
    $('mix-open').disabled=true;
    $('mix-last').textContent='';
    $('mix-limit-row').hidden=$('mix-prepare').hidden=true;
    $('mix-list').scrollTop=0;
    $('mix-progress').hidden=$('mix-cancel').hidden=false;
    $('mix-cancel').disabled=false;
    $('mix-bar').value=0;
    $('mix-step').textContent='Подготовка…';
    status.textContent='Не блокируйте экран до завершения подготовки.';
    const start=performance.now();
    const clock=()=>{$('mix-clock').textContent=elapsed(performance.now()-start);};
    clock();
    const timer=setInterval(clock,100);
    try{
      const result=await BackgroundMix.render(batch.items,{
        decode:BackgroundMix.decoder(),signal:task.signal,volume:engine.volume,
        progress(i,item){
          $('mix-bar').value=i/batch.items.length;
          $('mix-step').textContent=item?(i+1)+' / '+batch.items.length+' · '+item.name:'Сохранение…';
        }
      });
      if(task.signal.aborted){await result.remove();task.signal.throwIfAborted();}
      recording=result;
      const ms=performance.now()-start;
      save('mix-last',{count:batch.songs.length,ms,duration:result.duration});
      $('mix-time').textContent=elapsed(ms);
      $('mix-length').textContent=listeningTime(result.duration);
      $('mix-size').textContent=size(result.file.size);
      $('mix-info').textContent='Микс готов. Нажмите ▶ и заблокируйте экран.';
      $('mix-result').hidden=false;
      status.textContent='В конце запись остановится. При закрытии окна микс удалится.';
      url=URL.createObjectURL(result.file);
      media.src=url;
      media.load();
    }catch(error){
      release();
      if(dialog.open){
        preview();
        status.textContent=task.signal.aborted?'Подготовка отменена.':error.name==='QuotaExceededError'?
          'Недостаточно места для микса. Уменьшите число песен или освободите место на устройстве.':'Не удалось подготовить микс. '+error.message;
      }
    }finally{
      clearInterval(timer);controller=null;$('mix-open').disabled=false;
      $('mix-progress').hidden=$('mix-cancel').hidden=true;
    }
  }
  $('mix-prepare').onclick=prepare;
  $('mix-cancel').onclick=()=>{
    controller?.abort();$('mix-cancel').disabled=true;
    status.textContent='Отмена после обработки текущего файла…';
  };

  // The media clock can advance while JS timers are suspended. Only count played
  // ranges, including both songs in each overlap and excluding skipped intervals.
  function report(){
    if(!recording)return;
    const ranges=media.played;
    let active=-1,i=0;
    for(const entry of recording.timeline){
      const {item,from,to}=entry;
      if(item.kind!=='song')continue;
      if(media.currentTime>=from&&media.currentTime<to)active=i;
      i++;
      let heard=0;
      for(let j=0;j<ranges.length;j++)
        heard+=Math.max(0,Math.min(to,ranges.end(j))-Math.max(from,ranges.start(j)));
      const delta=heard-(entry.heard||0);
      if(delta>0){
        if(!durations.has(item.track.id))durations.set(item.track.id,entry.duration);
        engine.onTime(item,delta);entry.heard=heard;
      }
      if(!entry.finished&&heard>0&&heard>=to-from-.001){
        entry.finished=true;engine.onFinish(item);
      }
    }
    const list=$('mix-list');
    const previous=list.querySelector('.playing'),row=list.children[active];
    if(previous!==row){
      previous?.classList.remove('playing');
      if(row){
        row.classList.add('playing');
        const bounds=row.getBoundingClientRect(),box=list.getBoundingClientRect();
        if(bounds.bottom>box.bottom||bounds.top<box.top)
          list.scrollTop+=bounds.top-box.top-(box.height-bounds.height)/2;
      }
    }
  }
  function flush(){if(recording){report();save('stats',stats);}}
  media.ontimeupdate=report;
  media.onpause=flush;
  document.addEventListener('visibilitychange',flush);
  window.addEventListener('pagehide',flush);
  media.onended=()=>{
    if(!recording)return;
    flush();
    const lastJingle=recording.timeline.filter(t=>t.item.kind==='interlude').at(-1);
    if(lastJingle){
      interludeNextId=lastJingle.item.nextId;
      save('interlude-next',interludeNextId);
    }
    const next=order[batch.next];
    loadTrack(next||batch.songs.at(-1).track,false);
    savePlayerSession();
    $('mix-info').textContent=next?'Микс закончился. Очередь сохранена.':'Конец очереди';
    status.textContent=next?'Дальше · '+trackName(next):'Запись закончилась. Следующих песен в очереди нет.';
    $('mix-next').hidden=!next;
  };
  media.onerror=()=>{
    if(!recording)return;
    release();preview();status.textContent='Браузер не смог открыть готовую запись. Попробуйте более короткие песни.';
  };
  function release(){
    if(!recording)return;
    media.pause();flush();
    const old=recording;recording=null;
    media.removeAttribute('src');media.load();
    if(url)URL.revokeObjectURL(url);
    url=null;old.remove();
  }
  $('mix-next').onclick=()=>{
    release();index=batch.next;preview();prepare();
  };
  $('mix-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{controller?.abort();release();};
})();
