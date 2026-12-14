// ==UserScript==
// @name         雨课堂 · 学习日志批量下载
// @namespace    https://github.com/Frank-678/yuketang_ppt2pdf
// @version      1.1.0
// @match        https://*.yuketang.cn/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      yuketang.cn
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @require      https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js
// @require      https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js
// ==/UserScript==

(() => {
    'use strict';
    if (window !== window.top) return;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const bar = document.createElement('aside');
    bar.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:99999;background:white;color:#15344a;padding:14px;border-radius:12px;box-shadow:0 3px 24px #1233;font:14px/2 sans-serif;max-width:90vw';
    bar.innerHTML = `<b>课堂课件</b>　<button>全选已加载</button> <button>清空</button>
        <select aria-label="文件格式"><option value="pptx">图片版 PPTX</option><option value="pdf">PDF</option></select>
        <button style="background:#00756b;color:white;padding:6px 12px;border:0;border-radius:6px"></button>
        <div role="status" style="white-space:pre-line;max-height:160px;overflow:auto"></div>`;
    const [all, clear, start] = bar.querySelectorAll('button');
    const format = bar.querySelector('select');
    const status = bar.querySelector('[role=status]');
    let busy = false, stopped = false, rows = [];
    const clean = str => str.trim().replace(/\s+/g, ' ');

    function lessons(doc) {
        const result = [];
        for (const card of doc.querySelectorAll('.logs-list .studentCard')) {
            if (!card.getClientRects().length) continue;
            const activity = card.querySelector('.activity__wrap');
            if (!activity?.querySelector('use[*|href="#icon-ketang"]')) continue;
            const title = activity.querySelector('h2');
            if (!title) continue;
            const name = ['.date-box', '.time', 'h2'].map(s => clean(card.querySelector(s)?.textContent || '')).join(' ');
            result.push({card, title, name});
        }
        return result;
    }

    function refresh() {
        rows = lessons(document);
        if (!rows.length && !busy) { bar.remove(); return; }
        if (!bar.isConnected) document.body.append(bar);
        for (const row of rows) {
            let box = row.title.querySelector('.ykt-select');
            if (!box) {
                box = document.createElement('input');
                box.type = 'checkbox';
                box.className = 'ykt-select';
                box.style.cssText = 'width:17px;height:17px;margin-right:10px;vertical-align:middle;cursor:pointer;accent-color:#00756b';
                box.onclick = e => e.stopPropagation();
                box.onchange = refresh;
                row.title.prepend(box);
            }
            if (box.getAttribute('aria-label') !== row.name) box.checked = false;
            box.setAttribute('aria-label', row.name);
            box.disabled = busy;
            row.box = box;
        }
        all.disabled = clear.disabled = format.disabled = busy;
        const count = rows.filter(r => r.box.checked).length;
        start.disabled = busy ? stopped : !count;
        start.textContent = busy ? (stopped ? '正在停止' : '停止') : '下载选中 (' + count + ')';
    }
    for (const button of [all, clear]) button.onclick = () => {
        rows.forEach(r => { r.box.checked = button === all; });
        refresh();
    };

    // Use a separate copy of the log so normal in-page navigation never replaces the selection.
    async function report(frame, row, source, tab) {
        frame.src = source;
        const deadline = Date.now() + 45000;
        let clicked = false, last = '', stable = 0;
        while (Date.now() < deadline && !stopped) {
            await sleep(400);
            const win = unsafeWindow.frames[frame.name];
            const doc = frame.contentDocument;
            if (!doc || !win) continue;
            if (!clicked) {
                if (tab && doc.getElementById(tab) && !doc.getElementById(tab).classList.contains('is-active')) {
                    doc.getElementById(tab).click();
                    continue;
                }
                const list = lessons(doc);
                const matches = list.filter(item => item.name === row.name);
                if (matches.length > 1) throw Error('同一时间有重名课堂，无法区分');
                if (!matches.length) {
                    list.at(-1)?.card.scrollIntoView({block:'start'});
                    continue;
                }
                // Some versions use window.open; keep the report in this same-origin frame.
                win.open = url => {
                    const target = new URL(url, doc.baseURI);
                    if (target.origin === location.origin) win.location.assign(target.href);
                    return null;
                };
                clicked = true;
                matches[0].title.click();
                continue;
            }
            for (const page of [doc, ...Array.from(doc.querySelectorAll('iframe'), f => f.contentDocument)]) {
                if (!page) continue;
                const items = [...page.querySelectorAll('.slides-list .slide-item')];
                const images = items.length ? items.map(el => el.querySelector('img')) : [...page.querySelectorAll('img.pptimg')];
                if (!images.length) continue;
                const urls = images.map(img => img?.dataset.src || img?.currentSrc || img?.src || '');
                const missing = urls.findIndex(u => !/^https:\/\//.test(u));
                if (missing >= 0) {
                    (items[missing] || images[missing])?.scrollIntoView();
                    continue;
                }
                const key = urls.join('\n');
                stable = key === last ? stable + 1 : 0;
                last = key;
                if (stable >= 3) return urls;
            }
        }
        throw Error(clicked ? '未读到报告页幻灯片，请检查课件是否可查看' : '未找到对应课堂，请检查登录或列表加载');
    }

    let cancelPending;
    function bounded(task, ms, message) {
        let timer;
        return new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(Error(message)), ms);
            cancelPending = () => reject(Error('已停止'));
            task.then(resolve, reject);
            if (stopped) cancelPending();
        }).finally(() => { clearTimeout(timer); cancelPending = null; });
    }

    function imageBlob(url) {
        const host = new URL(url).hostname;
        if (!/(^|\.)yuketang\.cn$/.test(host)) throw Error('暂不支持图片域名 ' + host);
        return new Promise((resolve, reject) => {
            const fail = () => reject(Error('课件图片读取失败'));
            GM_xmlhttpRequest({method:'GET', url, responseType:'blob', timeout:20000,
                onerror:fail, ontimeout:fail, onabort:fail,
                onload:r => r.status === 200 ? resolve(r.response) : fail()});
        });
    }

    async function build(urls, type, label) {
        const pdf = type === 'pdf' && await PDFLib.PDFDocument.create();
        const ppt = !pdf && new PptxGenJS();
        if (ppt) ppt.layout = 'LAYOUT_WIDE';
        for (const [i, url] of urls.entries()) {
            if (stopped) return;
            const page = (i+1) + '/' + urls.length;
            status.textContent = label + ' · 读取图片 ' + page;
            const blob = await bounded(imageBlob(url), 25000, '第 ' + page + ' 页请求超时');
            const bitmap = await bounded(createImageBitmap(blob), 15000, '第 ' + page + ' 页解码超时');
            const canvas = document.createElement('canvas');
            const ratio = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
            const w = canvas.width = Math.round(bitmap.width * ratio);
            const h = canvas.height = Math.round(bitmap.height * ratio);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(bitmap, 0, 0, w, h);
            bitmap.close();
            const data = canvas.toDataURL('image/jpeg', 0.91);
            canvas.width = canvas.height = 0;
            if (pdf) {
                const jpg = await pdf.embedJpg(data);
                pdf.addPage([w,h]).drawImage(jpg, {x:0,y:0,width:w,height:h});
            } else {
                const scale = Math.min(40/3/w, 7.5/h);
                ppt.addSlide().addImage({data, x:(40/3-w*scale)/2, y:(7.5-h*scale)/2, w:w*scale, h:h*scale});
            }
        }
        const stage = label + ' · 正在生成 ' + type.toUpperCase() + '（' + urls.length + ' 页）';
        status.textContent = stage;
        await sleep(60);
        if (stopped) return;
        const since = Date.now();
        const ticker = setInterval(() => {
            status.textContent = stage + ' · ' + Math.floor((Date.now()-since)/1000) + ' 秒';
        }, 1000);
        try {
            return await bounded(pdf ? pdf.save() : ppt.write({outputType:'arraybuffer'}),
                90000, '生成文件超时，建议单独重试或切换格式');
        } finally { clearInterval(ticker); }
    }

    start.onclick = async () => {
        if (busy) { stopped = true; cancelPending?.(); refresh(); return; }
        const queue = rows.filter(r => r.box.checked);
        const source = location.href;
        const tab = queue[0].card.closest('.el-tab-pane')?.getAttribute('aria-labelledby');
        const type = format.value;
        const errors = [];
        let zip = new JSZip(), size = 0, part = 0, pending = [];
        const batch = Date.now();
        async function savePart() {
            if (!pending.length) return;
            const label = '正在打包第 ' + (part+1) + ' 批';
            status.textContent = label;
            const blob = await Promise.race([zip.generateAsync({type:'blob'}, meta => {
                const progress = label + ' · ' + Math.floor(meta.percent) + '%';
                if (status.textContent !== progress) status.textContent = progress;
            }), sleep(90000).then(() => { throw Error('ZIP 打包超时'); })]);
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = '课堂课件-' + batch + '-' + (++part) + '.zip';
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 60000);
            for (const item of pending) {
                if (item.box.getAttribute('aria-label') === item.name) item.box.checked = false;
            }
            done += pending.length;
            pending = [];
            zip = new JSZip();
            size = 0;
        }
        let done = 0;
        if (queue.length > 5) status.title = '请允许浏览器下载多个文件';
        busy = true;
        stopped = false;
        refresh();
        try {
            for (const [i,row] of queue.entries()) {
                if (stopped) break;
                const label = (i+1) + '/' + queue.length + ' ' + row.name;
                status.textContent = label + ' · 读取课堂报告';
                const frame = document.createElement('iframe');
                frame.name = 'ykt' + Math.random().toString(36).slice(2);
                frame.style.cssText = 'position:fixed;left:-1600px;top:0;width:1400px;height:900px;border:0';
                document.body.append(frame);
                try {
                    const urls = await report(frame, row, source, tab);
                    frame.remove();
                    const file = await build(urls, type, label);
                    if (stopped) break;
                    const name = row.name.replace(/[\\/:*?"<>|]/g, '-').slice(0,100);
                    zip.file(String(i+1).padStart(3,'0') + ' ' + name + '.' + type, file);
                    size += file.byteLength;
                    pending.push(row);
                } catch (e) {
                    if (!stopped) errors.push(row.name + ' · ' + e.message);
                } finally { frame.remove(); }
                if (size >= 96 * 1024 * 1024 || pending.length >= 5) await savePart();
            }
            await savePart();
            status.textContent = [(stopped ? '已停止，' : '') + '已打包 ' + done + ' 份（' + part + ' 个 ZIP），失败 ' + errors.length + ' 份', ...errors].join('\n');
        } catch (e) {

            status.textContent = '打包失败，请分批重试。' + e.message;
        } finally { busy = false; refresh(); }
    };
    refresh();
    setInterval(refresh, 1200);
})();
