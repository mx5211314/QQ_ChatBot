import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import sharp from 'sharp';
import {executeBounded} from './media-tools.mjs';
export class OcrService{
  constructor(config){this.config=config;}
  async image(bytes,{signal}={}){const base=join(this.config.root,'data','ocr-temp');await mkdir(base,{recursive:true});const dir=await mkdtemp(join(base,'read-'));try{const file=join(dir,'image.png');await sharp(bytes,{limitInputPixels:24*1024*1024}).rotate().resize({width:2200,height:3200,fit:'inside',withoutEnlargement:true}).grayscale().normalise().png().toFile(file);const text=(await executeBounded(this.config.ocrBin||'tesseract',[file,'stdout','-l',this.config.ocrLanguage||'chi_sim+eng','--psm','3'],{timeout:25000,maxBytes:240000,signal})).trim();if(!text)throw Error('没有识别到文字。');return text.slice(0,60000);}catch(error){signal?.throwIfAborted();throw Error('OCR 未完成，请确认 OCR_BIN 与 OCR_LANGUAGE 的识别组件可用，或改发文字版材料。');}finally{await rm(dir,{recursive:true,force:true});}}
  async pdf(file,pages,{signal}={}){const output=[];for(const page of pages.slice(0,12)){signal?.throwIfAborted();const prefix=file+'.page-'+page;await executeBounded(this.config.pdfRenderBin||'pdftoppm',['-f',String(page),'-l',String(page),'-scale-to','2200','-png','-singlefile',file,prefix],{timeout:20000,maxBytes:10000,signal});const text=await this.image(await readFile(prefix+'.png'),{signal});output.push({location:'第 '+page+' 页 · OCR（可能有识别误差）',text});}return output;}
}
