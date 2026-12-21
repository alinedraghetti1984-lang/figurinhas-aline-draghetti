import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
const names = {'1':['Correios','PAC'],'2':['Correios','SEDEX'],'17':['Correios','Mini Envios'],'3':['Jadlog','Jadlog'],'31':['Loggi','Loggi'],'33':['J&T Express','J&T Express']};
function config(env=process.env) {
  const maxUnits=Number(env.MAX_STANDARD_UNITS);
  const services=(env.SHIPPING_SERVICES||'1,2,17,3,31,33').split(',').filter(id=>Object.hasOwn(names,id));
  return { token:env.SUPERFRETE_TOKEN, from:env.ORIGIN_POSTAL_CODE, maxUnits, services,
    length:Number(env.PACKAGE_LENGTH_CM),width:Number(env.PACKAGE_WIDTH_CM),height:Number(env.PACKAGE_HEIGHT_CM),weight:Number(env.PACKAGE_WEIGHT_KG),
    origin:env.SHOP_ORIGIN||'https://figurinhas-aline-draghetti.onrender.com',
    api:env.SUPERFRETE_ENV==='sandbox'?'https://sandbox.superfrete.com':'https://api.superfrete.com',
    email:env.TECH_CONTACT_EMAIL, cheapest:env.SHIPPING_MODE==='cheapest' };
}
function ready(c) { return !!c.token && /^\d{8}$/.test(c.from||'') && Number.isInteger(c.maxUnits)&&c.maxUnits>0 && [c.length,c.width,c.height,c.weight].every(n=>Number.isFinite(n)&&n>0)&&c.services.length>0&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email||''); }
function parseBody(body,c) {
  if (!body || typeof body.cep!=='string'||!/^\d{8}$/.test(body.cep)) return {error:'Informe um CEP com 8 números.'};
  if (!Number.isInteger(body.units)||body.units<=0) return {error:'Pedido sem quantidade válida.'};
  if (body.units>c.maxUnits) return {manual:true,error:'Este pedido precisa de uma embalagem maior. Confirme o frete pelo WhatsApp.'};
  return {cep:body.cep,units:body.units};
}
function sanitizeQuotes(rows,c) {
  if (!Array.isArray(rows)) return [];
  const found=new Map();
  for(const row of rows) {
    const id=String(row?.id), price=Number(row?.price), days=Number(row?.delivery_time), min=Number(row?.delivery_range?.min??days),max=Number(row?.delivery_range?.max??days);
    if (!c.services.includes(id)||row?.error||row?.has_error||row?.price===null||row?.price===''||!Number.isFinite(price)||price<=0||!Number.isInteger(min)||!Number.isInteger(max)||min<0||max<min) continue;
    if (found.has(id)) continue;
    found.set(id,{id,company:names[id][0],name:names[id][1],priceCents:Math.round(price*100),daysMin:min,daysMax:max});
  }
  const result=[...found.values()].sort((a,b)=>a.priceCents-b.priceCents||a.daysMax-b.daysMax);
  return c.cheapest?result.slice(0,2):result;
}
async function calculate(body,c,fetcher=fetch) {
  const input=parseBody(body,c); if(input.error)return {status:input.manual?422:400,body:input};
  if(!ready(c)) return {status:503,body:{error:'O cálculo de frete está temporariamente indisponível. Solicite o valor pelo WhatsApp.'}};
  const payload={from:{postal_code:c.from},to:{postal_code:input.cep},services:c.services.join(','),package:{height:c.height,width:c.width,length:c.length,weight:c.weight},options:{own_hand:false,receipt:false,use_insurance_value:false}};
  try{
    const r=await fetcher(c.api+'/api/v0/calculator',{method:'POST',headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json',Accept:'application/json','User-Agent':'Figurinhas Aline Draghetti ('+c.email+')'},body:JSON.stringify(payload),signal:AbortSignal.timeout(18000),redirect:'error'});
    if (!r.ok) return {status:r.status===400?422:503,body:{error:r.status===400?'Não encontramos frete disponível para esse CEP. Confirme pelo WhatsApp.':'Não foi possível cotar agora. Tente novamente ou confirme pelo WhatsApp.'}};
    const quotes=sanitizeQuotes(await r.json(),c);
    if(!quotes.length)return {status:422,body:{error:'Nenhum frete disponível para esse CEP. Confirme pelo WhatsApp.'}};
    return {status:200,body:{quotes,package:{length:c.length,width:c.width,height:c.height,weight:c.weight},estimated:true}};
  }catch{return {status:503,body:{error:'Não foi possível consultar o frete agora. Tente novamente ou confirme pelo WhatsApp.'}}}
}
function start(c=config()) {
  const rate=new Map();let globalCount=0,minute=Math.floor(Date.now()/60000);
  const server=createServer(async(req,res)=>{
    const requestOrigin=req.headers.origin;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options','nosniff');
    if(requestOrigin===c.origin){res.setHeader('Access-Control-Allow-Origin',c.origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');}
    const send=(status,value)=>{res.statusCode=status;res.end(JSON.stringify(value));};
    const path=(req.url||'').split('?')[0];
    if(path==='/healthz'&&req.method==='GET')return send(200,{ok:true});
    if(path!=='/quote')return send(404,{error:'Página não encontrada.'});
    if(requestOrigin&&requestOrigin!==c.origin)return send(403,{error:'Origem não autorizada.'});
    if(req.method==='OPTIONS'){res.statusCode=204;return res.end();}
    if(req.method!=='POST')return send(405,{error:'Método não permitido.'});
    const now=Math.floor(Date.now()/60000);if(now!==minute){rate.clear();globalCount=0;minute=now;}
    const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'unknown').split(',').at(-1).trim().slice(0,100);
    const n=(rate.get(ip)||0)+1;rate.set(ip,n);globalCount++;if(n>15||globalCount>100)return send(429,{error:'Muitas consultas. Aguarde um minuto e tente novamente.'});
    if(!String(req.headers['content-type']||'').startsWith('application/json'))return send(415,{error:'Formato inválido.'});
    let data='';try{for await(const chunk of req){data+=chunk;if(Buffer.byteLength(data)>1024){return send(413,{error:'Consulta muito grande.'})}}const body=JSON.parse(data);const out=await calculate(body,c);return send(out.status,out.body);}catch{return send(400,{error:'Consulta inválida.'})}
  });
  server.listen(Number(process.env.PORT||10000),'0.0.0.0');return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)start();
export {config,ready,calculate,sanitizeQuotes,parseBody,start};
