// ==UserScript==
// @name         雨课堂 · 学习日志批量下载
// @namespace    https://github.com/Frank-678/yuketang_ppt2pdf
// @version      2.0.0
// @description  逐份保存原页序 PDF，支持图片式题卡的 PDF 与逐题 PNG。无外部脚本或服务器。
// @match        https://*.yuketang.cn/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      yuketang.cn
// ==/UserScript==
(() => {
    'use strict';
    if (window !== window.top || /^rainReader_\d+$/.test(window.name)) return;
    const clean = s => String(s ?? '').replace(/\s+/g,' ').trim();
    const safe = s => clean(s).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g,'-').slice(0,100).replace(/[. ]+$/,'');
    const pad = n => String(n).padStart(2,'0');
    const warn = e => clean(e?.message || e).replace(/https?:\/\/\S+/gi,'[链接]').slice(0,180);
    const group = (sel,d=document) => Array.from(d.querySelectorAll(sel));
    const uiText = e => clean(e?.textContent);
    const visible = n => n?.getClientRects().length>0;
    const bytes = s => new TextEncoder().encode(s);
    function check(ok,err) { if(!ok) throw Error(err); }
    function active(s) { if(s?.aborted) throw s.reason || Error('已停止'); }
    function element(tag,text,css) {
        const el=document.createElement(tag);
        if(text!=null)el.textContent=text;
        if(css)el.style.cssText=css;
        return el;
    }
    function delay(ms,s) {
        return new Promise((resolve,reject)=>{
            active(s);
            const stop=()=>{clearTimeout(timer);reject(s.reason)};
            const timer=setTimeout(()=>{s.removeEventListener('abort',stop);resolve()},ms);
            s.addEventListener('abort',stop,{once:true});
        });
    }
    function bounded(p,ms,s,late=()=>{}) {
        return new Promise((resolve,reject)=>{
            let done=false;
            const stop=()=>settle(reject,s.aborted?s.reason:Error('操作超时'));
            const timer=setTimeout(stop,ms);
            function settle(fn,v) {
                if(done){if(fn===resolve)late(v);return}
                done=true; clearTimeout(timer); s.removeEventListener('abort',stop);fn(v);
            }
            s.addEventListener('abort',stop,{once:true});
            p.then(v=>settle(resolve,v),e=>settle(reject,e));
            if(s.aborted)stop();
        });
    }

    // Preserve the compressed JPEG data. Offsets count bytes, not characters.
    class PdfWriter {
        constructor() {
            this.parts=[];this.offsets=[0];this.pages=[];this.size=0;
            this.write('%PDF-1.4\n%');this.write(Uint8Array.of(226,227,207,211,10));
            this.object(1,'<< /Type /Catalog /Pages 2 0 R >>');
        }
        write(data) {
            const part=typeof data==='string'?bytes(data):data;
            this.size+=part.size??part.byteLength;
            check(this.size<1024**3,'单份 PDF 超过 1 GiB');
            this.parts.push(part);
        }
        object(id,dict,stream) {
            this.offsets[id]=this.size;this.write(id+' 0 obj\n'+dict+'\n');
            if(stream){this.write('stream\n');this.write(stream);this.write('\nendstream\n')}
            this.write('endobj\n');
        }
        add({blob,w,h}) {
            check(Number.isInteger(w)&&Number.isInteger(h)&&w>1&&h>1&&blob.size>0,'无效图片');
            const id=3+3*this.pages.length;
            const width=Math.round(96000*w/Math.max(w,h))/100,height=Math.round(96000*h/Math.max(w,h))/100;
            const ops=bytes('q '+width+' 0 0 '+height+' 0 0 cm /Im Do Q');
            this.object(id,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '+width+' '+height+
                '] /Resources << /XObject << /Im '+(id+1)+' 0 R >> >> /Contents '+(id+2)+' 0 R >>');
            this.object(id+1,'<< /Type /XObject /Subtype /Image /Width '+w+' /Height '+h+
                ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+blob.size+' >>',blob);
            this.object(id+2,'<< /Length '+ops.length+' >>',ops);
            this.pages.push(id+' 0 R');
        }
        finish(signal) {
            active(signal);check(this.pages.length,'没有可用页面');
            this.object(2,'<< /Type /Pages /Count '+this.pages.length+' /Kids ['+this.pages.join(' ')+'] >>');
            const xref=this.size,n=this.offsets.length;
            this.write('xref\n0 '+n+'\n0000000000 65535 f \n'+this.offsets.slice(1)
                .map(i=>String(i).padStart(10,'0')+' 00000 n \n').join('')+
                'trailer\n<< /Size '+n+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n');
            const out=new Blob(this.parts,{type:'application/pdf'});
            check(out.size===this.size,'PDF 长度不匹配');this.parts=[];return out;
        }
    }
    function checkSequence(items,total) {
        check(total>0&&Number.isInteger(total)&&items.length===total,'标注 '+total+' 页，找到 '+items.length+' 页');
        const pages=new Map();
        for(const {num,url} of items) {
            check(Number.isInteger(num)&&num>=1&&num<=total&&!pages.has(num),'页码重复、缺失或越界');
            check(url,'第 '+num+' 页仍是占位图');pages.set(num,url);
        }
        return Array.from({length:total},(_,i)=>pages.get(i+1));
    }
    async function buildPages(urls,load,writer,progress,signal) {
        active(signal);
        const ctl=new AbortController(),stop=()=>ctl.abort(signal.reason),pending=new Map();
        signal.addEventListener('abort',stop,{once:true});
        const schedule=i=>{
            if(i>=urls.length||ctl.signal.aborted)return;
            pending.set(i,Promise.resolve().then(()=>load(urls[i],ctl.signal,i))
                .then(page=>({page}),error=>({error})));
        };
        try {
            for(let i=0;i<3;i++)schedule(i);
            for(let i=0;i<urls.length;i++) {
                const result=await pending.get(i);active(signal);pending.delete(i);
                if(result.error)throw Error('第 '+(i+1)+' 页 · '+warn(result.error));
                writer.add(result.page);progress(i+1,urls.length);schedule(i+3);
                if(i%12===11)await delay(0,signal);
            }
            return writer.finish(signal);
        } finally {ctl.abort();signal.removeEventListener('abort',stop);pending.clear()}
    }
    function validURL(input,base) {
        if(!input)return '';
        try {
            const u=new URL(input,base);
            return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/(^|\.)yuketang\.cn$/i.test(u.hostname)?u.href:'';
        }catch{return ''}
    }
    function getBlob(url,signal) {
        return new Promise((resolve,reject)=>{
            active(signal);check(validURL(url),'非雨课堂图片地址');
            let done=false,req;
            function close(err,data){
                if(done)return;
                done=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
                if(err)reject(err);else resolve(data);
            }
            function abort(){
                close(signal.aborted?signal.reason:Error('图片读取超时'));
                try{req?.abort()}catch{}
            }
            const timer=setTimeout(abort,22000);
            signal.addEventListener('abort',abort,{once:true});
            try {
                req=GM_xmlhttpRequest({method:'GET',url,responseType:'blob',timeout:20000,
                    anonymous:new URL(url).origin!==location.origin,
                    ontimeout:abort,onabort:()=>close(Error('图片请求中断')),
                    onerror:()=>close(Error('网络异常或图片访问未获许可')),
                    onprogress:e=>{if(e.loaded>33554432){close(Error('单张图片超过 32 MiB'));req?.abort()}},
                    onload:r=>{
                        const b=r.response;
                        if(r.status!==200)return close(Error('HTTP '+r.status));
                        if(r.finalUrl&&!validURL(r.finalUrl))return close(Error('转向非雨课堂域名'));
                        if(!b?.size||b.size>33554432||(b.type&&!/^(image\/(jpeg|png|webp|bmp|gif)|application\/octet-stream)$/i.test(b.type)))
                            return close(Error('响应不是支持的图片'));
                        close(null,b);
                    }});
            } catch {close(Error('请检查脚本权限'))}
        });
    }
    const canvas=(w,h)=>{const c=document.createElement('canvas');c.width=w;c.height=h;return c};
    const encode=(c,type,s)=>bounded(new Promise((resolve,reject)=>
        c.toBlob(b=>b?resolve(b):reject(Error('图片编码失败')),type,.95)),15000,s);
    async function bitmap(blob,s) {
        const im=await bounded(createImageBitmap(blob),18000,s,m=>m.close());
        if(im.width<3||im.height<3||im.width*im.height>43000000){im.close();throw Error('占位图或图片尺寸异常')}
        return im;
    }
    function rgbJpeg(a,w,h) {
        if(a[0]!==255||a[1]!==216)return false;
        for(let p=2;p+10<a.length;) {
            if(a[p++]!==255)return false;
            const m=a[p++],size=a[p]*256+a[p+1];
            if(size<2||m===225||m===218)return false;
            if(m===192||m===194)return a[p+2]===8&&a[p+7]===3&&a[p+3]*256+a[p+4]===h&&a[p+5]*256+a[p+6]===w;
            p+=size;
        }
        return false;
    }
    async function asJpeg(blob,s) {
        const im=await bitmap(blob,s);
        try {
            const {width:w,height:h}=im;
            check(Math.min(w,h)>=100,'图片尺寸过小，可能仍在加载');
            const head=new Uint8Array(await bounded(blob.slice(0,65536).arrayBuffer(),5000,s));
            if(rgbJpeg(head,w,h))return {blob,w,h};
            const c=canvas(w,h);
            try{
                const g=c.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,w,h);g.drawImage(im,0,0);
                return {blob:await encode(c,'image/jpeg',s),w,h};
            }finally{c.width=c.height=1}
        }finally{im.close()}
    }
    async function readImage(url,s,decode) {
        for(let n=0;n<3;n++){
            try{return await decode(await getBlob(url,s),s)}
            catch(e){active(s);if(n===2||/40[134]|权限|非雨课堂/.test(e.message))throw e;await delay(500*(n+1),s)}
        }
    }
    const loadSlide=(url,s)=>readImage(url,s,asJpeg);

    // Ignore non-lesson activity cards and inactive copies of the same list.
    function getRows(doc) {
        const result=[];
        for(const list of group('.logs-list',doc).filter(visible)) {
            let date='';
            for(const card of group('.studentCard',list).filter(visible)){
                date=uiText(card.querySelector('.date-box'))||date;
                const part=card.querySelector('.activity__wrap');
                if(!part||!group('use',part).some(el=>[el.getAttribute('href'),el.getAttribute('xlink:href'),
                    el.getAttributeNS('http://www.w3.org/1999/xlink','href')].includes('#icon-ketang')))continue;
                const title=part.querySelector('h2');if(!title)continue;
                const time=uiText(card.querySelector('.time')),name=clean([date,time,uiText(title)].join(' '));
                const id=card.dataset.lessonId||part.dataset.lessonId||
                    part.querySelector('a[href*="/student-lesson-report/"]')?.href.match(/student-lesson-report\/\d+\/(\d+)/)?.[1];
                const key=id?'lesson:'+id:'entry:'+name;
                const pane=card.closest('.el-tab-pane');
                result.push({title,name,key,date,time,tab:pane?.id||'',tabLabel:pane?.getAttribute('aria-labelledby')||''});
            }
        }
        return result;
    }
    function frame(src,small=false){
        const f=element('iframe',null,'position:fixed;left:-3200px;top:0;border:0;height:920px;pointer-events:none;width:'+(small?'430':'1380')+'px');
        f.name='rainExport'+Math.random().toString(36).slice(2);
        f.setAttribute('aria-hidden','true');f.tabIndex=-1;f.src=src;document.body.append(f);return f;
    }
    async function poll(ms,read,msg,signal) {
        const end=Date.now()+ms;
        while(Date.now()<end) {
            active(signal);const value=read();if(value)return value;await delay(280,signal);
        }
        throw Error(msg);
    }
    function reportSource(d){
        const f=d?.querySelector('iframe.lesson-report-mobile');
        if(!f?.src)return '';
        const u=new URL(f.src,d.baseURI);
        return u.origin===location.origin&&/^\/m\/v2\/lesson\/student\/\d+\/?$/.test(u.pathname)?u.href:'';
    }
    async function locateLesson(row,s) {
        const f=frame(row.source);
        let clicked=false,switched=false,lastScroll=0;
        try {
            return await poll(45000,()=>{
                const d=f.contentDocument;if(!d?.body)return;
                if(clicked)return reportSource(d);
                const tab=/^pane-(-?\d+)$/.exec(row.tab);
                if(!switched){
                    const label=row.tabLabel&&d.getElementById(row.tabLabel);
                    if(label&&label.getAttribute('aria-selected')==='false'){switched=true;label.click();return}
                    const radio=tab&&group('.el-radio-group input[type=radio]',d).find(x=>x.value===tab[1]);
                    if(radio&&!radio.checked){switched=true;radio.click();return}
                }
                const list=getRows(d),matched=list.filter(x=>x.key===row.key);
                check(matched.length<2,'同一时间有重名课堂，请分别打开报告导出');
                if(!matched.length) {
                    if(list.length&&Date.now()-lastScroll>800){
                        lastScroll=Date.now();const last=list.at(-1).title;
                        last.scrollIntoView({block:'start'});
                        const next=last.closest('.el-tab-pane')?.querySelector('button.btn-next');
                        if(visible(next)&&!next.disabled)next.click();
                    }
                    return;
                }
                const win=unsafeWindow.frames[f.name];if(!win)return;
                const nativeOpen=win.open;
                win.open=url=>{
                    try{
                        const u=new URL(url,d.baseURI);
                        if(u.origin===location.origin&&u.pathname.includes('/student-lesson-report/'))win.location.assign(u.href);
                    }finally{win.open=nativeOpen}
                    return null;
                };
                clicked=true;matched[0].title.click();
            },'未进入报告。可手动打开该课堂报告，再点导出',s);
        }finally{f.remove()}
    }
    function getCovers(doc){
        return group('.slides-list-wrap .slide-item',doc).map(card=>{
            const cover=card.querySelector('.slide-content .slide-img img')||card.querySelector('img[alt="image"]');
            const m=clean(card.innerText||card.textContent).match(/^(.*?)[（(]\s*(\d+)\s*页\s*[）)]/);
            return {cover,title:clean(m?.[1]),total:Number(m?.[2])};
        });
    }
    function deckItems(d) {
        return group('.slide-detail-wrap .slide-list .slide-item',d).map(el=>{
            const img=el.querySelector('.slide-img img');
            const num=Number(uiText(el.querySelector('.slide-desc')).match(/P\s*(\d+)/i)?.[1]);
            const url=validURL(img?.getAttribute('data-src')||img?.currentSrc||img?.src,d.baseURI);
            if(!url)el.scrollIntoView({block:'center'});
            return {num,url};
        });
    }
    // The desktop timeline may skip, repeat or reorder slides. Open each deck in the overview.
    async function openOriginals(src,popup,s,consume,progress) {
        const u=new URL(src);
        check(u.origin===location.origin&&/^\/m\/v2\/lesson\/student\/\d+\/?$/.test(u.pathname),'未识别课堂总览');
        const path=u.pathname.replace(/\/$/,'');
        const overview=u.origin+path+'/overview',fallback=popup?null:frame(overview,true);
        const read=()=>{
            if(popup?.closed)throw Error('预览窗口已关闭');
            try{
                const d=popup?popup.document:fallback.contentDocument;
                if(d?.location.origin===location.origin&&d.location.pathname.startsWith(path+'/'))return d;
            }catch{}
        };
        async function covers(index) {
            if(popup)popup.location.replace(overview);
            else if(index)fallback.src=overview;
            let prev='',stable=0;
            return poll(18000,()=>{
                const d=read();if(!d||!d.location.pathname.includes('/overview'))return;
                const list=getCovers(d);
                if(!list.length||!list.every(c=>c.cover&&c.total>0))return;
                const key=list.map(c=>c.title+'-'+c.total).join('|');
                stable=prev===key?stable+1:0;prev=key;
                if(stable>=2)return list;
            },'总览中未找到完整课件。请允许预览窗口或打开单份课件',s);
        }
        try{
            const decks=await covers(0),seen=new Set();
            for(const [i,deck] of decks.entries()) {
                active(s);const {title,total}=deck;
                progress('课件 '+(i+1)+'/'+decks.length+' · 核对 '+total+' 页');
                const now=i?await covers(i):decks;
                check(now.length===decks.length&&now[i].title===title&&now[i].total===total,'课件列表发生变化，请重试');
                now[i].cover.click();
                const data=await poll(22000,()=>{
                    const d=read();if(!d||!d.location.pathname.startsWith(path+'/presentation/'))return;
                    const items=deckItems(d);if(items.length<total||items.some(x=>!x.url))return;
                    return {urls:checkSequence(items,total),id:d.location.pathname};
                },'未能核齐 '+total+' 页，已停止该课件',s);
                check(!seen.has(data.id),'不同课件指向同一地址，请分别核对');seen.add(data.id);
                await consume({...data,index:i,title,total});
            }
        }finally{fallback?.remove()}
    }

    // ZIP STORE is used only for the optional question PNGs.
    const crcTable=Uint32Array.from({length:256},(_,i)=>{
        for(let k=0;k<8;k++)i=i&1?0xedb88320^(i>>>1):i>>>1;
        return i;
    });
    function le(v,n=4){const a=new Uint8Array(n);for(let i=0;i<n;i++)a[i]=v>>>(i*8);return a}
    const u16=n=>le(n,2);
    class StoreZip {
        constructor(){this.body=[];this.index=[];this.count=0;this.size=0}
        async add(path,blob,s){
            active(s);const name=bytes(path),now=new Date();
            check(this.size+blob.size<1024**3&&this.count<65530,'压缩包容量超限');
            const time=now.getHours()*2048+now.getMinutes()*32+(now.getSeconds()>>1);
            const date=(now.getFullYear()-1980)*512+(now.getMonth()+1)*32+now.getDate();
            let crc=0xffffffff;
            for(let i=0;i<blob.size;i+=524288){
                const b=new Uint8Array(await bounded(blob.slice(i,i+524288).arrayBuffer(),6000,s));
                active(s);for(let k=0;k<b.length;k++)crc=(crc>>>8)^crcTable[(crc^b[k])&255];
            }
            const common=[u16(20),u16(2048),u16(0),u16(time),u16(date),le(crc^0xffffffff),le(blob.size),le(blob.size),u16(name.length),u16(0)];
            this.body.push(le(0x04034b50),...common,name,blob);
            this.index.push(le(0x02014b50),u16(20),...common,u16(0),u16(0),u16(0),le(0),le(this.size),name);
            this.size+=30+name.length+blob.size;this.count++;
        }
        finish(s) {
            active(s);check(this.count>0,'无可打包文件');const cd=new Blob(this.index);
            return new Blob([...this.body,cd,le(0x06054b50),le(0),u16(this.count),u16(this.count),le(cd.size),le(this.size),u16(0)],{type:'application/zip'});
        }
    }

    // Rain Classroom often stores the stem after options or several options on a shared background.
    function questionCanvas({number,heading,images,labels},makeCanvas) {
        check(images.length&&labels.length,'无完整题图或选项');
        const byLocation=(a,b)=>a.y-b.y||a.x-b.x;
        const ordered=labels.slice().sort(byLocation),parts=images.slice().sort(byLocation);
        function pixels(p) {
            const c=makeCanvas(p.img.width,p.img.height),ctx=c.getContext('2d',{willReadFrequently:true});
            ctx.drawImage(p.img,0,0);
            const {width:w,height:h}=c,d=ctx.getImageData(0,0,w,h).data;
            c.width=c.height=1;
            return (x1=0,y1=0,x2=w,y2=h)=>{
                let left=x2,top=y2,right=-1,bottom=-1;
                for(let y=y1;y<y2;y++)for(let x=x1,i=4*(y*w+x);x<x2;x++,i+=4) {
                    if(d[i+3]<6||(d[i]>=245&&d[i+1]>=245&&d[i+2]>=245))continue;
                    if(x<left)left=x;if(y<top)top=y;if(x>right)right=x;if(y>bottom)bottom=y;
                }
                check(right>=0,'选项或题干为空');
                left=Math.max(x1,left-5);top=Math.max(y1,top-5);
                return {img:p.img,l:left,t:top,w:Math.min(x2,right+6)-left,h:Math.min(y2,bottom+6)-top};
            };
        }
        const stem=parts.shift(),first=ordered[0];
        check(stem.y<first.y&&stem.sw>0,'题干位置不明确');
        const question=pixels(stem)(),opts=[];
        if(parts.length===1&&ordered.length===2&&parts[0].sh>1.8*first.sh){
            const p=parts[0],bounds=pixels(p),mid=Math.round(p.img.height/2);
            const edge=Math.ceil((first.x+first.sw*1.12-p.x)/p.sw*p.img.width);
            check(edge>0&&edge<p.img.width,'选项位置不明确');
            opts.push(bounds(edge,0,p.img.width,mid),bounds(edge,mid,p.img.width,p.img.height));
        }else{
            const filtered=parts.filter(p=>!(p.sw<1.3*first.sw&&Math.abs(p.x-first.x)<first.sw/2&&p.sh>2*first.sh));
            check(filtered.length===ordered.length,'图片数与选项不一致');
            for(const [i,p] of filtered.entries()){
                const l=ordered[i];
                check(Math.abs(p.y+p.sh/2-l.y-l.sh/2)<=Math.max(p.sh,l.sh)*.77,'选项位置偏移过大');
                opts.push(pixels(p)());
            }
        }
        const w=2048,margin=106,start=266,area=w-2*margin;
        const qScale=Math.min(1.08,area/question.w),qh=Math.round(question.h*qScale);
        const scale=Math.min(1.14,...opts.map(p=>(w-margin-start)/p.w));
        const heights=opts.map(p=>Math.max(184,Math.ceil(p.h*scale)+67));
        const base=211+qh+75,height=base+heights.reduce((a,b)=>a+b,0)+72;
        const c=makeCanvas(w,height),cx=c.getContext('2d');
        cx.fillStyle='white';cx.fillRect(0,0,w,height);cx.imageSmoothingQuality='high';
        const draw=(p,x,y,z)=>cx.drawImage(p.img,p.l,p.t,p.w,p.h,x,Math.round(y),Math.round(p.w*z),Math.round(p.h*z));
        cx.textBaseline='middle';cx.textAlign='left';cx.fillStyle='#076769';cx.fillRect(margin,60,15,78);
        cx.font='bold 64px "Noto Sans CJK SC","Microsoft YaHei",sans-serif';cx.fillText('第 '+number+' 题',margin+42,95);
        cx.font='51px "Noto Sans CJK SC","Microsoft YaHei",sans-serif';cx.textAlign='right';cx.fillStyle='#4a5d69';cx.fillText(heading,w-margin,97);
        draw(question,margin,211,qScale);
        let y=base;
        opts.forEach((p,i)=>{
            cx.fillStyle=i===0?'#abc3c3':'#d8e1e3';cx.fillRect(margin,y,area,i?2:3);
            const mid=y+heights[i]/2,selected=ordered[i].selected;
            cx.fillStyle=selected||'#eaf2f2';cx.beginPath();cx.arc(margin+58,mid,57,0,Math.PI*2);cx.fill();
            cx.fillStyle=selected?'#ffffff':'#10595c';cx.textAlign='center';cx.font='bold 67px Arial,"DejaVu Sans",sans-serif';
            cx.fillText(ordered[i].id,margin+58,mid+2);draw(p,start,mid-p.h*scale/2,scale);y+=heights[i];
        });
        return c;
    }
    function questions(){
        return group('.problem_item',document.querySelector('#rainiframe')?.contentDocument||document);
    }
    async function makeQuestion(el,number,s) {
        const win=el.ownerDocument.defaultView,b=el.getBoundingClientRect();
        const bounds=node=>{const p=node.getBoundingClientRect();return {x:p.left-b.left,y:p.top-b.top,sw:p.width,sh:p.height}};
        const images=[],labels=[];
        check(b.width>0,'题目尚未排版');
        const head=uiText(el.querySelector('.ptype')),label=head.match(/第\s*(\d+)\s*题/);
        if(label)check(+label[1]===number,'题号不连续');
        const heading=head.split(/第\s*\d+\s*题/).map(clean).join('     ');
        for(const button of group('.problembullet[data-label]',el)){
            const color=win.getComputedStyle(button).backgroundColor;
            labels.push({...bounds(button),id:button.dataset.label,
                selected:/^rgb\((\d+), \1, \1\)$/.test(color)||color==='rgba(0, 0, 0, 0)'?null:color});
        }
        try{
            check(!group('img,canvas,video,math,svg',el).length,'暂不支持混排题卡');
            const layers=group('.pptimg.notBullet',el).map(layer=>{
                const bg=win.getComputedStyle(layer).backgroundImage;
                const raw=layer.getAttribute('data-background')||bg.match(/^url\(["']?([^"')]+)/)?.[1];
                const url=validURL(raw,el.ownerDocument.baseURI);
                check(url,'题图地址不可用');
                return {...bounds(layer),url};
            });
            for(let i=0;i<layers.length;i+=3){
                active(s);
                const batch=await Promise.allSettled(layers.slice(i,i+3).map(p=>readImage(p.url,s,bitmap)));
                batch.forEach((result,j)=>{
                    if(result.status==='fulfilled')images.push({...layers[i+j],img:result.value});
                });
                const failed=batch.find(x=>x.status==='rejected');
                if(failed)throw failed.reason;
            }
            active(s);
            return questionCanvas({number,heading,images,labels},canvas);
        }finally{for(const p of images)p.img.close()}
    }
    async function quizFile(rows,zip,s,progress) {
        const writer=zip?new StoreZip():new PdfWriter();
        for(const [i,el] of rows.entries()) {
            active(s);
            try{
                const c=await makeQuestion(el,i+1,s);
                try{
                    if(zip)await writer.add('第'+pad(i+1)+'题.png',await encode(c,'image/png',s),s);
                    else writer.add({blob:await encode(c,'image/jpeg',s),w:c.width,h:c.height});
                }finally{c.width=c.height=1}
            }catch(e){active(s);throw Error('第 '+(i+1)+' 题 · '+warn(e))}
            progress('已合成 '+(i+1)+'/'+rows.length+' 题');
        }
        check(questions().length===rows.length,'题目列表变化，请重试');return writer.finish(s);
    }

    async function writeFile(dir,name,blob,s) {
        active(s);
        const handle=await bounded(dir.getFileHandle(name,{create:true}),10000,s);
        const writer=await bounded(handle.createWritable(),10000,s,w=>w.abort().catch(()=>{}));
        const stop=()=>writer.abort().catch(()=>{});
        s.addEventListener('abort',stop,{once:true});
        try {
            active(s);await bounded(writer.write(blob),90000,s);
            active(s);await bounded(writer.close(),30000,s);
        }catch(e){stop();throw e}finally{s.removeEventListener('abort',stop)}
        const f=await bounded(handle.getFile(),12000,s);
        check(f.size===blob.size,'保存后文件大小不一致');
        if(name.endsWith('.pdf'))check((await bounded(f.slice(-64).text(),5000,s)).trimEnd().endsWith('%%EOF'),'文件结尾不完整');
    }
    function direct(name,url) {
        const a=element('a');a.download=name;a.href=url;document.body.append(a);a.click();a.remove();
    }
    const state={selected:new Map(),completed:new Set(),dir:null,ctl:null,results:[],links:[],held:0,mode:'',scope:'',busy:false};
    function record(label,msg) {
        const line=element('div',label+' · '+msg,'word-break:break-word;padding:3px 0');
        historyBox.prepend(line);
        state.results.push({label,msg,seconds:Math.round((Date.now()-state.began)/1000)});return line;
    }
    function offer(blob,name,line){
        const url=URL.createObjectURL(blob),a=element('a','另存','color:#076463;font-weight:bold;margin-left:6px');
        a.href=url;a.download=name;line.append(a);
        state.links.push({url,size:blob.size,a});state.held+=blob.size;
        while(state.links.length>1&&state.held>160*1024*1024){
            const old=state.links.shift();state.held-=old.size;old.a.remove();
            setTimeout(()=>URL.revokeObjectURL(old.url),60000);
        }
        direct(name,url);state.sent++;
    }
    async function saveBlob(blob,name,s) {
        active(s);check(blob.size>80,'生成文件为空');
        if(name.endsWith('.pdf'))check((await bounded(blob.slice(-64).text(),5000,s)).trimEnd().endsWith('%%EOF'),'PDF 未生成完整');
        active(s);status('正在保存 '+name);
        if(!state.dir){offer(blob,name,record(name,'已请求下载，请核对'));return}
        const filename=name.replace(/(\.[^.]+)$/,'_'+state.run+'$1');
        try{
            await writeFile(state.dir,filename,blob,s);record(filename,'已写入并检查');state.saved++;
        }catch(e){
            active(s);offer(blob,name,record(name,'目录写入失败，已请求下载'));throw Error('目录写入失败 · '+warn(e));
        }
    }
    function clearLog(){
        for(const {url} of state.links)setTimeout(()=>URL.revokeObjectURL(url),60000);
        state.held=0;state.links=[];state.results=[];historyBox.replaceChildren();
    }

    const box=element('aside',null,'position:fixed;z-index:999999;bottom:18px;right:16px;max-width:92vw;box-sizing:border-box;'+
        'background:#fff;border:1px solid #d1e1e1;border-radius:13px;box-shadow:0 6px 24px #14334726;'+
        'color:#17394a;padding:12px;font:14px/1.6 system-ui,sans-serif;text-align:left');
    const button=(text,primary=false)=>{
        const b=element('button',text,'cursor:pointer;border:0;border-radius:7px;padding:6px 10px;margin:3px 5px 3px 0;font:inherit;'+
            (primary?'color:white;background:#076769':'color:#185656;background:#eaf3f3'));
        b.type='button';return b;
    };
    const body=element('div',null,'width:337px;max-width:80vw;max-height:66vh;overflow:auto');
    const title=element('strong','雨课堂导出','margin-right:18px;font-weight:650;font-size:16px');
    const toggle=button('收起'),all=button('全选已加载'),clear=button('清空'),folder=button('选文件夹');
    const notes=button('导出记录'),run=button('导出 PDF',true),format=element('select',null,'padding:5px;margin-right:6px');
    format.setAttribute('aria-label','题目格式');
    for(const [value,label] of [['pdf','PDF'],['png','逐题 PNG 包']]) {
        const o=element('option',label);o.value=value;format.append(o);
    }
    const tip=element('div',null,'color:#526975;padding:5px 0');
    const info=element('div',null,'color:#076769;word-break:break-word;margin:5px 0');
    info.setAttribute('role','status');
    const status=msg=>{info.textContent=msg};
    const historyBox=element('div',null,'max-height:145px;overflow:auto;font-size:13px');
    body.append(tip,all,clear,folder,element('br'),format,run,notes,info,historyBox);
    box.append(title,toggle,body);
    toggle.onclick=()=>{body.hidden=!body.hidden;toggle.textContent=body.hidden?'展开':'收起'};
    function detect(){
        if(document.querySelector('.slide-detail-wrap .slide-list .slide-item'))return 'deck';
        if(reportSource(document))return 'report';
        if(document.querySelector('.slides-list-wrap .slide-item .slide-content'))return 'covers';
        if(questions().length)return 'quiz';
        if(document.querySelector('.logs-list .studentCard')||location.pathname.includes('/studentLog/'))return 'log';
        return '';
    }
    function select({title,...row},on){
        if(on)state.selected.set(row.key,{...row,source:location.href});
        else state.selected.delete(row.key);
    }
    function refresh(){
        if(!state.busy) {
            const mode=detect(),scope=mode+':'+location.pathname+location.search;
            if(scope!==state.scope){
                state.mode=mode;state.scope=scope;state.selected.clear();state.completed.clear();clearLog();status('');
            }
        }
        const {mode,selected,busy}=state;
        if(!mode){box.remove();return}
        if(!box.isConnected)document.body.append(box);
        const log=mode==='log',quiz=mode==='quiz';
        const rows=log?getRows(document):[];
        for(const row of rows) {
            let tick=row.title.querySelector('input.rain-direct-tick');
            if(!tick){
                tick=element('input',null,'width:17px;height:17px;cursor:pointer;vertical-align:middle;margin-right:10px;accent-color:#076769');
                tick.type='checkbox';tick.className='rain-direct-tick';tick.onclick=e=>e.stopPropagation();
                row.title.prepend(tick);
            }
            tick.setAttribute('aria-label',row.name);tick.checked=selected.has(row.key);tick.disabled=busy;
            tick.onchange=()=>{select(row,tick.checked);refresh()};
        }
        title.textContent=quiz?'题目导出':'课堂课件';
        tip.textContent=log?'已加载 '+rows.length+' 节。每份课件单独保存，批量时建议先选文件夹。':
            quiz?'已加载 '+questions().length+' 题。请先确认题数完整。':
            mode==='deck'?'导出当前课件，按 P1 起的编号排序。':'逐份导出本节课的课件，请保持预览窗口打开。';
        all.hidden=clear.hidden=!log;format.hidden=!quiz;
        folder.hidden=typeof window.showDirectoryPicker!=='function';
        folder.textContent=state.dir?'取消目录保存':'选文件夹';
        folder.title=state.dir?.name||'授权本次在指定文件夹保存文件';
        all.disabled=clear.disabled=folder.disabled=format.disabled=busy;
        notes.hidden=!state.results.length;
        run.disabled=busy?state.ctl.signal.aborted:log&&!selected.size;
        run.textContent=busy?(run.disabled?'正在停止':'停止'):quiz?'导出 '+questions().length+' 题':'导出 PDF'+(log?' ('+selected.size+')':'');
        run.style.opacity=run.disabled?'.55':'1';
    }
    all.onclick=()=>{for(const row of getRows(document))select(row,true);refresh()};
    clear.onclick=()=>{state.selected.clear();state.completed.clear();refresh()};
    folder.onclick=async()=>{
        try {
            const dir=state.dir?null:await window.showDirectoryPicker({mode:'readwrite'});
            if(!state.busy){state.dir=dir;status(dir?'保存至 '+dir.name:'已改为浏览器下载')}
        }catch(e){if(e.name!=='AbortError')status('无法选择文件夹 · '+warn(e))}
        refresh();
    };
    notes.onclick=()=>{
        const url=URL.createObjectURL(new Blob([JSON.stringify(state.results,null,2)],{type:'application/json'}));
        direct('导出记录-'+state.run+'.json',url);setTimeout(()=>URL.revokeObjectURL(url),60000);
    };
    async function execute(s,popup) {
        const {mode}=state;
        if(mode==='quiz'){
            const zip=format.value==='png',rows=questions();
            const result=await quizFile(rows,zip,s,status);
            await saveBlob(result,'雨课堂_'+rows.length+'题'+(zip?'.zip':'.pdf'),s);return;
        }
        const log=mode==='log',seen=new Set();
        const queue=log?[...state.selected.values()]:[{name:'当前课件',key:'current'}];
        for(const [i,row] of queue.entries()){
            active(s);
            const progress=msg=>status('课堂 '+(i+1)+'/'+queue.length+' · '+msg);
            async function consume(deck){
                if(log&&state.completed.has(deck.id)){progress('上次已导出，跳过');return}
                const stem=safe([row.date,row.time,deck.title||row.name].filter(Boolean).join(' '));
                const name=pad(i+1)+'-'+pad(deck.index+1)+' '+stem+'.pdf';
                const file=await buildPages(deck.urls,loadSlide,new PdfWriter(),
                    (k,n)=>progress('课件 '+(deck.index+1)+' · '+k+'/'+n+' 页'),s);
                await saveBlob(file,name,s);
                if(log)state.completed.add(deck.id);
            }
            try{
                progress('查找原页序课件');
                if(mode==='deck'){
                    const items=deckItems(document);
                    await consume({urls:checkSequence(items,items.length),title:uiText(document.querySelector('.slide-detail-wrap h1'))||document.title,index:0});
                }else{
                    const src=log?await locateLesson(row,s):mode==='report'?reportSource(document):
                        location.origin+location.pathname.replace(/\/overview\/?$/,'');
                    if(!seen.has(src)){
                        await openOriginals(src,popup,s,consume,progress);seen.add(src);
                    }
                    if(log)state.selected.delete(row.key);
                }
            }catch(e){
                active(s);state.failed++;record(row.name,warn(e));
                if(popup?.closed)break;
            }
        }
        if(!state.selected.size)state.completed.clear();
    }
    run.onclick=async()=>{
        if(state.busy){state.ctl.abort(Error('已停止'));refresh();return}
        let popup=null;
        if(['log','covers','report'].includes(state.mode)){
            try{popup=unsafeWindow.open('about:blank','rainReader_'+Date.now(),'popup,width=510,height=785')}catch{}
        }
        Object.assign(state,{busy:true,ctl:new AbortController(),began:Date.now(),run:String(Date.now()),saved:0,sent:0,failed:0});
        const signal=state.ctl.signal;
        refresh();status('准备导出');
        try{await execute(signal,popup)}
        catch(e){if(!signal.aborted){state.failed++;record('导出失败',warn(e))}}
        finally{
            try{if(popup&&!popup.closed&&[location.origin,'null'].includes(popup.location.origin))popup.close()}catch{}
            state.busy=false;
            status((signal.aborted?'已停止':'本次结束')+' · 写入并检查 '+state.saved+' 份 · 已请求下载 '+state.sent+
                ' 份 · 失败 '+state.failed+' 项'+(state.sent?'。请核对下载，缺少的用“另存”。':''));
            refresh();
        }
    };
    refresh();setInterval(refresh,1200);
})();
