import { gzipSync } from 'node:zlib';
// Whop buyer report: deterministic, admin-ID-only, DM-only financial extraction.
// No customer details are sent to an LLM or stored in assistant memory.
// This module requires no new npm dependencies.
const SNOWFLAKE = /^\d{16,22}$/;
const DAY_MS = 86_400_000;
const MAX_PAGES = 160; // Bounded scans for recent-history requests.
// Lifetime searches can page further, but never silently claim to cover an unscanned history.
// An unset limit means read all pages Discord makes available. To cap scans explicitly,
// set WHOP_MAX_LIFETIME_PAGES in Railway; capped reports say PARTIAL.
const MAX_LIFETIME_PAGES = process.env.WHOP_MAX_LIFETIME_PAGES
  ? Math.max(1, Number.parseInt(process.env.WHOP_MAX_LIFETIME_PAGES,10)||1)
  : Infinity;
const REPORT_CONTEXT_TTL = 2 * 60 * 60 * 1000;
const MAX_REQUESTED_BUYERS = 1000;
const MAX_MATCHES = Math.max(12000,Math.min(100000,Number(process.env.WHOP_MAX_MATCHES||50000)||50000));
// The audit is intentionally bounded separately from the scan. Report when truncated.
const MAX_AUDIT_ROWS = 5000;
const MAX_FULL_CHANNEL_AUDIT_ROWS = 250000; // Each fetched message classified, not just payment-looking records.
// FULL_CHANNEL_AUDIT_V1
const MAX_REPORT_CSV_ROWS = 15000;

