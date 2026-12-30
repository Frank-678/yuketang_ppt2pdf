'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const code = fs.readFileSync(path.join(__dirname,'..','yuketang-batch.user.js'),'utf8');
const fixture = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCABkAHgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAUH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmkBWZ2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9k=','base64');
const page = {blob:new Blob([fixture],{type:'image/jpeg'}),w:120,h:100};
const origin = 'https://test.yuketang.cn';
const url = origin+'/example.jpg';
const quiet = ()=>{};
const signal = ()=>new AbortController().signal;

function setup(overrides={}) {
    const ctx = {
        Blob,TextEncoder,URL,AbortController,clearTimeout,setTimeout,console,location:new URL(origin),
        window:{},document:{},...overrides
    };
    ctx.window.top=ctx.window;
    // Load production functions in isolation, stopping immediately before the UI.
    const split = code.indexOf("    const box=element('aside'");
    assert.ok(split>0);
    return vm.runInNewContext(code.slice(0,split)+
        'return {PdfWriter,StoreZip,checkSequence,validURL,getBlob,buildPages,bitmap,asJpeg,rgbJpeg,'+
        'writeFile,getRows,getCovers,deckItems,openOriginals,reportSource,questionCanvas}})()',ctx);
}
const api=setup();

async function verify(pdf,n){
    assert.equal(pdf.type,'application/pdf');
    const s=Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    assert.ok(s.startsWith('%PDF-1.4'));
    assert.equal((s.match(/\/Type \/Page\b/g)||[]).length,n);
    assert.equal((s.match(/\/DCTDecode/g)||[]).length,n);
    assert.ok(s.includes('/Pages /Count '+n+' /Kids'));
    const pos=Number(s.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
    const lines=s.slice(pos).split('\n');
    assert.equal(lines[0],'xref');
    assert.equal(lines[1],'0 '+(3*n+3));
    for(let i=1;i<3*n+3;i++){
        const offset=Number(lines[i+2].slice(0,10));
        assert.ok(s.startsWith(i+' 0 obj\n',offset));
    }
}
test('直接复用 RGB JPEG，验证页数、交叉引用和文件结尾',async()=>{
    const local=setup({createImageBitmap:async()=>({width:120,height:100,close:quiet})});
    assert.equal((await local.asJpeg(page.blob,signal())).blob,page.blob);
    assert.equal(local.rgbJpeg(fixture,121,100),false);
    assert.throws(()=>new api.PdfWriter().finish(signal()),/没有/);
    const writer=new api.PdfWriter();
    writer.add(page);
    await verify(writer.finish(signal()),1);
    assert.doesNotMatch(code,/@require|html2canvas|JSZip|pdf-lib|PptxGenJS/i);
});
test('重复图片仍保留，乱序按页码重排，拒绝缺页、重号、占位图',()=>{
    const seq=(a,n)=>api.checkSequence(a.map(([num,url])=>({num,url})),n);
    assert.deepEqual([...seq([[3,'x'],[1,'x'],[2,'y']],3)],['x','y','x']);
    assert.throws(()=>seq([[1,'x']],2),/找到/);
    assert.throws(()=>seq([[1,'x'],[1,'y']],2),/页码/);
    assert.throws(()=>seq([[1,'x'],[3,'y']],2),/页码/);
    assert.throws(()=>seq([[1,'']],1),/占位/);
});
test('两次连续生成 97 页，随后依次写出 19 份 60 页模拟文件',async()=>{
    const counts=[97,97,...Array(19).fill(60)];
    for(const count of counts){
        const file=await api.buildPages(Array(count).fill(url),async()=>page,new api.PdfWriter(),quiet,signal());
        await verify(file,count);
    }
});
test('最多三个请求，完成顺序不同仍按页写入',async()=>{
    let running=0,peak=0;
    const added=[],urls=Array.from({length:14},(_,i)=>i);
    const result=await api.buildPages(urls,async id=>{
        running++;peak=Math.max(peak,running);
        await new Promise(r=>setTimeout(r,id%3===0?8:1));running--;return id;
    },{add:n=>added.push(n),finish:()=>added},quiet,signal());
    assert.deepEqual(result,urls);
    assert.equal(peak,3);
});
test('缺图失败，停止正在加载的其他页，不输出残缺 PDF',async()=>{
    let aborted=0,finished=false;
    await assert.rejects(api.buildPages([1,2,3],(id,s)=>{
        if(id===1)throw Error('HTTP 403');
        return new Promise((_,reject)=>s.addEventListener('abort',()=>{aborted++;reject(s.reason)}));
    },{add:quiet,finish:()=>{finished=true}},quiet,signal()),/第 1 页.*403/);
    assert.equal(aborted,2);assert.equal(finished,false);
});
test('停止时取消所有在途请求',async()=>{
    let stopped=0;
    const local=setup({GM_xmlhttpRequest:()=>({abort:()=>stopped++})});
    const ctl=new AbortController();
    const result=local.buildPages(Array(8).fill(url),local.getBlob,new local.PdfWriter(),quiet,ctl.signal);
    await Promise.resolve();
    ctl.abort(Error('已停止'));
    await assert.rejects(result,/已停止/);
    assert.equal(stopped,3);
});
test('只接受可用的站内图片，拒绝错误页、异常跳转及 1×1 占位',async()=>{
    for(const x of ['http://test.yuketang.cn/','https://fake-yuketang.cn/','https://yuketang.cn.invalid/',
        'https://x@yuketang.cn/','javascript:noop','data:image/png,stub'])assert.equal(api.validURL(x),'');
    assert.equal(api.validURL('/test.png',url),origin+'/test.png');
    for(const r of [{status:403},{status:200,response:new Blob(['bad'],{type:'text/html'})},
        {status:200,finalUrl:'https://example.org/',response:page.blob}]){
        const local=setup({GM_xmlhttpRequest:o=>o.onload(r)});
        await assert.rejects(local.getBlob(url,signal()));
    }
    let closed=false;
    const local=setup({createImageBitmap:async()=>({width:1,height:1,close:()=>{closed=true}})});
    await assert.rejects(local.bitmap(page.blob,signal()),/占位/);
    assert.equal(closed,true);
});
test('保存到文件夹后复查长度与 EOF',async()=>{
    const writer=new api.PdfWriter();writer.add(page);
    const file=writer.finish(signal());let stored;
    const dir={getFileHandle:async()=>({
        createWritable:async()=>({write:async b=>{stored=b},close:async()=>{},abort:async()=>{}}),
        getFile:async()=>stored
    })};
    await api.writeFile(dir,'test.pdf',file,signal());assert.equal(stored,file);
    const mock={getFileHandle:async()=>({...await dir.getFileHandle(),getFile:async()=>new Blob(['too short'])})};
    await assert.rejects(api.writeFile(mock,'test.pdf',file,signal()),/大小/);
    await assert.rejects(api.writeFile(dir,'test.pdf',new Blob(['wrong EOF']),signal()),/结尾/);
});
test('逐题 PNG 打包使用 UTF-8 文件名和标准 CRC32',async()=>{
    const zip=new api.StoreZip(),s=signal();
    await zip.add('第01题.png',new Blob(['123456789']),s);
    const b=Buffer.from(await zip.finish(s).arrayBuffer());
    assert.equal(b.readUInt32LE(0),0x04034b50);
    assert.equal(b.readUInt16LE(6),2048);assert.equal(b.readUInt32LE(14),0xcbf43926);
    assert.equal(b.readUInt32LE(b.length-22),0x06054b50);
    assert.equal(b.readUInt16LE(b.length-12),1);
    assert.equal(b.readUInt32LE(b.readUInt32LE(b.length-6)),0x02014b50);
});
test('学习日志按相邻日期、上课时间区分同名课，忽略其他活动',()=>{
    const visible={getClientRects:()=>[{}]};
    function card(date,time,icon='#icon-ketang') {
        const use={getAttribute:()=>null,getAttributeNS:()=>icon};
        const part={dataset:{},querySelectorAll:()=>[use],querySelector:k=>k==='h2'?{textContent:'示例课'}:null};
        return {...visible,closest:()=>null,dataset:{},querySelector:k=>
            ({'.date-box':{textContent:date},'.time':{textContent:time},'.activity__wrap':part})[k]};
    }
    const rows=api.getRows({querySelectorAll:()=>[{...visible,querySelectorAll:()=>
        [card('周一','08:00'),card('','10:00'),card('','14:00','#other')]}]});
    assert.equal(rows.length,2);assert.equal(rows[1].date,'周一');assert.notEqual(rows[0].key,rows[1].key);
});
test('同一报告包含两份课件，分开核对原页码，跳过播放记录',async()=>{
    const src=origin+'/m/v2/lesson/student/123',doc={baseURI:src};
    const popup={document:doc,location:{replace:href=>{doc.location=new URL(href)}}};
    assert.equal(api.reportSource({querySelector:()=>({src})}),src);
    assert.equal(api.reportSource({querySelector:()=>({src:'https://example.org/m/v2/lesson/student/123'})}),'');
    let current=0;
    doc.querySelectorAll=sel=>{
        if(sel==='.slides-list-wrap .slide-item')return [4,3].map(n=>({
            innerText:'测试课件（'+n+'页）',querySelector:()=>({click:()=>{
                current=n;doc.location=new URL(src+'/presentation/'+n);
            }})
        }));
        if(sel!=='.slide-detail-wrap .slide-list .slide-item')throw Error('unexpected selector '+sel);
        return Array.from({length:current},(_,i)=>({querySelector:k=>k==='.slide-desc'?
            {textContent:'P'+(current-i)}:{getAttribute:name=>name==='data-src'?url+'?p='+(current-i):null}}));
    };
    const out=[];
    await api.openOriginals(src,popup,signal(),async d=>out.push(d),quiet);
    assert.deepEqual(out.map(x=>x.urls.length),[4,3]);assert.equal(out[1].urls[0],url+'?p=1');
    assert.notEqual(out[0].id,out[1].id);
});

test('从全选到目录写入，19 节模拟课堂中单节失败后仅重试该节',async()=>{
    const files=new Map(),frames={},requests=[],ui=[];
    const stub=()=>({
        style:{},children:[],setAttribute:quiet,replaceChildren:quiet,prepend:quiet,
        append(...nodes){this.children.push(...nodes)},
        remove(){this.isConnected=false;delete frames[this.name]}
    });
    function log(doc){
        const visible={getClientRects:()=>[{}]};
        const rows=Array.from({length:19},(_,i)=>{
            const id=i+1;
            const title={textContent:'示例',prepend(t){this.tick=t},querySelector(){return this.tick},
                click(){doc.report={src:origin+'/m/v2/lesson/student/'+id}}};
            const part={dataset:{},querySelectorAll:()=>[{getAttribute:()=>'#icon-ketang',getAttributeNS:quiet}],
                querySelector:()=>title};
            return {...visible,closest:()=>null,dataset:{lessonId:String(id)},querySelector:k=>
                ({'.date-box':{textContent:'模拟第'+id+'天'},'.time':{textContent:'08:00'},'.activity__wrap':part})[k]};
        });
        const list={...visible,querySelectorAll:()=>rows};
        return Object.assign(doc,{
            querySelector:sel=>sel==='iframe.lesson-report-mobile'?doc.report:null,
            querySelectorAll:sel=>sel==='.logs-list'?[list]:[],
            body:{append(el){
                el.isConnected=true;
                if(el.tag==='iframe'){el.contentDocument=log({});frames[el.name]={}}
            }}
        });
    }
    const document=log({createElement(tag){
        const el={...stub(),tag};ui.push(el);return el;
    }});
    const folder={name:'测试',getFileHandle:async name=>({
        createWritable:async()=>({write:async blob=>{files.set(name,blob)},close:async()=>{},abort:async()=>{}}),
        getFile:async()=>files.get(name)
    })};
    const window={frames,showDirectoryPicker:async()=>folder,open(){
        const doc={};
        let base;
        doc.querySelectorAll=sel=>{
            if(sel==='.slides-list-wrap .slide-item')return [{innerText:'测试 (1页)',querySelector:()=>({
                click(){doc.location=new URL(base+'/presentation/1')}
            })}];
            return [{querySelector:k=>k==='.slide-desc'?{textContent:'P1'}:{getAttribute:()=>base+'/image.jpg'}}];
        };
        return {document:doc,close:quiet,location:{origin,replace(href){
            base=href.slice(0,-'/overview'.length);doc.location=new URL(href);
        }}};
    }};
    window.top=window;
    let fail=true;
    vm.runInNewContext(code,{
        window,unsafeWindow:window,document,location:new URL(origin+'/studentLog/1'),
        Blob,TextEncoder,URL,AbortController,console,setInterval:quiet,clearTimeout,
        setTimeout:(f,ms)=>setTimeout(f,ms===280?0:ms),
        createImageBitmap:async()=>({width:page.w,height:page.h,close:quiet}),
        GM_xmlhttpRequest(o){
            requests.push(o.url);
            o.onload({status:fail&&o.url.endsWith('/6/image.jpg')?403:200,response:page.blob});
        }
    });
    const click=text=>ui.find(e=>e.textContent===text).onclick();
    await click('选文件夹');click('全选已加载');
    await click('导出 PDF (19)');
    assert.equal(requests.length,19);assert.equal(files.size,18);
    fail=false;
    await click('导出 PDF (1)');
    assert.equal(files.size,19);assert.equal(requests.length,20);
    assert.ok(requests.at(-1).endsWith('/6/image.jpg'));
    assert.deepEqual(Object.keys(frames),[]);
    for(const f of files.values())await verify(f,1);
});
