// FileSystemSyncAccessHandle is available only in dedicated workers.
let file;
self.onmessage=async({data:message})=>{
  try{
    if(message.key){
      const root=await navigator.storage.getDirectory();
      const dir=await root.getDirectoryHandle('player-mixes');
      const handle=await dir.getFileHandle(message.key);
      file=await handle.createSyncAccessHandle();
    }else if(message.close){
      file.flush();
      file.close();
    }else{
      const {data,position}=message;
      const count=file.write(data,position===undefined?{}:{at:position});
      if(count!==data.byteLength)throw new DOMException('Недостаточно места для микса.','QuotaExceededError');
    }
    self.postMessage(null);
  }catch(error){
    file?.close();
    self.postMessage({name:error.name,message:error.message});
  }
};
