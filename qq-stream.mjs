export class QqStream {
  constructor(qq,userId,messageId,nextSequence){Object.assign(this,{qq,userId,messageId,nextSequence});this.id=null;this.index=0;this.queue=Promise.resolve();this.lastAt=0;this.pending='';this.lastText='';this.failed=false;this.firstSentAt=null;}
  update(text){if(this.failed||!text?.trim()||text.length>5800)return;this.pending=text;if(Date.now()-this.lastAt<1000)return;this.lastAt=Date.now();this.enqueue(false);}
  enqueue(done){
    this.queue=this.queue.then(async()=>{
      if(this.failed||!this.pending)return;const content=this.pending;if(content===this.lastText&&!done)return;
      try{const result=await this.qq.sendStream(this.userId,this.messageId,content,{id:this.id,index:this.index,done,sequence:this.sequence??=this.nextSequence()});this.id=result.id||this.id;if(!this.id)throw new Error('没有返回流式消息 ID。');this.firstSentAt??=performance.now();this.index++;this.lastText=content;}catch{this.failed=true;}
    });return this.queue;
  }
  async finish(text){await this.queue;if(this.failed||text.length>5800)return false;this.pending=text;await this.enqueue(true);return !this.failed&&Boolean(this.id);}
}
