// 使い方: npm run check:svg-text -- <HTMLの絶対パス>（Chrome をヘッドレスで開いて実測する。check:brief-style では見えない図の中の読みづらさを拾う）
// SVG内の文字について ①文字どうしの重なり ②線・点・図形が文字に食い込む ③図形からのはみ出しと、四角の端までの余白 ④文字色と下地の明度差 を測る
const p=require('puppeteer-core');
// Mac は Google Chrome、クラウド（Linux）は Playwright 同梱の Chromium で開く
function chromeLaunch(){const fs=require('fs');let mac=null;try{mac=require('../../mac/lib/headless-chrome.cjs').headlessChrome()}catch{const g='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';if(fs.existsSync(g))mac=g}if(mac)return{executablePath:mac,headless:'new'};let exe=process.env.CHROME_PATH;if(!exe){try{exe=require('playwright').chromium.executablePath()}catch{}}return{executablePath:exe,headless:'new',args:['--no-sandbox']}}
(async()=>{const b=await p.launch(chromeLaunch());
// PC幅とスマホ幅の両方で測る。PC用とスマホ用の図を CSS で出し分けるページは、隠れている側の図の寸法が取れないため
const r=[],small=[];
for(const W of [1100,390]){
const pg=await b.newPage();await pg.setViewport({width:W,height:900});
await pg.goto('file://'+process.argv[2],{waitUntil:'load'});
// ⑥ 見えている図の文字が、実際に描かれる大きさで何pxか（viewBox の幅と描画幅の比で縮む）。スマホ幅で11px・PC幅で12px未満を出す
small.push(...await pg.evaluate((W)=>[...document.querySelectorAll('svg')].map((svg,si)=>{const vb=svg.viewBox.baseVal,w=svg.getBoundingClientRect().width;
  if(!vb||!vb.width||!w)return null;const h=svg.getBoundingClientRect().height,k=Math.min(w/vb.width,h/vb.height),drawn=vb.width*k;
  // ⑦ 高さの上限で縦横比が合わず、図が枠の幅を使い切らずに真ん中へ小さく描かれている（PCで「広がっていない」状態）
  // ⑧ 狭い幅で設計した図をPCで大きく引き伸ばしている。共有くんの配信は図の文字を本文の大きさへそろえるため、こういう図は幅を絞って真ん中へ小さく寄せる
  if(W>=1000&&k>1.6)return `⚠ ${W}px幅で図${si+1}を${k.toFixed(1)}倍に引き伸ばしている（viewBox ${Math.round(vb.width)}）。配信では真ん中へ小さく寄せられるので、PC用に描画幅どおりの横長の図を描く`;
  // ⑨ PC幅で、図が白い枠（.fig）の幅の7割未満にとどまっている。スマホ用に縦長に描いた図だけを置いた状態で、左右が余る
  const fig=svg.closest('.fig');if(W>=1000&&fig){const cs=getComputedStyle(fig),inner=fig.getBoundingClientRect().width-parseFloat(cs.paddingLeft)-parseFloat(cs.paddingRight);
    if(inner>0&&w<inner*.7&&!svg.classList.contains('fig-wide'))return `⚠ ${W}px幅で図${si+1}が白い枠の幅${Math.round(inner)}pxのうち${Math.round(w)}pxしか使っていない（縦長の図だけ）。PC用の横長版を class="fig-wide"、スマホ用の縦長版を class="fig-tall" で同じ figure に描き分ける`;}
  if(drawn<w*.8)return `⚠ ${W}px幅で図${si+1}が枠の幅${Math.round(w)}pxのうち${Math.round(drawn)}pxしか使っていない（縦長の viewBox が高さで頭打ち）。その幅向けに横長の図を描く`;
  const fs=Math.min(...[...svg.querySelectorAll('text')].map(t=>parseFloat(getComputedStyle(t).fontSize)||99));
  const px=fs*k,lim=W<500?11:12;return isFinite(px)&&px<lim?`⚠ ${W}px幅で図${si+1}の文字が${px.toFixed(1)}px（viewBox ${Math.round(vb.width)}を${Math.round(drawn)}pxに縮めて描いている）。PC用とスマホ用の図を描き分けて、viewBoxの幅を描画幅に合わせる`:null}).filter(Boolean),W));
// ⑪ 図の文字が本文より大きい（描かれた実寸の中央値が本文の1.2倍超）。文字サイズを g・CSS で決めた図とスマホ用の図は、check:brief-style の静的な検査では見えない
r.push(...await pg.evaluate((W)=>{const base=parseFloat(getComputedStyle(document.querySelector('.wrap')||document.body).fontSize)||15.5;
  return [...document.querySelectorAll('.fig svg')].map((svg)=>{const vb=svg.viewBox.baseVal,b=svg.getBoundingClientRect();if(!vb||!vb.width||b.width<200)return null;
    const k=Math.min(b.width/vb.width,b.height/vb.height),z=[];svg.querySelectorAll('text').forEach(t=>{const px=parseFloat(getComputedStyle(t).fontSize)*k;for(let i=0;i<Math.min(t.textContent.trim().length,40);i++)z.push(px)});
    if(z.length<6)return null;z.sort((x,y)=>x-y);const m=z[Math.floor(z.length/2)];
    return m>base*1.2?`${W}px幅で図「${svg.getAttribute('aria-label')||''}」の文字が${m.toFixed(1)}px（本文は${base}px）で大きすぎる。viewBox の幅を描画幅（PCは860、スマホは310前後）に合わせ、文字を15前後で描き直す`:null}).filter(Boolean)},W));
// 切り替え式のページ（タブ・枠の出し分け）は、隠れている図の寸法が取れず検査を素通りする。文字のある図は、祖先の display:none を外してから測る
await pg.evaluate(()=>{document.querySelectorAll('svg').forEach(svg=>{if(!svg.querySelector('text'))return;let e=svg;while(e&&e!==document.documentElement){if(getComputedStyle(e).display==='none')e.style.setProperty('display','block','important');e=e.parentElement}})});
r.push(...await pg.evaluate(()=>{
 const out=[];const lum=h=>{if(!h||h==='none')return null;if(h.startsWith('url'))return 40;const c=document.createElement('canvas').getContext('2d');c.fillStyle=h;const v=c.fillStyle;const m=v.match(/[0-9a-f]{2}/gi);if(!m)return null;const [R,G,B]=m.slice(0,3).map(x=>parseInt(x,16));return .299*R+.587*G+.114*B};
 const ov=(a,b,pad=1)=>a.x<b.x+b.width-pad&&b.x<a.x+a.width-pad&&a.y<b.y+b.height-pad&&b.y<a.y+a.height-pad;
 // ⑩ ステップ式の図（data-s で現れ data-u のあとで消えるまとまり）は、同時に見える組み合わせごとに測る。全部重ねて測ると、入れ替わる要素どうしを重なりと誤判定するため
 const stepOf=e=>{const g=e.closest('[data-s]');return g?{s:+g.dataset.s,u:g.dataset.u?+g.dataset.u:1e9}:null};
 document.querySelectorAll('svg').forEach((svg,si0)=>{
  const gs=[...svg.querySelectorAll('[data-s]')];const N=gs.length?Math.max(...gs.map(g=>+g.dataset.s)):0;
  for(let k=N?1:0;k<=N;k++){
  const vis=e=>{if(!N)return true;const st=stepOf(e);return !st||(st.s<=k&&k<=st.u)};
  const fid=N?`${si0+1}（ステップ${k}）`:`${si0+1}`;
  const texts=[...svg.querySelectorAll('text')].filter(vis).map(t=>({t,bb:t.getBBox(),s:t.textContent}));
  const shapes=[...svg.querySelectorAll('rect,circle,line,path')].filter(vis).map(e=>({e,bb:e.getBBox(),tag:e.tagName}));
  const vb=svg.viewBox.baseVal;
  texts.forEach((a,i)=>{
   if(a.bb.x<0||a.bb.x+a.bb.width>vb.width+1)out.push(`図${fid}「${a.s}」がviewBoxの外へはみ出す`);
   texts.slice(i+1).forEach(b2=>{if(ov(a.bb,b2.bb))out.push(`図${fid} 文字の重なり「${a.s}」×「${b2.s}」`)});
   const tl=lum(getComputedStyle(a.t).fill||a.t.getAttribute('fill')||'#000');
   let under=null;
   shapes.forEach(s=>{const bb=s.bb;
     if(s.tag==='line'||s.tag==='path'||s.tag==='circle'){
       const bbx=s.tag==='line'?{x:bb.x-1,y:bb.y,width:Math.max(bb.width,2),height:bb.height}:bb;
       const badge=s.tag==='circle'&&a.bb.x>=bb.x&&a.bb.x+a.bb.width<=bb.x+bb.width&&a.bb.y+a.bb.height/2>bb.y&&a.bb.y+a.bb.height/2<bb.y+bb.height; // 丸の中に収めた番号は食い込みではない
       const inFill=s.tag==='path'&&getComputedStyle(s.e).fill!=='none'&&[[a.bb.x,a.bb.y],[a.bb.x+a.bb.width,a.bb.y],[a.bb.x,a.bb.y+a.bb.height],[a.bb.x+a.bb.width,a.bb.y+a.bb.height]].every(([x,y])=>{try{return s.e.isPointInFill(new DOMPoint(x,y))}catch(e){return false}}); // 塗った図形（ふるいの台形など）の中に収めた文字は食い込みではない
       if(inFill)under=lum(getComputedStyle(s.e).fill||s.e.getAttribute('fill')); // 塗った台形の上の文字は、その塗りを下地にする
       if(!badge&&!inFill&&ov(a.bb,bbx,0.5)&&!(s.tag==='path'&&bb.height>60))out.push(`図${fid} ${s.tag}が「${a.s}」に食い込む`);
     } else if(s.tag==='rect'){
       const inside=a.bb.x>=bb.x-1&&a.bb.x+a.bb.width<=bb.x+bb.width+1&&a.bb.y>=bb.y-1&&a.bb.y+a.bb.height<=bb.y+bb.height+1;
       if(ov(a.bb,bb,0.5)&&!inside&&!(bb.width>=vb.width*.9))out.push(`図${fid}「${a.s}」が四角からはみ出す`);
       if(inside)under=lum(getComputedStyle(s.e).fill||s.e.getAttribute('fill'));
     }});
   // ③' 文字を載せている四角（中心を含むいちばん小さい四角）の左右の端まで6未満しか無い。書体が変わる環境（Windows・スマホ）では、この余白が無いとはみ出す
   const cx=a.bb.x+a.bb.width/2,cy=a.bb.y+a.bb.height/2;
   const host=shapes.filter(s=>s.tag==='rect'&&cx>s.bb.x&&cx<s.bb.x+s.bb.width&&cy>s.bb.y&&cy<s.bb.y+s.bb.height).sort((p,q)=>p.bb.width*p.bb.height-q.bb.width*q.bb.height)[0];
   if(host&&a.bb.width>0){const m=Math.min(a.bb.x-host.bb.x,host.bb.x+host.bb.width-(a.bb.x+a.bb.width));
     if(m<6)out.push(`図${fid}「${a.s}」が四角の端まで${m.toFixed(0)}しか余白がない（6以上あける。書体が変わるとはみ出す）`)}
   const bg=under===null?255:under; if(tl!==null&&Math.abs(tl-bg)<90)out.push(`図${fid}「${a.s}」の明度差${Math.round(Math.abs(tl-bg))}（文字と下地が近い）`);
  });
  // ⑤ 矢印（marker-end の付いた線）を描画どおりに2pxおきになぞり、文字に重なる・かすめる（3px以内）箇所と、
  //    両端が図形・文字にくっつきすぎ（8px未満）の箇所を出す。上の④の bbox 判定は縦長の線を外すので、斜めの矢印はここで拾う
  const GAP=8,PAD=3;
  const solids=[...svg.querySelectorAll('rect,image,circle')].filter(vis).map(e=>({e,bb:e.getBBox(),tag:e.tagName}))
    .filter(s=>!(s.tag==='rect'&&texts.some(t=>t.bb.x>=s.bb.x&&t.bb.y>=s.bb.y&&t.bb.x+t.bb.width<=s.bb.x+s.bb.width&&t.bb.y+t.bb.height<=s.bb.y+s.bb.height)&&[...svg.querySelectorAll('image,rect')].filter(vis).some(o=>o!==s.e&&(()=>{const b=o.getBBox();return b.x>=s.bb.x&&b.y>=s.bb.y&&b.x+b.width<=s.bb.x+s.bb.width&&b.y+b.height<=s.bb.y+s.bb.height})())));
  const objs=[...solids.map(s=>({n:s.tag,bb:s.bb})),...texts.map(t=>({n:`「${t.s}」`,bb:t.bb,text:true}))];
  const dist=(p,bb)=>{const cx=Math.min(Math.max(p.x,bb.x),bb.x+bb.width),cy=Math.min(Math.max(p.y,bb.y),bb.y+bb.height);return Math.hypot(p.x-cx,p.y-cy)};
  [...svg.querySelectorAll('path[marker-end],line[marker-end]')].filter(vis).forEach(el=>{
   const len=el.getTotalLength();const pts=[];for(let d=0;d<=len;d+=2)pts.push(el.getPointAtLength(d));pts.push(el.getPointAtLength(len));
   const a=pts[0],z=pts[pts.length-1];const name=`矢印(${Math.round(a.x)},${Math.round(a.y)})→(${Math.round(z.x)},${Math.round(z.y)})`;
   // 端の隙間は、矢印の進む向きの先（始点は逆向き）へ40pxまで伸ばした線上で最初に当たる図形までの距離。線の脇に添えたラベルは数えない
   const ends=[];const a2=pts[Math.min(2,pts.length-1)],z2=pts[Math.max(0,pts.length-3)];
   [['始点',a,a2],['終点',z,z2]].forEach(([lab,p,q])=>{const L=Math.hypot(p.x-q.x,p.y-q.y)||1,ux=(p.x-q.x)/L,uy=(p.y-q.y)/L;
     const inb=(x,y,bb)=>x>=bb.x&&x<=bb.x+bb.width&&y>=bb.y&&y<=bb.y+bb.height;let hit=null;
     for(let t=0;t<=40&&!hit;t+=0.5){const x=p.x+ux*t,y=p.y+uy*t;const o=objs.find(o=>inb(x,y,o.bb));if(o)hit={d:t,o}}
     if(hit){ends.push(hit.o);if(hit.d<GAP)out.push(`図${fid} ${name}の${lab}が${hit.o.n}に近すぎる（${hit.d.toFixed(1)}px）`)}});
   objs.forEach(o=>{if(ends.includes(o))return;const m=Math.min(...pts.map(p=>dist(p,o.bb)));
     if(o.text&&m<PAD)out.push(`図${fid} ${name}が${o.n}に${m===0?'重なる':'近すぎる（'+m.toFixed(1)+'px）'}`);
     if(!o.text&&m===0)out.push(`図${fid} ${name}が${o.n}を突き抜ける`)});
  });
  // ⑤' 線を使わず塗りつぶした三角だけで描いた矢印（図の部品の .s-arrow など）。marker-end が無いので⑤では見ない。
  //    三角の外接矩形から、隣の四角・画像・丸の外接矩形までの隙間が GAP 未満ならくっつきすぎ
  [...svg.querySelectorAll('path,polygon')].filter(vis).filter(el=>!el.hasAttribute('marker-end')&&getComputedStyle(el).fill!=='none').forEach(el=>{
   const bb=el.getBBox();if(bb.width>28||bb.height>28||bb.width*bb.height===0)return;
   const n=(el.getAttribute('d')||el.getAttribute('points')||'').match(/-?[\d.]+/g)||[];if(n.length<6||n.length>8)return; // 頂点3つ（閉じ直しの4点目まで）
   solids.forEach(s=>{const o=s.bb;const dx=Math.max(o.x-(bb.x+bb.width),bb.x-(o.x+o.width),0),dy=Math.max(o.y-(bb.y+bb.height),bb.y-(o.y+o.height),0);
     if(dx===0&&dy===0)return;const d=Math.hypot(dx,dy);
     if(d<GAP)out.push(`図${fid} 三角の矢印(${Math.round(bb.x)},${Math.round(bb.y)})が${s.tag}に近すぎる（${d.toFixed(1)}px）`)});
  });
  }
 });return out}));
await pg.close();}
const uniq=[...new Set(r)];r.length=0;r.push(...uniq);
console.log(r.length?`NG ${r.length}件`:'OK 図の文字に重なり・食い込み・はみ出し・明度差なし');r.forEach(x=>console.log('  '+x));small.forEach(x=>console.log('   '+x));await b.close();process.exitCode=r.length?1:0})();
