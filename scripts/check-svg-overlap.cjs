// 使い方: NODE_PATH=/opt/homebrew/lib/node_modules/@marp-team/marp-cli/node_modules node scripts/check-svg-overlap.cjs <HTMLの絶対パス> <スクショの出力先prefix>
// インラインSVGの文字同士の重なり・viewBox外・箱からのはみ出しに加え、文字が線・矢印の上に乗っている箇所と、濃い面の上の濃い文字（コントラスト比4.5未満）を出す
// 線の飛び出し（文字に当たらない分岐線・枝）は拾えないので図ごとの画像で目視する
const p=require('puppeteer-core');
// Mac は Google Chrome、クラウド（Linux）は Playwright 同梱の Chromium で開く
function chromeLaunch(){const fs=require('fs');let mac=null;try{mac=require('../../mac/lib/headless-chrome.cjs').headlessChrome()}catch{const g='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';if(fs.existsSync(g))mac=g}if(mac)return{executablePath:mac,headless:'new'};let exe=process.env.CHROME_PATH;if(!exe){try{exe=require('playwright').chromium.executablePath()}catch{}}return{executablePath:exe,headless:'new',args:['--no-sandbox']}}
(async()=>{const b=await p.launch(chromeLaunch());
const pg=await b.newPage();await pg.setViewport({width:1200,height:900});await pg.goto('file://'+process.argv[2]);
const r=await pg.evaluate(()=>{const out=[];[...document.querySelectorAll('svg')].forEach((s,i)=>{
 const vb=s.viewBox.baseVal; const ts=[...s.querySelectorAll('text')].map(t=>({t:t.textContent,b:t.getBBox()}));
 ts.forEach(a=>{if(a.b.x<0||a.b.y<0||a.b.x+a.b.width>vb.width||a.b.y+a.b.height>vb.height)out.push(`図${i+1} はみ出し「${a.t}」`)});
 for(let x=0;x<ts.length;x++)for(let y=x+1;y<ts.length;y++){const A=ts[x].b,B=ts[y].b;
  if(A.x<B.x+B.width-1&&B.x<A.x+A.width-1&&A.y<B.y+B.height-1&&B.y<A.y+A.height-1)out.push(`図${i+1} 重なり「${ts[x].t}」×「${ts[y].t}」`)}
 // 文字が親の箱（同じgの直前rect）からはみ出す検査: 各textについて、中心を含むrectがあればその幅に収まるか
 const rs=[...s.querySelectorAll('rect')].map(r=>r.getBBox());
 ts.forEach(a=>{const cx=a.b.x+a.b.width/2,cy=a.b.y+a.b.height/2;const c=rs.filter(R=>cx>R.x&&cx<R.x+R.width&&cy>R.y&&cy<R.y+R.height);
  if(c.length){const R=c.reduce((m,r)=>r.width*r.height<m.width*m.height?r:m);if(a.b.x<R.x-1||a.b.x+a.b.width>R.x+R.width+1)out.push(`図${i+1} 箱からはみ出し「${a.t}」`)}});
 out.push(...lineAndAreaCheck(s,i));
});return out;

// 線・面との重なり: 文字の枠内に点を打ち、各点で「文字より前に描かれた図形のうち一番上で塗っているもの」を探す
// 数えるのは濃い色（相対輝度0.5未満）の線・面だけ。線（stroke）に当たれば線との重なり。面（fill）は文字のほうが暗く、コントラスト比が4.5未満のときだけNG（白抜き文字は通す）
// 白い縁取り（paint-order:stroke の文字）は線を背にしてよい書き方なので、線との重なりからは外す
function lineAndAreaCheck(s,i){const out=[];
 const rgb=c=>{const m=c&&c.match(/^rgba?\(([^)]+)\)/);if(!m)return null;const v=m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);return{r:v[0],g:v[1],b:v[2],a:v.length>3?v[3]:1}};
 const lum=c=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b)};
 const ratio=(a,b)=>{const x=lum(a),y=lum(b);return(Math.max(x,y)+0.05)/(Math.min(x,y)+0.05)};
 const dark=c=>lum(c)<0.5; // 薄いグリッド線・明るいカードは対象外（補助文字のグレーを拾わない）
 const hex=c=>'#'+[c.r,c.g,c.b].map(v=>Math.round(v).toString(16).padStart(2,'0')).join('');
 const onWhite=(c,a)=>({r:c.r*a+255*(1-a),g:c.g*a+255*(1-a),b:c.b*a+255*(1-a)}); // 半透明は白地に重ねた色で見る
 const opac=el=>{let o=1;for(let e=el;e&&e!==s.parentNode;e=e.parentNode)o*=+getComputedStyle(e).opacity;return o};
 // 塗りの色の候補（グラデーションは各stopの色）。塗り無し・透明はnull
 const paint=(el,prop)=>{const cs=getComputedStyle(el),v=cs[prop];if(!v||v==='none')return null;
  const a=opac(el)*+cs[prop+'Opacity'];if(a<0.05)return null;
  const u=v.match(/url\(["']?#([^"')]+)/);if(u){const g=document.getElementById(u[1]);if(!g)return null;
   const cols=[...g.querySelectorAll('stop')].map(st=>{const c=rgb(getComputedStyle(st).stopColor);return c&&onWhite(c,a*c.a*+getComputedStyle(st).stopOpacity)}).filter(Boolean);return cols.length?cols:null}
  const c=rgb(v);return c&&c.a>0?[onWhite(c,a*c.a)]:null};
 const hidden=el=>{for(let e=el;e&&e!==s.parentNode;e=e.parentNode){const cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden')return true}return false};
 const shapes=[...s.querySelectorAll('rect,circle,ellipse,line,polyline,polygon,path')]
  .filter(e=>!e.closest('defs,marker,clipPath,mask,pattern,symbol')&&e.getScreenCTM()&&!hidden(e))
  .map(e=>({e,st:paint(e,'stroke'),fi:paint(e,'fill'),sw:parseFloat(getComputedStyle(e).strokeWidth)||0,m:e.getScreenCTM().inverse(),bb:e.getBoundingClientRect()}))
  .filter(x=>x.st||x.fi);
 // 文字は塗り色ごとに見るため、直下に文字を持つtext/tspanを1単位にする
 const runs=[...s.querySelectorAll('text,tspan')].filter(e=>e.closest('svg')===s&&!hidden(e)&&[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()));
 const seen=new Set();
 runs.forEach(run=>{const cs=getComputedStyle(run),tc=paint(run,'fill');if(!tc)return;
  const halo=cs.stroke!=='none'&&parseFloat(cs.strokeWidth)>=2&&cs.paintOrder.startsWith('stroke');
  const R=run.getBoundingClientRect();if(R.width<2||R.height<2)return;
  // 文字の枠は行の高さ（上下の余白込み）なので、上下を2割ずつ削って字面に寄せる
  const x0=R.left+1,x1=R.right-1,y0=R.top+R.height*0.2,y1=R.bottom-R.height*0.2;
  const cand=shapes.filter(x=>{const pad=x.sw*2;return(run.compareDocumentPosition(x.e)&Node.DOCUMENT_POSITION_PRECEDING)&&!x.e.contains(run)
   &&x.bb.left-pad<x1&&x.bb.right+pad>x0&&x.bb.top-pad<y1&&x.bb.bottom+pad>y0}).reverse();
  if(!cand.length)return;
  const hits=new Map();
  for(let y=y0;y<=y1+0.01;y+=(y1-y0)/4)for(let x=x0;x<=x1;x+=2){
   for(const c of cand){const pt=new DOMPoint(x,y).matrixTransform(c.m);
    const k=c.st&&c.e.isPointInStroke(pt)?'line':c.fi&&c.e.isPointInFill(pt)?'area':null;if(!k)continue;
    const key=cand.indexOf(c)+k;hits.set(key,{c,k,n:(hits.get(key)?.n||0)+1});break}}
  const label=(run.tagName==='tspan'?run.closest('text'):run).textContent.trim().slice(0,30);
  hits.forEach(({c,k,n})=>{if(n<2)return;let msg;
   if(k==='line'){const d=c.st.find(dark);if(halo||!d)return;msg=`図${i+1} 線と重なり「${label}」（${c.e.tagName} ${hex(d)}）`}
   else{// 文字のほうが明るい（白抜き）なら通す。グラデーションはstopごとに見る
    const f=c.fi.find(f=>dark(f)&&lum(tc[0])<=lum(f)&&ratio(f,tc[0])<4.5);if(!f)return;
    msg=`図${i+1} 濃い面の上の濃い文字「${label}」（文字${hex(tc[0])}／面${hex(f)} コントラスト比${ratio(f,tc[0]).toFixed(1)}）`}
   if(!seen.has(msg)){seen.add(msg);out.push(msg)}})});
 return out}
});
console.log(r.join('\n')||'重なりなし');
for (const [w,n] of [[1200,'pc'],[390,'sp']]){await pg.setViewport({width:w,height:900});await pg.reload();await pg.screenshot({path:process.argv[3]+'-'+n+'.png',fullPage:true});}
await b.close();})();
