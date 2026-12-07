// Whop buyer report: deterministic, admin-ID-only, DM-only financial extraction.
// No customer details are sent to an LLM or stored in assistant memory.
// This module requires no new npm dependencies.
const SNOWFLAKE = /^\d{16,22}$/;
const DAY_MS = 86_400_000;
const MAX_PAGES = 160; // Bounded scans for recent-history requests.
// Lifetime searches can page further, but never silently claim to cover an unscanned history.
const MAX_LIFETIME_PAGES = Math.max(160, Math.min(2000, Number(process.env.WHOP_MAX_LIFETIME_PAGES || 1000) || 1000));
const REPORT_CONTEXT_TTL = 2 * 60 * 60 * 1000;
const MAX_REQUESTED_BUYERS = 1000;
const MAX_MATCHES = 12000;
const INTENT = /\b(?:buyers?|payers?|customers?|spenders?|people who (?:have )?paid|who paid|paid users?|purchases?|payments?)\b/i;
const ACTION = /\b(?:list|find|show|send|give|pull|export|fetch|collect|check|report|get|who|all|tell)\b/i;
const REFUND = /\b(?:refunded|refund completed|chargeback|chargeback received|payment reversed|reversed payment|voided|cancelled|canceled|failed|declined|pending|awaiting payment|invoice created)\b/i;
const POSITIVE = /\b(?:payment logged|payment received|payment successful|payment succeeded|payment completed|payment confirmed|paid order|completed purchase|purchase successful|paid invoice|sale logged|order paid)\b/i;
const FIELDS_AMOUNT = /^(?:paid\s*)?(?:amount|total paid|usd amount|payment total|charged amount|payment amount|price)$/i;
const FIELDS_BUYER = /^(?:customer|buyer|discord user|discord member|member|user|paid by|purchaser)$/i;
const FIELDS_METHOD = /^(?:payment method|method|processor|payment provider|provider|payment gateway)$/i;
const FIELDS_STATUS = /^(?:status|payment status|transaction status)$/i;
const FIELDS_DATE = /^(?:paid at|payment date|transaction date|logged at|date)$/i;
const FIELDS_TXN = /^(?:transaction id|payment id|order id|checkout id|invoice id|details|reference)$/i;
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
function normalizeField(s) {return clean(s).replace(/[*_`#:]/g,'').replace(/\s+/g,' ').toLowerCase();}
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
  // Components V2 uses separate bold labels and values; parse explicitly only known labels.
  const known=/^(customer|buyer|discord user|discord member|member|user|paid by|purchaser|payment method|method|processor|payment provider|provider|payment gateway|amount|total paid|usd amount|payment total|charged amount|payment amount|price|status|payment status|transaction status|paid at|payment date|transaction date|logged at|date|transaction id|payment id|order id|checkout id|invoice id|details|reference)$/i;
  const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  for(let i=0;i<lines.length;i++){
    const label=normalizeField(lines[i]);
    if(known.test(label) && lines[i+1] && !known.test(normalizeField(lines[i+1])))fields.push({key:label,value:lines[i+1]});
    const kv=lines[i].match(/^\*\*([^*]{3,40})\*\*\s*:\s*(.+)$/);
    if(kv && known.test(normalizeField(kv[1])))fields.push({key:normalizeField(kv[1]),value:kv[2]});
    const textKv=lines[i].match(/^([^:]{3,35}):\s*(.+)$/);
    if(textKv && known.test(normalizeField(textKv[1])))fields.push({key:normalizeField(textKv[1]),value:textKv[2]});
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
  if(mention)return {id:mention,label:`<@${mention}>`,verified:true};
  const plain=text.replace(/^\s*@[\s]*/,'@').replace(/\[.*?\]/g,'').trim().slice(0,100);
  if(!plain || /^(?:none|unknown|n\/a|anonymous|customer|user)$/i.test(plain))return null;
  return {id:'',label:defang(plain),verified:false};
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
  const hasWhop= /\bwhop\b/i.test(method) || /\bwhop\b/i.test(f.text);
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
  return {record:{date:stamp,customer,amountCents:price,txnId,link,sourceMessageId:message.id}};
}
export function isWhopBuyerRequest(text,channelName=''){
  const raw=clean(text).replace(/^\s*<@!?\d{16,22}>\s*/,'');
  if(!ACTION.test(raw)||!INTENT.test(raw))return false;
  const context=/\bwhop\b|\bpayment[- ]logs?\b|<#\d{16,22}>/i.test(raw) || normalizeField(channelName)==='payment-logs';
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
export async function scanWhopChannel(channel,{days=21,now=Date.now(),maxPages=MAX_PAGES,guildId,approvedBotIds=new Set()}={}){
  const cutoff=days===null ? 0 : now-days*DAY_MS;
  let before,visited=0,pages=0,ambiguous=0,excluded=0,complete=false;
  const records=[];const seen=new Set();
  for(let page=0;page<maxPages;page++){
    const batch=await channel.messages.fetch({limit:100,...(before?{before}:{})});
    const arr=[...(batch?.values?.()||[])].sort((a,b)=>Number(b.createdTimestamp||0)-Number(a.createdTimestamp||0) || (BigInt(b.id)>BigInt(a.id)?1:-1));
    if(!arr.length){complete=true;break;}
    pages++;let oldest=Infinity;
    for(const msg of arr){
      const stamp=Number(msg.createdTimestamp||0);oldest=Math.min(oldest,stamp);
      if(stamp<cutoff)continue;
      visited++;
      const parsed=parseWhopPayment(msg,guildId,cutoff,now,approvedBotIds);
      if(!parsed){excluded++;continue;}
      if(parsed.ambiguous){ambiguous++;continue;}
      const {record}=parsed;
      const key=record.txnId?`txn:${record.txnId.toLowerCase()}`:`msg:${record.sourceMessageId}`;
      if(seen.has(key))continue;
      seen.add(key);records.push(record);
      if(records.length>=MAX_MATCHES)break;
    }
    if(records.length>=MAX_MATCHES)break;
    if(arr.length<100||oldest<cutoff){complete=true;break;}
    // Page by the smallest Discord Snowflake ID, independent of parsed/logged timestamps.
    const oldestId=arr.reduce((min,m)=>BigInt(m.id)<BigInt(min)?m.id:min,arr[0].id);
    if(before===oldestId)break;
    before=oldestId;
  }
  records.sort((a,b)=>a.date-b.date);
  return {records,visited,pages,ambiguous,excluded,complete,cutoff,now};
}
export function buildWhopReport(scan,days,top=0){
  const buyers=new Map();
  for(const entry of scan.records){
    const key=entry.customer.id||`name:${entry.customer.label.toLowerCase()}`;
    const found=buyers.get(key)||{id:entry.customer.id,label:entry.customer.label,verified:entry.customer.verified,cents:0,count:0};
    found.cents+=entry.amountCents;found.count++;
    buyers.set(key,found);
  }
  const grouped=[...buyers.values()].sort((a,b)=>b.cents-a.cents||a.label.localeCompare(b.label));
  const requestedCount=Number.isSafeInteger(top)&&top>0 ? Math.min(top,MAX_REQUESTED_BUYERS) : 0;
  const selected=requestedCount ? grouped.slice(0,requestedCount) : grouped;
  const keys=new Set(selected.map(v=>v.id||`name:${v.label.toLowerCase()}`));
  const selectedPayments=scan.records.filter(p=>keys.has(p.customer.id||`name:${p.customer.label.toLowerCase()}`));
  const total=scan.records.reduce((sum,p)=>sum+p.amountCents,0);
  const money=cents=>'US$'+(cents/100).toFixed(2);
  const preview=selected.slice(0,15).map((v,i)=>`${i+1}. ${defang(v.label)} — ${money(v.cents)} (${v.count} payment${v.count!==1?'s':''})`).join('\n');
  const note=scan.complete?'Scanned through the requested range of available Discord log messages.':'**PARTIAL SCAN:** the page/payment cap was reached before all history could be checked. Rankings and totals may change with older logs.';
  const period=days===null?'lifetime (all available payment-log history)':`last ${days} days`;
  const range=days===null?`All available logs through ${nowUtc(scan.now)}`:`${nowUtc(scan.cutoff)} to ${nowUtc(scan.now)}`;
  const scope=requestedCount?`Requested top ${requestedCount}; found ${selected.length} of ${grouped.length} identified buyers.`:`All ${grouped.length} identified buyers included.`;
  const summary=[`**Whop buyer report — ${period}**`,
    `Range: ${range}.`,
    `**${grouped.length} buyers · ${scan.records.length} identified Whop log payments · ${money(total)} scanned total**`,
    scope,`Scanned ${scan.visited} recent messages across ${scan.pages} pages. ${scan.ambiguous} Whop-related messages skipped as unverified.`,note,
    selected.length?`**Highest-paying buyers by USD spent**\n${preview}`:'**No verified Whop payment entries were found.**',
    `The attached CSVs include ${selected.length} selected buyers and their payment evidence. Plain usernames are unverified; only Discord IDs are verified for identity.`,
    'Rankings reflect matching Discord payment logs, not independent Whop settlement verification. Deleted logs or unrecognized payment entries cannot be included.'];
  const buyersCsv=csv([['rank','buyer','discord_user_id','usd_total','payment_count','id_verified'],...selected.map((x,i)=>[i+1,x.label,x.id,(x.cents/100).toFixed(2),x.count,x.verified?'yes':'no'])]);
  const paymentsCsv=csv([['logged_at_utc','buyer','discord_user_id','usd_paid','transaction_reference','discord_log_message'],...selectedPayments.map(x=>[nowUtc(x.date),x.customer.label,x.customer.id,(x.amountCents/100).toFixed(2),x.txnId,x.link])]);
  return {summary:summary.join('\n').slice(0,1960),buyersCsv,paymentsCsv,buyerCount:grouped.length,paymentCount:scan.records.length,ranked:selected,selectedCount:selected.length,complete:scan.complete};
}

export function setupWhopReports({client,guildId,adminIds=[],ticketBotId='',paymentLogChannelId='',logger=console,getState=null,persist=null}={}){
  const allowed=new Set(adminIds.map(String).filter(x=>SNOWFLAKE.test(x)));
  const trusted=new Set([ticketBotId,...String(process.env.PAYMENT_LOG_AUTHOR_IDS||'').split(',')].map(x=>clean(x)).filter(x=>SNOWFLAKE.test(x)));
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
      const scan=await scanWhopChannel(channel,{days,guildId:guild.id,approvedBotIds:trusted,maxPages:days===null?MAX_LIFETIME_PAGES:MAX_PAGES});
      const report=buildWhopReport(scan,days,top);
      const suffix=days===null?'lifetime':`last-${days}d`;
      const files=[
        {attachment:Buffer.from(report.buyersCsv,'utf8'),name:`whop-buyers-${suffix}.csv`},
        {attachment:Buffer.from(report.paymentsCsv,'utf8'),name:`whop-payment-evidence-${suffix}.csv`},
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
      logger.info?.('[WHOP REPORT] delivered',JSON.stringify({adminId:id,days:days===null?'lifetime':days,requestedTop:top,pages:scan.pages,buyers:report.buyerCount,selected:report.selectedCount,payments:report.paymentCount,complete:scan.complete,ambiguous:scan.ambiguous}));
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