const INTENT = /\b(?:buyers?|payers?|customers?|spenders?|people who (?:have )?paid|who paid|paid users?|purchases?|payments?)\b/i;
const ACTION = /\b(?:list|find|show|send|give|pull|export|fetch|collect|check|report|get|who|all|tell)\b/i;
const REFUND = /\b(?:refunded|refund completed|chargeback|chargeback received|payment reversed|reversed payment|voided|cancelled|canceled|failed|declined|pending|awaiting payment|invoice created)\b/i;
const POSITIVE = /\b(?:payment logged|payment received|payment verified|payment paid|payment captured|payment successful|payment succeeded|payment completed|payment confirmed|successful payment|paid successfully|paid order|completed purchase|purchase completed|purchase successful|paid invoice|sale logged|order paid)\b/i;
const FIELDS_AMOUNT = /^(?:paid\s*)?(?:amount|amount paid|amount paid usd|usd paid|total|total usd|total paid|usd amount|payment total|charged amount|payment amount|price)$/i;
const FIELDS_BUYER = /^(?:customer|customer name|customer username|buyer|buyer name|buyer username|discord user|discord username|discord member|discord id|member|user|user id|username|paid by|purchaser)$/i;
const FIELDS_METHOD = /^(?:payment method|payment type|method|processor|payment processor|payment provider|provider|payment gateway)$/i;
const FIELDS_STATUS = /^(?:status|payment status|transaction status)$/i;
const FIELDS_DATE = /^(?:paid at|payment date|transaction date|logged at|date)$/i;
const FIELDS_TXN = /^(?:transaction id|payment id|whop payment id|provider payment id|order id|checkout id|invoice id|details|reference)$/i;
// Payment-log authors explicitly confirmed by the store administrator.
// Additional logging bots can be configured through PAYMENT_LOG_AUTHOR_IDS.
const STORE_PAYMENT_LOG_BOT_IDS = ['1550354001596260482', '1537674871218376744'];
function clean(v) {return String(v ?? '').replace(/\u200b/g,'').trim();}
function defang(v) {return clean(v).replace(/@everyone/gi,'@ everyone').replace(/@here/gi,'@ here');}
function nowUtc(ms) {return new Date(ms).toISOString().replace('T',' ').slice(0,16)+' UTC';}
function escapeCsv(value) {
  const raw=String(value??'').replace(/\r?\n/g,' ');
  // Prevent formula injection when an admin opens user-generated names in Excel.
  const safe=/^[=+\-@\t]/.test(raw)?`'${raw}`:raw;
  return '"'+safe.replace(/"/g,'""')+'"';
}
function csv(rows) {return '\ufeff'+rows.map(row=>row.map(escapeCsv).join(',')).join('\r\n')+'\r\n';}
function normalizeField(s) {
  // Discord cards often use bold headings and emojis (e.g. **💵 Amount**).
  return clean(s).normalize('NFKD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[^a-zA-Z0-9 ]+/g,' ').replace(/\s+/g,' ').trim().toLowerCase();
}
const KNOWN_FIELD = /^(?:customer|customer name|customer username|buyer|buyer name|buyer username|discord user|discord username|discord member|discord id|member|user|user id|username|paid by|purchaser|payment method|payment type|method|processor|payment processor|payment provider|provider|payment gateway|amount|amount paid|amount paid usd|usd paid|total|total usd|total paid|usd amount|payment total|charged amount|payment amount|price|status|payment status|transaction status|paid at|payment date|transaction date|logged at|date|transaction id|payment id|whop payment id|provider payment id|order id|checkout id|invoice id|details|reference)$/;
function extractComponentText(items) {
  const out=[]; let count=0;
  function visit(node,depth=0){
    if(!node || depth>7 || count>250) return;
    if(Array.isArray(node)){for(const child of node)visit(child,depth+1);return;}
    if(typeof node!=='object')return;
    count++;
    // Discord Components V2 TextDisplay = 10
    if(Number(node.type)===10 && typeof node.content==='string')out.push(node.content);
    if(node.components)visit(node.components,depth+1);
    if(node.items)visit(node.items,depth+1);
  }
  visit(items);return out;
}
function flatten(message){
  const pieces=[clean(message.content)];
  const fields=[];
  const titles=[];
  for(const item of message.embeds||[]){
    const embed=item.toJSON?.()||item;
    if(embed.title){titles.push(clean(embed.title)); pieces.push(clean(embed.title));}
    if(embed.description)pieces.push(clean(embed.description));
    for(const field of embed.fields||[]){const key=normalizeField(field.name);const value=clean(field.value);fields.push({key,value});pieces.push(`${field.name}: ${value}`);}
    if(embed.footer?.text)pieces.push(clean(embed.footer.text));
  }
  for(const item of extractComponentText((message.components||[]).map(v=>v.toJSON?.()||v)))pieces.push(item);
  const text=pieces.filter(Boolean).join('\n').slice(0,28000);
  // Components V2 can encode "label\nvalue", "**label**\nvalue",
  // "label: value", or inline Markdown with a heading emoji.
  const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    const key=normalizeField(line);
    if(KNOWN_FIELD.test(key) && lines[i+1] && !KNOWN_FIELD.test(normalizeField(lines[i+1])))
      fields.push({key,value:lines[i+1]});
    const sep=line.match(/^[*`_\s]*([^:\n]{2,45}?)[*`_\s]*\s*:\s*(.+)$/);
    if(sep){const k=normalizeField(sep[1]);if(KNOWN_FIELD.test(k))fields.push({key:k,value:clean(sep[2])});}
    const inline=line.match(/^\*\*([^*]{2,45})\*\*\s+(.+)$/);
    if(inline){const k=normalizeField(inline[1]);if(KNOWN_FIELD.test(k))fields.push({key:k,value:clean(inline[2])});}
  }
  const field=re=>fields.find(f=>re.test(f.key))?.value||'';
  return {text,titles:titles.join(' '),field};
}
function usd(value){
  const raw=clean(value).replace(/[*,]/g,'');
  // Only USD amounts. Values without a currency are accepted only in an explicit Amount field
  // on a confirmed USD payment log, not from an arbitrary price in the description.
  if(/\b(?:robux|gbp|eur|nzd|aud|cad|bitcoin|btc)\b/i.test(raw) && !/\bUSD\b|US\$/i.test(raw))return null;
  const match=raw.match(/(?:US\$|USD\s*\$?|\$)\s*(\d{1,8}(?:\.\d{1,2})?)/i)
    ||raw.match(/^\s*(\d{1,8}(?:\.\d{1,2})?)\s*(?:USD)?\s*$/i);
  if(!match)return null;
  const cents=Math.round(Number(match[1])*100);
  return Number.isSafeInteger(cents)&&cents>0&&cents<=1000000000?cents:null;
}
function buyer(value){
  const text=clean(value);
  const mentions=[...new Set([...text.matchAll(/<@!?(\d{16,22})>/g)].map(m=>m[1]))];
  if(mentions.length>1)return null; // Never guess which of two mentioned people paid.
  const mention=mentions[0]||text.match(/\b(?:discord\s+id|user\s+id)\s*[:#]?\s*(\d{16,22})\b/i)?.[1];
  if(mention){
    const alias=text.replace(/<@!?\d{16,22}>/g,'').replace(/\b(?:discord\s+id|user\s+id)\s*[:#]?\s*\d{16,22}\b/gi,'')
      .replace(/[()[\]{}]/g,' ').replace(/^\s*@/,'').replace(/\s+/g,' ').trim().toLowerCase();
    return {id:mention,label:`<@${mention}>`,verified:true,alias:alias.length>=3&&alias.length<=70?alias:''};
  }
  const plain=text.replace(/^\s*@[\s]*/,'@').replace(/\[.*?\]/g,'').trim().slice(0,100);
  if(!plain || /^(?:none|unknown|n\/a|anonymous|customer|user)$/i.test(plain))return null;
  return {id:'',label:defang(plain),verified:false,alias:plain.replace(/^@/,'').trim().toLowerCase()};
}
function getTransactionId(text,record){
  const labelled=record.field(FIELDS_TXN);
  // ID must be attached to a transaction-labelled field, not merely next to
  // the word "Whop" in ordinary prose (which caused false deduplication).
  const explicit=String(labelled||'').match(/\b(?:payment|transaction|order|checkout|invoice)\s*(?:id|number|reference)?\s*[:#-]\s*([A-Za-z0-9][A-Za-z0-9_-]{5,80})\b/i);
  if(explicit)return explicit[1];
  const match=String(text||'').match(/\b(?:whop[_-](?:pay|order|checkout|invoice)[_-][A-Za-z0-9_-]{5,80}|CHK-[A-Za-z0-9_-]{6,80}|BS-[A-Za-z0-9_-]{4,80})\b/i);
  return match?.[0]||'';
}
// Only a provider *payment/transaction* ID establishes duplicate financial events.
// CHK-/BS- references may be order/checkout identifiers reused for installments.
function uniquePaymentKey(f) {
  const fields=[];
  for(const label of ['payment id','transaction id','whop payment id','provider payment id']){
    const value=f.field(new RegExp('^'+label+'$','i'));
    if(value)fields.push(value);
  }
  const explicit=fields.join(' ').match(/\b([A-Za-z0-9][A-Za-z0-9_-]{7,90})\b/);
  if(explicit)return 'payment:'+explicit[1].toLowerCase();
  const inline=f.text.match(/\b(?:(?:whop|provider)\s+)?(?:payment|transaction)\s+(?:id|reference|number)\s*[:#-]\s*([A-Za-z0-9][A-Za-z0-9_-]{7,90})\b/i);
  if(inline)return 'payment:'+inline[1].toLowerCase();
  const provider=f.text.match(/\b(?:whop[_-](?:pay|payment|transaction)[_-][A-Za-z0-9_-]{5,90})\b/i);
  return provider?'payment:'+provider[0].toLowerCase():'';
}
function compactEvidence(msg,guildId,reason) {
  return {reason,authorId:String(msg.author?.id||''),link:`https://discord.com/channels/${guildId}/${msg.channelId}/${msg.id}`,
    timestamp:new Date(Number(msg.createdTimestamp)||Date.now()).toISOString(),snippet:flatten(msg).text.slice(0,260).replace(/\s+/g,' ')};
}
function paymentLike(msg) {
  // The payment card may be in embeds, embed fields, or Discord Components V2.
  // Looking only at message.content and embed titles missed relevant records.
  return /\b(?:payment|paid|order|checkout|whop|history sync|transaction|invoice|sale logged)\b/i.test(flatten(msg).text);
}
function timestampFromField(value){
  const s=clean(value);
  const discord=s.match(/<t:(\d{10})(?::[A-Za-z])?>/);
  if(discord)return Number(discord[1])*1000;
  // Human-readable Discord dates are localized by the viewer. Without a timezone
  // they must not override the reliable UTC Discord message-created timestamp.
  if(!/(?:Z|[+-]\d{2}:?\d{2}|\bUTC\b)$/i.test(s))return null;
  const parsed=Date.parse(s);return Number.isFinite(parsed)?parsed:null;
}
/** Returns {record}, {ambiguous} or null. No language model is involved. */
export function parseWhopPayment(message, guildId, cutoff, now=Date.now(), approvedBotIds=new Set()){
  if(!message || !message.author?.bot || !message.id)return null;
  if(approvedBotIds.size && !approvedBotIds.has(String(message.author.id)))return null;
  const f=flatten(message);
  const method=f.field(FIELDS_METHOD);
  // Explicit non-Whop processors are authoritative even if an unrelated
  // detail mentions Whop (e.g. a comparison or historical comment).
  if(method && /\b(?:paypal|crypto|nowpayments|stripe|cashapp|robux|bank transfer)\b/i.test(method) && !/\bwhop\b/i.test(method))return null;
  const hasWhop=/\bwhop\b/i.test(method) || /\b(?:whop\s+(?:checkout|payment|invoice|receipt|order)|paid\s+(?:via|through|using)\s+whop|whop[_-](?:pay|payment|checkout|order|invoice)[_-])/i.test(f.text);
  // A passing mention of Whop in another provider's notes is not payment verification.
  if(!hasWhop)return null;
  const status=f.field(FIELDS_STATUS);
  if(REFUND.test(status) || REFUND.test(f.titles))return null;
  // Exclude pending/refunds (do not count a mere Whop invoice as paid).
  if(!POSITIVE.test(f.titles) && !POSITIVE.test(f.text) && !/^(?:paid|completed|success|succeeded|successful)$/i.test(status))
    return {ambiguous:'Whop referenced without proof of a completed payment'};
  const price=usd(f.field(FIELDS_AMOUNT));
  const customer=buyer(f.field(FIELDS_BUYER));
  if(!customer || price===null)return {ambiguous:'Whop payment missing an unambiguous customer or USD amount'};
  const declaredDate=timestampFromField(f.field(FIELDS_DATE));
  const stamp=declaredDate??Number(message.createdTimestamp);
  if(!Number.isFinite(stamp))return {ambiguous:'Whop payment has no verifiable date'};
  if(stamp<cutoff || stamp>now+2*60*60_000)return null;
  const txnId=getTransactionId(f.text,f);
  const link=`https://discord.com/channels/${guildId}/${message.channelId}/${message.id}`;
  return {record:{date:stamp,customer,amountCents:price,txnId,uniquePaymentKey:uniquePaymentKey(f),link,sourceMessageId:message.id}};
}
// A completed USD log from another method is useful for reconciliation, but
// MUST NEVER be silently counted as a Whop payment. A Website History Sync
// label is a source label, NOT proof that the transaction was made via Whop.
export function parseOtherCompletedUsdPayment(message,guildId,cutoff,now=Date.now(),approvedBotIds=new Set()){
  if(!message?.author?.bot || !message.id) return null;
  if(approvedBotIds.size&&!approvedBotIds.has(String(message.author.id)))return null;
  const f=flatten(message), method=f.field(FIELDS_METHOD),status=f.field(FIELDS_STATUS);
  if(!method || /\bwhop\b/i.test(method))return null;
  if(REFUND.test(status)||REFUND.test(f.titles))return null;
  if(!POSITIVE.test(f.titles) && !POSITIVE.test(f.text) && !/^(?:paid|completed|success|succeeded|successful)$/i.test(status))return null;
  const price=usd(f.field(FIELDS_AMOUNT)),customer=buyer(f.field(FIELDS_BUYER));
  if(!customer || price===null)return null;
  const declared=timestampFromField(f.field(FIELDS_DATE));
  const stamp=declared??Number(message.createdTimestamp);
  if(!Number.isFinite(stamp)||stamp<cutoff||stamp>now+2*60*60_000)return null;
  return {date:stamp,customer,amountCents:price,provider:method,uniquePaymentKey:uniquePaymentKey(f),
    link:`https://discord.com/channels/${guildId}/${message.channelId}/${message.id}`,sourceMessageId:message.id};
}
export function isWhopBuyerRequest(text,channelName=''){
  const raw=clean(text).replace(/^\s*<@!?\d{16,22}>\s*/,'');
  if(!ACTION.test(raw)||!INTENT.test(raw))return false;
  const context=/\bwhop\b|\bpayment[- ]logs?\b|<#\d{16,22}>/i.test(raw) || normalizeField(channelName)==='payment logs';
  return context;
}
export function hasExplicitPeriod(text){
  return /\b(?:lifetime|all[\s-]?time|entire\s+history|since\s+(?:the\s+)?(?:start|beginning)|\d{1,3}\s*(?:days?|weeks?))\b/i.test(clean(text));
}
export function requestedDays(text){
  const raw=clean(text);
  // Check lifetime first: "not 21 days, lifetime" must not be misread as 21 days.
  if(/\b(?:lifetime|all[\s-]?time|entire\s+history|since\s+(?:the\s+)?(?:start|beginning))\b/i.test(raw))return null;
  const weeks=raw.match(/\b(?:last|past|up to|upto|only|within|for)?\s*(\d{1,2})\s*weeks?\b/i);
  const days=raw.match(/\b(?:last|past|up to|upto|only|within|for)?\s*(\d{1,3})\s*days?\b/i);
  if(weeks)return Math.max(1,Math.min(90,Number(weeks[1])*7));
  if(days)return Math.max(1,Math.min(90,Number(days[1])));
  return 21;
}
export function requestedTop(text){
  const raw=clean(text);
  const matched=raw.match(/\b(?:top|first|highest|biggest|best)\s*(\d{1,4})\b/i)
    || raw.match(/\b(\d{1,4})\s+(?:most[\s-]paying\s+)?(?:buyers?|payers?|customers?|spenders?)\b/i);
  return matched ? Math.max(1,Math.min(MAX_REQUESTED_BUYERS,Number(matched[1]))) : 0;
}
function isReportRevision(text){
  const raw=clean(text);
  return /\b(?:lifetime|all[\s-]?time|entire\s+history|not\s+(?:last\s+|past\s+)?\d+\s*(?:days?|weeks?)|top\s*\d{1,4}|\d{1,4}\s+(?:buyers?|customers?|spenders?))\b/i.test(raw);
}
function strongStandaloneRevision(text){
  const raw=clean(text);
  return /\b(?:not\s+(?:last\s+|past\s+)?\d+\s*(?:days?|weeks?)\b.{0,100}\b(?:lifetime|all[\s-]?time|entire\s+history)|(?:lifetime|all[\s-]?time)\s+(?:whop|buyer|payment|report))\b/i.test(raw);
}
export async function scanWhopChannel(channel,{days=21,now=Date.now(),maxPages=MAX_PAGES,guildId,approvedBotIds=new Set(),onProgress=null}={}){
  // Fetch EVERY available message in sequence; payment eligibility is evaluated later.
  // Lifetime scans continue to the oldest Discord history unless explicitly capped.
  const cutoff=days===null ? 0 : now-days*DAY_MS;
  let before,visited=0,pages=0,ambiguous=0,excluded=0,complete=false,duplicates=0,untrusted=0,websiteSync=0,possibleRepeats=0,otherDuplicateCount=0;
  let auditTruncated=false,fullAuditTruncated=false,stopReason='not_started';
  const records=[],otherRecords=[],audit=[],fullAudit=[],seenPayments=new Set(),seenOtherPayments=new Set(),seenCheckoutEvents=new Set();
  const seenMessages=new Set();
  const categories={whop:0,otherCompletedUsd:0,unverifiedWhop:0,unapprovedAuthor:0,duplicateWhop:0,duplicateOther:0,nonWhopOrUnrecognized:0,unrelated:0,olderThanWindow:0};
  const authorCounts={};let oldestMessageAt=Infinity,newestMessageAt=0;
  const appendAudit=(msg,reason)=>{
    if(audit.length<MAX_AUDIT_ROWS)audit.push(compactEvidence(msg,guildId,reason));
    else auditTruncated=true;
  };
  const addLedger=(msg,classification,detail='')=>{
    if(fullAudit.length>=MAX_FULL_CHANNEL_AUDIT_ROWS){fullAuditTruncated=true;return;}
    // One row for each source message. No message can be silently discarded.
    const id=String(msg.id||'');
    const body=flatten(msg).text.replace(/\s+/g,' ').slice(0,280);
    fullAudit.push([nowUtc(Number(msg.createdTimestamp)||now),msg.author?.id||'',id,
      classification,detail,`https://discord.com/channels/${guildId}/${msg.channelId}/${id}`,body]);
  };
  const pagesLimit=Number.isFinite(maxPages)?Math.max(1,Math.floor(maxPages)):Infinity;
  for(let page=0;page<pagesLimit;page++){
    let batch;
    try{batch=await channel.messages.fetch({limit:100,...(before?{before}:{})});}
    catch(e){stopReason='discord_fetch_error';throw new Error(`Discord history fetch failed after ${pages} pages (${visited} messages): ${String(e?.message||e).slice(0,180)}. No complete report has been delivered.`);}
    const arr=[...(batch?.values?.()||[])].sort((a,b)=>BigInt(a.id)>BigInt(b.id)?-1:1);
    if(!arr.length){complete=true;stopReason='history_exhausted';break;}
    pages++;let oldest=Infinity;
    for(const msg of arr){
      const id=String(msg.id);
      if(seenMessages.has(id))continue;
      seenMessages.add(id);
      const stamp=Number(msg.createdTimestamp||0);
      oldest=Math.min(oldest,stamp);
      oldestMessageAt=Math.min(oldestMessageAt,stamp);newestMessageAt=Math.max(newestMessageAt,stamp);
      if(stamp<cutoff){categories.olderThanWindow++;addLedger(msg,'outside_requested_period');continue;}
      visited++;
      const authorId=String(msg.author?.id||'unknown');authorCounts[authorId]=(authorCounts[authorId]||0)+1;
      const signal=paymentLike(msg);
      if(!msg.author?.bot || (approvedBotIds.size&&!approvedBotIds.has(authorId))){
        if(signal){untrusted++;categories.unapprovedAuthor++;appendAudit(msg,'NOT COUNTED: payment-looking entry from an unapproved logging author.');}
        else categories.unrelated++;
        excluded++;addLedger(msg,signal?'unapproved_payment_author':'unrelated_author',signal?'Review whether this log author is trusted.':'');continue;
      }
      const parsed=parseWhopPayment(msg,guildId,cutoff,now,approvedBotIds);
      if(parsed?.ambiguous){ambiguous++;categories.unverifiedWhop++;appendAudit(msg,'NOT COUNTED: '+parsed.ambiguous);addLedger(msg,'unverified_whop',parsed.ambiguous);continue;}
      if(parsed?.record){
        const {record}=parsed;
        const key=record.uniquePaymentKey;
        if(key && seenPayments.has(key)){
          duplicates++;categories.duplicateWhop++;appendAudit(msg,'DUPLICATE provider payment ID (counted once): '+key);
          addLedger(msg,'duplicate_whop_provider_payment',key);continue;
        }
        if(key)seenPayments.add(key);
        if(!key && /^(?:CHK-|BS-)/i.test(record.txnId||'')){
          const checkout=`${record.txnId.toLowerCase()}:${record.customer.id||record.customer.label.toLowerCase()}:${record.amountCents}`;
          if(seenCheckoutEvents.has(checkout)){
            possibleRepeats++;appendAudit(msg,'COUNTED PROVISIONALLY: repeated checkout/order ID, buyer and amount; may be mirrored log.');
          }
          seenCheckoutEvents.add(checkout);
        }
        records.push(record);categories.whop++;addLedger(msg,'counted_whop',`US$${(record.amountCents/100).toFixed(2)} ${record.customer.id||record.customer.label}`);
      } else {
        excluded++;
        const other=parseOtherCompletedUsdPayment(msg,guildId,cutoff,now,approvedBotIds);
        if(other){
          if(other.uniquePaymentKey && seenOtherPayments.has(other.uniquePaymentKey)){
            otherDuplicateCount++;categories.duplicateOther++;
            appendAudit(msg,'OTHER-METHOD duplicate provider payment ID, counted only once.');
            addLedger(msg,'duplicate_other_usd_payment',other.uniquePaymentKey);
          }else{
            if(other.uniquePaymentKey)seenOtherPayments.add(other.uniquePaymentKey);
            otherRecords.push(other);categories.otherCompletedUsd++;
            addLedger(msg,'counted_other_completed_usd',`US$${(other.amountCents/100).toFixed(2)} method=${other.provider}`);
          }
          const method=flatten(msg).field(FIELDS_METHOD);
          if(/website history sync|website order|website checkout/i.test(method)){
            websiteSync++;appendAudit(msg,'NOT COUNTED AS WHOP: website history payment method label does not establish the payment provider. This entry is in other-USD reconciliation.');
          }
        }else if(signal){
          categories.nonWhopOrUnrecognized++;
          appendAudit(msg,'REVIEW: payment-looking message not recognized as a completed Whop or other-USD entry.');
          addLedger(msg,'payment_looking_unrecognized','Review original Discord log card and payment database.');
        }else{
          categories.unrelated++;addLedger(msg,'unrelated');
        }
      }
      if(records.length+otherRecords.length>=MAX_MATCHES){stopReason='payment_record_cap';break;}
    }
    if(typeof onProgress==='function'&&(pages===1||pages%25===0)){
      try{await onProgress({pages,visited,whop:records.length,other:otherRecords.length,oldestMessageAt});}catch{}
    }
    if(stopReason==='payment_record_cap')break;
    if(oldest<cutoff){complete=true;stopReason='date_window_reached';break;}
    if(arr.length<100){complete=true;stopReason='history_exhausted';break;}
    const oldestId=arr.reduce((min,m)=>BigInt(m.id)<BigInt(min)?m.id:min,arr[0].id);
    if(before===oldestId){stopReason='pagination_stalled';break;}
    before=oldestId;
  }
  if(!complete && stopReason==='not_started')stopReason='page_limit_reached';
  records.sort((a,b)=>a.date-b.date);otherRecords.sort((a,b)=>a.date-b.date);
  return {records,otherRecords,audit,fullAudit,auditTruncated,fullAuditTruncated,authorCounts,categories,stopReason,
    oldestMessageAt:Number.isFinite(oldestMessageAt)?oldestMessageAt:null,newestMessageAt,
    untrusted,websiteSync,duplicates,otherDuplicateCount,possibleRepeats,visited,pages,ambiguous,excluded,complete,cutoff,now};
}

export function buildWhopReport(scan,days,top=0){
  // Prefer stable Discord IDs. Only reconcile plain names that *another
  // payment-log Customer field* explicitly pairs with exactly one ID.
  // Never guess from a current server nickname or arbitrary message mention.
  const byAlias=new Map();
  for(const record of [...scan.records,...(scan.otherRecords||[])]){
    const {customer}=record;
    if(!customer.id || !customer.alias)continue;
    const aliases=byAlias.get(customer.alias)||new Set();aliases.add(customer.id);byAlias.set(customer.alias,aliases);
  }
  let reconciled=0;
  const rows=scan.records.map(entry=>{
    const customer=entry.customer;
    if(customer.id || !customer.alias)return entry;
    const ids=byAlias.get(customer.alias);
    if(!ids || ids.size!==1)return entry;
    const id=[...ids][0];reconciled++;
    return {...entry,customer:{...customer,id,label:`<@${id}>`,verified:false,matchSource:'matching explicit Customer alias in another payment log'}};
  });
  const reconcile=entry=>{
    const customer=entry.customer;
    if(customer.id||!customer.alias)return entry;
    const ids=byAlias.get(customer.alias);
    if(!ids||ids.size!==1)return entry;
    const id=[...ids][0];
    return {...entry,customer:{...customer,id,label:`<@${id}>`,verified:false,matchSource:'matching explicit Customer alias in another payment log'}};
  };
  const otherRows=(scan.otherRecords||[]).map(reconcile);
  const otherByBuyer=new Map();
  for(const entry of otherRows){
    const key=entry.customer.id||`name:${entry.customer.label.toLowerCase()}`;
    const found=otherByBuyer.get(key)||{cents:0,count:0,methods:new Set()};
    found.cents+=entry.amountCents;found.count++;found.methods.add(entry.provider);
    otherByBuyer.set(key,found);
  }
  const buyers=new Map();
  for(const entry of rows){
    const key=entry.customer.id||`name:${entry.customer.label.toLowerCase()}`;
    const found=buyers.get(key)||{id:entry.customer.id,label:entry.customer.label,verified:entry.customer.verified,cents:0,count:0};
    found.cents+=entry.amountCents;found.count++;
    found.verified ||= Boolean(entry.customer.verified);
    buyers.set(key,found);
  }
  const grouped=[...buyers.values()].sort((a,b)=>b.cents-a.cents||a.label.localeCompare(b.label));
  const requestedCount=Number.isSafeInteger(top)&&top>0 ? Math.min(top,MAX_REQUESTED_BUYERS) : 0;
  const selected=requestedCount ? grouped.slice(0,requestedCount) : grouped;
  const keys=new Set(selected.map(v=>v.id||`name:${v.label.toLowerCase()}`));
  const selectedPayments=rows.filter(p=>keys.has(p.customer.id||`name:${p.customer.label.toLowerCase()}`));
  const total=rows.reduce((sum,p)=>sum+p.amountCents,0);
  const otherTotal=otherRows.reduce((sum,p)=>sum+p.amountCents,0);
  const money=cents=>'US$'+(cents/100).toFixed(2);
  const preview=selected.slice(0,15).map((v,i)=>`${i+1}. ${defang(v.label)} — ${money(v.cents)} (${v.count} payment${v.count!==1?'s':''})`).join('\n');
  const note=(scan.complete?'Reached the requested range of *available* Discord messages. Deleted/unlogged payments cannot be recovered here.':'**PARTIAL SCAN:** the scan ended before all available history was exhausted before all history could be checked. Rankings and totals may change with older logs.')+
    (scan.auditTruncated?' **REVIEW CSV ALSO PARTIAL:** exceeded audit-row cap; skipped entries are summarized but not all exported.':'')+
    (scan.fullAuditTruncated?' **FULL CHANNEL CSV ALSO PARTIAL:** classification-row cap reached; counts still include later messages.':'');
  const period=days===null?'lifetime (all available payment-log history)':`last ${days} days`;
  const range=days===null?`All available logs through ${nowUtc(scan.now)}`:`${nowUtc(scan.cutoff)} to ${nowUtc(scan.now)}`;
  const scope=requestedCount?`Requested top ${requestedCount}; found ${selected.length} of ${grouped.length} identified buyers.`:`All ${grouped.length} identified buyers included.`;
  const scanCoverage=`**Full channel coverage:** ${scan.visited} in-period messages across ${scan.pages} page(s); oldest encountered: ${scan.oldestMessageAt?nowUtc(scan.oldestMessageAt):'none'}; result: ${scan.stopReason||'unknown'}; ${scan.complete?'complete available history for requested range':'INCOMPLETE — do not treat ranking as final'}.`;
  const summary=[`**Whop buyer report — ${period}**`,
    `Range: ${range}.`,
    `**${grouped.length} identifiable buyer groups · ${scan.records.length} qualifying Whop log entries · ${money(total)} provisional Whop-only total**`,
    `**Other completed USD payment logs:** ${otherRows.length} entries (${money(otherTotal)}), NOT added to Whop totals. Combined across these two groups: ${money(total+otherTotal)}. This is not a verified settlement or necessarily the same basis as /profile.`,
    scope,scanCoverage,`Scanned ${scan.visited} recent messages across ${scan.pages} pages. ${scan.ambiguous||0} Whop-related entries lacked proof/fields; ${scan.untrusted||0} possible payment entries had unapproved log authors; ${scan.websiteSync||0} website-sync payments lacked proof they used Whop; ${scan.duplicates||0} provider-ID duplicate logs counted once; ${scan.possibleRepeats||0} checkout repeat(s) counted provisionally and flagged for review; ${reconciled} name-only payments joined to an explicit ID alias.`,note,
    selected.length?`**Highest-paying buyers by USD spent**\n${preview}`:'**No verified Whop payment entries were found.**',
    `The attached CSVs include ${selected.length} selected buyer groups and payment evidence. Name-only matches to another log are provisional. Payment author exclusions and missing-method entries are in the review CSV.`,
    'Rankings reflect qualifying Discord payment logs, not independently reconciled Whop settlements. See skipped/review CSV for omissions. Deleted logs or unrecognized payment entries cannot be included.'];
  // Whop report remains Whop-only. Extra columns show other USD log payments
  // for the same established identity, making apparent /profile differences visible.
  const fullAuditCsv=csv([['message_timestamp_utc','author_id','discord_message_id','classification','details','discord_source_link','original_message_excerpt'],...(scan.fullAudit||[])]);
  const buyersCsv=csv([['rank','buyer','discord_user_id','whop_usd_total','whop_payment_count','id_verified',
    'other_completed_usd_logs_total','other_usd_log_count','combined_usd_log_total','other_method_labels_NOT_verified_Whop'],
    ...selected.map((x,i)=>{
      const extra=otherByBuyer.get(x.id||`name:${x.label.toLowerCase()}`);
      return [i+1,x.label,x.id,(x.cents/100).toFixed(2),x.count,x.verified?'yes':'no',
        ((extra?.cents||0)/100).toFixed(2),extra?.count||0,((x.cents+(extra?.cents||0))/100).toFixed(2),[...(extra?.methods||[])].join(' | ')];
    })]);
  const paymentsCsv=csv([['logged_at_utc','buyer','discord_user_id','usd_paid','transaction_reference','provider_payment_key','discord_log_message'],...selectedPayments.map(x=>[nowUtc(x.date),x.customer.label,x.customer.id,(x.amountCents/100).toFixed(2),x.txnId,x.uniquePaymentKey||'',x.link])]);
  const auditCsv=csv([['reason','timestamp_utc','author_bot_id','discord_log_message','message_excerpt'],...(scan.audit||[]).slice(0,MAX_REPORT_CSV_ROWS).map(a=>[a.reason,a.timestamp,a.authorId,a.link,a.snippet])]);
  return {summary:summary.join('\n').slice(0,1960),buyersCsv,paymentsCsv,auditCsv,fullAuditCsv,fullAuditTruncated:scan.fullAuditTruncated,auditCount:(scan.audit||[]).length,
    auditTruncated:scan.auditTruncated,buyerCount:grouped.length,paymentCount:scan.records.length,ranked:selected,selectedCount:selected.length,complete:scan.complete,reconciled};
}

export function setupWhopReports({client,guildId,adminIds=[],ticketBotId='',paymentLogChannelId='',logger=console,getState=null,persist=null}={}){
  const allowed=new Set(adminIds.map(String).filter(x=>SNOWFLAKE.test(x)));
  // Both bot IDs confirmed by the Bloxburg Store administrator; retain any
  // existing ticket bot ID and optional additional log authors as well.
  const trusted=new Set([ticketBotId,...STORE_PAYMENT_LOG_BOT_IDS,
    ...String(process.env.PAYMENT_LOG_AUTHOR_IDS||'').split(',')].map(x=>clean(x)).filter(x=>SNOWFLAKE.test(x)));
  const busy=new Set();
  const recentRequests=new Map();
  function remember(userId,days,top){
    const entry={days,top,at:Date.now()};
    recentRequests.set(String(userId),entry);
    // Persist only requested settings, never buyer identities or payment rows.
    const state=getState?.();
    if(state){state.whopReportPreferences||={};state.whopReportPreferences[String(userId)]=entry;persist?.();}
  }
  function previous(userId){
    const last=recentRequests.get(String(userId))||getState?.()?.whopReportPreferences?.[String(userId)];
    return last && Date.now()-Number(last.at||0)<REPORT_CONTEXT_TTL ? last:null;
  }
  async function recoverPrevious(message){
    const known=previous(message.author.id);
    if(known)return known;
    // An earlier report may predate this update. Recover the owner's last explicit
    // Whop question from this same Discord channel, not another person's messages.
    try {
      const batch=await message.channel?.messages?.fetch?.({limit:40});
      const past=[...(batch?.values?.()||[])].filter(m=>m.id!==message.id &&
        m.author?.id===message.author.id && Number(m.createdTimestamp||0)>Date.now()-REPORT_CONTEXT_TTL &&
        isWhopBuyerRequest(m.content,m.channel?.name||message.channel?.name));
      past.sort((a,b)=>Number(b.createdTimestamp||0)-Number(a.createdTimestamp||0));
      if(past[0])return {days:requestedDays(past[0].content),top:requestedTop(past[0].content),at:Number(past[0].createdTimestamp)};
    }catch(e){logger.warn?.('[WHOP REPORT] Follow-up context unavailable',clean(e?.message||e));}
    return null;
  }
  async function authorized(userId,guild){
    if(allowed.has(String(userId)) || guild?.ownerId===String(userId))return true;
    // Real server Administrator permissions also qualify, not merely a role
    // whose name says Admin. Never accept an unverifiable claim from chat text.
    const member=await guild?.members?.fetch?.(String(userId)).catch(()=>null);
    return Boolean(member?.permissions?.has?.(1n<<3n)); // Administrator
  }
  async function sourceChannel(guild){
    const configured=String(paymentLogChannelId||process.env.PAYMENT_LOG_CHANNEL_ID||'').trim();
    if(!configured)await guild.channels.fetch().catch(()=>null);
    const channel=configured?await guild.channels.fetch(configured).catch(()=>null):
      [...guild.channels.cache.values()].filter(x=>x.name==='payment-logs'&&typeof x.messages?.fetch==='function')[0];
    if(!channel || channel.guildId!==guild.id || channel.name!=='payment-logs' || typeof channel.messages?.fetch!=='function')
      throw new Error('Could not locate the actual #payment-logs text channel. Set PAYMENT_LOG_CHANNEL_ID to its channel ID.');
    const self=guild.members?.me||await guild.members.fetchMe().catch(()=>null);
    if(self && channel.permissionsFor?.(self)){
      const p=channel.permissionsFor(self);
      // Native permissions as bigint bits; two required: ViewChannel(1<<10), ReadMessageHistory(1<<16).
      if(!p.has(1n<<10n) || !p.has(1n<<16n))throw new Error('Billy needs View Channel and Read Message History in #payment-logs.');
    }
    return channel;
  }
  function rankedMessages(ranked,count){
    const lines=ranked.slice(0,Math.min(count,100)).map((v,i)=>`${i+1}. ${defang(v.label)} — US$${(v.cents/100).toFixed(2)} (${v.count} payments)`);
    const chunks=[];let current='';
    for(const line of lines){
      if(current.length+line.length+1>1750){chunks.push(current);current='';}
      current+=line+'\n';
    }
    if(current)chunks.push(current);
    return chunks;
  }
  async function run(user,guild,days,ack,top=0){
    const id=String(user.id);
    if(!await authorized(id,guild)){await ack('This buyer report is restricted to verified server Administrators, the server owner and AI_ADMIN_USER_IDS.');return;}
    if(busy.has(id)){await ack('Your Whop report is already running.');return;}
    busy.add(id);
    try{
      if(!trusted.size)throw new Error('No trusted payment-log bot ID configured. Set STORE_TICKET_BOT_ID or PAYMENT_LOG_AUTHOR_IDS in Railway.');
      const channel=await sourceChannel(guild);
      const scan=await scanWhopChannel(channel,{days,guildId:guild.id,approvedBotIds:trusted,maxPages:days===null?MAX_LIFETIME_PAGES:MAX_PAGES,
        onProgress:({pages,visited,whop,other})=>logger.info?.('[WHOP FULL SCAN] progress',JSON.stringify({pages,visited,whop,other}))});
      const report=buildWhopReport(scan,days,top);
      const suffix=days===null?'lifetime':`last-${days}d`;
      const files=[
        {attachment:Buffer.from(report.buyersCsv,'utf8'),name:`whop-buyers-${suffix}.csv`},
        {attachment:Buffer.from(report.paymentsCsv,'utf8'),name:`whop-payment-evidence-${suffix}.csv`},
        {attachment:Buffer.from(report.auditCsv,'utf8'),name:`whop-skipped-and-review-${suffix}.csv`},
        {attachment:gzipSync(Buffer.from(report.fullAuditCsv,'utf8')),name:`payment-channel-all-messages-${suffix}.csv.gz`},
      ];
      // Confirm only when the actual DM succeeds. Reports never go into the guild.
      await user.send({content:report.summary,files,allowedMentions:{parse:[]}});
      remember(id,days,top);
      let extraFailure=false;
      // When top 100 is requested, don't make the user open a spreadsheet just
      // to see the names. CSV still provides ALL requested buyers (up to 1000).
      if(top>15 && report.ranked.length){
        for(const [i,chunk] of rankedMessages(report.ranked,top).entries()){
          try {await user.send({content:`**Whop buyer ranking (${i+1})**\n${chunk}`,allowedMentions:{parse:[]}});}
          catch(e){extraFailure=true;logger.warn?.('[WHOP REPORT] Extra ranked DM failed',clean(e?.message||e));break;}
        }
      }
      await ack(extraFailure
        ?'Whop buyer CSVs sent privately to your DMs, but the additional ranking messages were not all delivered. The CSV contains the selected buyers.'
        :'Whop buyer report sent privately to your DMs.').catch(e=>logger.warn?.('[WHOP REPORT] Public acknowledgement failed',clean(e?.message||e)));
      logger.info?.('[WHOP REPORT] delivered',JSON.stringify({adminId:id,days:days===null?'lifetime':days,
        requestedTop:top,pages:scan.pages,buyers:report.buyerCount,selected:report.selectedCount,
        whopPayments:report.paymentCount,otherUsdPaymentLogs:scan.otherRecords?.length||0,
        complete:scan.complete,ambiguous:scan.ambiguous,untrusted:scan.untrusted,
        websiteSync:scan.websiteSync,duplicates:scan.duplicates,possibleRepeats:scan.possibleRepeats,
        otherDuplicateCount:scan.otherDuplicateCount,auditTruncated:scan.auditTruncated}));
    }catch(error){
      const problem=clean(error?.message||error).slice(0,260);
      logger.error?.('[WHOP REPORT] failed',problem);
      await ack(`Whop buyer report **not delivered**: ${defang(problem)}. No private payment details were posted here.`);
    }finally{busy.delete(id);}
  }
  async function handleNaturalMessage(message){
    if(!message || message.author?.bot || (message.guild && message.guildId!==guildId))return false;
    const mentioned=message.mentions?.users?.has?.(client.user?.id);
    let replied=false;
    if(message.reference?.messageId){
      const prior=message.channel.messages?.cache?.get(message.reference.messageId)||await message.fetchReference?.().catch(()=>null);
      replied=prior?.author?.id===client.user?.id;
    }
    if(message.guild && !mentioned&&!replied)return false;
    const raw=String(message.content||'');
    const directRequest=isWhopBuyerRequest(raw,message.channel?.name);
    const followup=!directRequest && isReportRevision(raw);
    if(!directRequest&&!followup)return false;
    const guild=message.guild||client.guilds.cache.get(guildId)||await client.guilds.fetch(guildId).catch(()=>null);
    if(!guild)return false;
    // Only a direct Whop request, verified recent report context, or an explicit
    // lifetime correction can trigger a scan. Do not capture unrelated chats.
    const prior=await recoverPrevious(message);
    if(followup && !prior && !strongStandaloneRevision(raw))return false;
    const days=hasExplicitPeriod(raw)?requestedDays(raw):(prior ? prior.days : 21);
    const top=requestedTop(raw)||(prior?.top||0);
    const progress=message.guild ? await message.reply({
      content:`Checking Whop payment logs for ${days===null?'all available history':`the last ${days} days`}${top?`, ranking up to ${top} buyers`:''}. I will DM the report after the scan completes.`,
      allowedMentions:{parse:[],repliedUser:false},
    }).catch(()=>null) : null;
    await run(message.author,guild,days,async status=>{
      if(progress)return progress.edit({content:status,allowedMentions:{parse:[]}});
      await message.reply({content:status,allowedMentions:{parse:[],repliedUser:false}});
    },top);
    return true;
  }
  async function handleCommand(interaction){
    if(!interaction.inGuild?.() || interaction.guildId!==guildId)return interaction.reply({content:'Run this in the configured store server.',ephemeral:true});
    await interaction.deferReply({flags:64}); // MessageFlags.Ephemeral
    const period=interaction.options?.getString?.('period')||'days';
    const days=period==='lifetime'?null:(interaction.options?.getInteger?.('days')||21);
    const top=interaction.options?.getInteger?.('top')||0;
    await run(interaction.user,interaction.guild,days,async status=>interaction.editReply({content:status,allowedMentions:{parse:[]}}),top);
  }
  return {handleNaturalMessage,handleCommand};
}
