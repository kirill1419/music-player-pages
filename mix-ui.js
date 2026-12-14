(()=>{
  const dialog=$('mix-dialog'),media=$('mix-audio'),status=$('mix-status');
  let batch,recording,url,controller,index=0;
  const seconds=value=>value.toLocaleString('ru-RU',{maximumFractionDigits:1})+' с';
  const elapsed=ms=>ms<1000?Math.round(ms)+' мс':seconds(ms/1000);
  const size=bytes=>(bytes/1048576).toFixed(1).replace('.',',')+' МиБ';

  function preview(){
    const jingles=$('interlude-enabled').checked?interludeQueue:[];
    batch=BackgroundMix.plan(order,index,{
      overlap:Number($('mix-overlap').value),fade:$('mix-fade').checked,
      interludes:jingles,nextId:interludeNextId,intro:startWithInterlude,starred:starredInterlude,
      jingleOverlap:Number($('interlude-crossfade-seconds').value),jingleFade:!engine.interludeNoFade
    },track=>({...songItem(track),name:trackName(track)}));
    const count=batch.songs.length;
    $('mix-info').textContent=count?'С начала выбранной песни, по порядку очереди, без повтора.':'Сначала добавьте песни в очередь.';
    $('mix-list').start=index+1;
    $('mix-list').replaceChildren(...batch.songs.map(song=>{
      const row=document.createElement('li');row.textContent=song.name;return row;
    }));
    $('mix-seconds').textContent=seconds(Number($('mix-overlap').value));
    $('mix-detail').textContent='Только для этой записи. Громкость '+Math.round(engine.volume*100)+'%'+
      (jingles.length?' · Проигрышей '+(batch.items.length-count)+' · Наслаивание после них '+seconds(Number($('interlude-crossfade-seconds').value)):' · Без проигрышей');
    $('mix-prepare').disabled=!count||!engine.volume;
    $('mix-prepare').textContent='Подготовить '+(count===1?'1 песню':count===5?'5 песен':count+' песни');
    $('mix-options').hidden=!count;
    $('mix-prepare').hidden=!count;
    $('mix-progress').hidden=$('mix-cancel').hidden=$('mix-next').hidden=$('mix-result').hidden=true;
    const last=read('mix-last',null);
    $('mix-last').textContent=last?'Прошлая подготовка · '+last.count+' тр. за '+elapsed(last.ms)+' · '+listeningTime(last.duration):'';
    status.textContent=!count?'':!engine.volume?'Увеличьте громкость плеера перед подготовкой.':
      'Оставьте приложение открытым до готовности. Временная запись удалится при закрытии этого окна.';
  }

  $('mix-open').onclick=async()=>{
    closeSettingsPicker();
    await interludesRestored;
    if(!settingsDialog.open)return;
    engine.pause();
    index=Math.max(0,queueIndex(engine.active?.item.after||current));
    $('mix-overlap').value=Number($('crossfade-seconds').value)||3;
    $('mix-fade').checked=!engine.songNoFade;
    preview();dialog.showModal();
  };
  $('mix-overlap').oninput=$('mix-fade').onchange=preview;

  async function prepare(){
    if(controller||!batch.songs.length)return;
    const task=new AbortController();
    controller=task;
    $('mix-open').disabled=true;
    $('mix-last').textContent='';
    $('mix-options').hidden=$('mix-prepare').hidden=true;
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
          'Недостаточно места для микса. Освободите место на устройстве.':'Не удалось подготовить микс. '+error.message;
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
    Array.from($('mix-list').children).forEach((row,n)=>row.classList.toggle('playing',n===active));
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
