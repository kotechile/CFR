// Checks fixture arithmetic independently. Optionally compare an application adapter.
// The fixture consists of simple unquoted scalar values only. Never use this parser for uploads.
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
function rows(name){
 const [header,...lines]=readFileSync(new URL('../../tests/aichieve/'+name,import.meta.url),'utf8').trim().split(/\r?\n/)
 return lines.map(line=>Object.fromEntries(header.split(',').map((key,i)=>[key,line.split(',')[i]])))
}
const cases=rows('Order-3003-tests.csv')
assert.equal(cases.length,30)
const adapter=process.argv[2] ? await import(pathToFileURL(resolve(process.argv[2]))) : null
const seen=new Set()
for(const r of cases){
 const input={hours:+r.hours, action:r.action, freightUsd:+r.freight_usd, riskUsd:+r.risk_usd}
 const key=JSON.stringify(input)
 assert(!seen.has(key));seen.add(key)
 const ready=input.hours>=({ship910:0,standard:72,expedite:24})[input.action]
 const baseline=90*800+90*120+7500+input.riskUsd*100
 const cost=input.action==='ship910'?baseline:input.freightUsd*100
 const cents=v=>v===''?null:Math.round(Number(v)*100)
 const expected={status:r.status,casesMoved:+r.cases_moved,baselineCents:cents(r.baseline_cost_usd),optionCents:cents(r.option_cost_usd),benefitCents:cents(r.benefit_usd)}
 assert.deepEqual({status:ready?'eligible':'blocked',casesMoved:ready&&input.action!=='ship910'?90:0,baselineCents:baseline,optionCents:ready?cost:null,benefitCents:ready?baseline-cost:null},expected,key)
 if(adapter)assert.deepEqual(await adapter.evaluate(input),expected,key)
}
const orders=rows('orders-synthetic.csv')
const sum=k=>orders.reduce((s,r)=>s+Number(r[k]),0)
assert.deepEqual(['ordered','delivered','open','closed_short'].map(sum),[2000,1750,200,50])
assert.equal(sum('delivered')/sum('ordered'),.875)
assert.equal((100*(1-sum('closed_short')/(sum('ordered')-sum('open')))).toFixed(2),'97.22')
console.log('30 scenarios and synthetic input verified.',adapter?'Application adapter passed 30 scenarios.':'Fixtures only. No application adapter supplied.')
