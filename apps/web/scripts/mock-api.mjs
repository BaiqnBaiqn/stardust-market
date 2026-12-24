import http from 'node:http';
const now = Date.now();
const market = { status:'open', asks:[['31000','420000'],['31500','1200000'],['32000','800000'],['33500','2500000'],['35000','600000']], bids:[['29500','900000'],['29000','1500000'],['28000','3000000'],['26500','700000']], finalAt:new Date(now+6*864e5).toISOString(), tradingStopsAt:new Date(now+6*864e5-6*36e5).toISOString(), converterMsdPerCapsule:'184250', hubAddress:'0x'+'11'.repeat(20), vaultAddress:'0x'+'22'.repeat(20), chainId:8453, feeBps:'50' };
const me = { address:'0x'+'ab'.repeat(20), eligible:true, label:'tester', eligibilityMessage:null, autoWithdraw:true, stardust:{free:'1250500',reserved:'420000',pending:'0',sending:'0'}, usdc:{vault:'84250000',hold:'26550000',withdrawPending:false,frozen:false} };
const t = new Date(now-36e5).toISOString();
const routes = { '/api/market':market, '/api/me':me,
 '/api/orders':{orders:[{id:'1',side:'ask',status:'open',msd:'420000',filledMsd:'100000',priceMicro:'31000',ioc:false,createdAt:t},{id:'2',side:'bid',status:'open',msd:'900000',filledMsd:'0',priceMicro:'29500',ioc:false,createdAt:t}]},
 '/api/fills':{fills:[]}, '/api/withdrawals':{withdrawals:[]}, '/api/deposits':{deposits:[]} };
http.createServer((q,r)=>{ const b=routes[q.url.split('?')[0]]; if(!b){r.writeHead(404);return r.end('{}');} r.writeHead(200,{'content-type':'application/json'}); r.end(JSON.stringify(b)); }).listen(18090);
