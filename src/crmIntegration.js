const crypto=require('node:crypto');
const fail=(message,statusCode=502)=>Object.assign(Error(message),{statusCode});
function range(query){
  const valid=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
  if(!valid(query.from)||!valid(query.to)||query.from>query.to||(Date.parse(query.to)-Date.parse(query.from))/86400000>89)throw fail('Período inválido; máximo de 90 dias.',400);
  return {from:query.from,to:query.to};
}
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function actionCount(actions,names){for(const name of names){const action=(actions||[]).find(row=>row.action_type===name);if(action)return nonnegative(action.value);}return 0;}
function nonnegative(value){const n=Number(value??0);if(!Number.isFinite(n)||n<0)throw fail('Métrica indisponível.');return n;}
function mediaUrl(value){if(typeof value!=='string'||value.length>4000)return null;try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&/(?:^|\.)(?:fbcdn\.net|fbsbx\.com|facebook\.com)$/i.test(url.hostname)?url.toString():null;}catch{return null;}}
function normalizeDay(row){if(row.spend==null||row.clicks==null||row.impressions==null)throw fail('Resposta incompleta da Meta.');return {day:row.date_start,spend:nonnegative(row.spend),clicks:nonnegative(row.clicks),impressions:nonnegative(row.impressions),
  metaLeads:actionCount(row.actions,['lead','onsite_conversion.lead_grouped','offsite_conversion.fb_pixel_lead']),
  conversations:actionCount(row.actions,['onsite_conversion.messaging_conversation_started_7d','messaging_conversation_started'])};}
const RESULT_PRIORITY=['purchase','omni_purchase','lead','offsite_conversion.fb_pixel_lead','onsite_conversion.lead_grouped','onsite_conversion.messaging_conversation_started_7d','messaging_conversation_started','landing_page_view','instagram_profile_visit','onsite_conversion.view_content','follow','link_click','omni_post_engagement','page_engagement','post_engagement','video_view','comment','like'];
function primaryResult(actions,reach){
  for(const type of RESULT_PRIORITY){const action=(actions||[]).find(row=>row.action_type===type);if(action&&nonnegative(action.value)>0)return {results:nonnegative(action.value),resultType:type};}
  const other=(actions||[]).filter(row=>!['omni_initiated_checkout','omni_add_to_cart'].includes(row.action_type)).map(row=>({type:row.action_type,value:nonnegative(row.value)})).filter(row=>row.value>0).sort((a,b)=>b.value-a.value)[0];
  return other?{results:other.value,resultType:other.type}:{results:nonnegative(reach),resultType:nonnegative(reach)>0?'reach':null};
}
function createIntegration({db,fetchImpl=fetch,env=process.env}) {
  async function authorize(reference,key){
    if(typeof reference!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reference)||typeof key!=='string'||!/^[a-f0-9]{64}$/i.test(key))throw fail('Conexão não autorizada.',401);
    const {rows}=await db.query(`SELECT t.reference,t.client_id,t.agency_id,t.meta_account_id,
      COALESCE(NULLIF(c.meta_access_token,''),a.meta_access_token) AS access_token
      FROM crm_read_links t JOIN clients c ON c.id=t.client_id AND c.agency_id=t.agency_id AND c.meta_account_id=t.meta_account_id
      JOIN agencies a ON a.id=t.agency_id
      WHERE t.reference=$1 AND t.access_key_hash=$2 AND t.revoked_at IS NULL`,[reference,hash(key)]);
    const link=rows[0];if(!link)throw fail('Conexão não autorizada.',401);
    if(!/^\d+$/.test(link.meta_account_id||'')||!link.access_token)throw fail('Conta de anúncios não configurada.',409);
    return link;
  }
  async function graph(path,token,query={}){
    const version=env.META_CRM_GRAPH_VERSION||'v27.0';
    if(!/^v\d+\.0$/.test(version))throw fail('Versão da integração não configurada.',503);
    const url=new URL(`https://graph.facebook.com/${version}/${path}`);
    for(const [key,value]of Object.entries(query))url.searchParams.set(key,value);
    let response;try{response=await fetchImpl(url,{method:'GET',headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(15000)});}catch{throw fail('A Meta está indisponível para consulta.');}
    const payload=await response.json().catch(()=>null);
    if(!response.ok||!payload||payload.error)throw fail('Não foi possível consultar os resultados da Meta.');
    return payload;
  }
  async function adBreakdown(link,period){
    const rows=[];let after;
    for(let page=0;page<10;page++){
      const payload=await graph(`act_${link.meta_account_id}/insights`,link.access_token,{level:'ad',fields:'ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,clicks,impressions,reach,actions,cpc,ctr',time_range:JSON.stringify({since:period.from,until:period.to}),limit:'500',...(after?{after}:{})});
      if(!Array.isArray(payload.data))throw fail('Detalhes dos anúncios indisponíveis.');
      for(const row of payload.data){
        const id=String(row.ad_id||'');if(!/^\d+$/.test(id))continue;
        const spend=nonnegative(row.spend),clicks=nonnegative(row.clicks),impressions=nonnegative(row.impressions),result=primaryResult(row.actions,row.reach);
        rows.push({id,name:String(row.ad_name||'Anúncio sem nome'),campaignId:String(row.campaign_id||''),campaignName:String(row.campaign_name||'Campanha sem nome'),adsetId:String(row.adset_id||''),adsetName:String(row.adset_name||'Conjunto sem nome'),spend,clicks,impressions,results:result.results,resultType:result.resultType,costPerResult:result.results>0?Math.round(spend/result.results*100)/100:null,ctr:row.ctr==null?(impressions?clicks/impressions*100:0):nonnegative(row.ctr),cpc:row.cpc==null?(clicks?spend/clicks:0):nonnegative(row.cpc)});
      }
      if(!payload.paging?.next)break;
      const next=payload.paging?.cursors?.after;if(!next||next===after||page===9)throw fail('Detalhes incompletos; reduza o período.');after=next;
    }
    const top=rows.sort((a,b)=>b.spend-a.spend||b.results-a.results).slice(0,30);
    const thumbnailRows=await Promise.all(top.slice(0,12).map(async ad=>{
      try{
        const detail=await graph(ad.id,link.access_token,{fields:'account_id,creative{thumbnail_url,image_url,object_story_spec,asset_feed_spec}'});
        if(String(detail.account_id)!==String(link.meta_account_id))return {...ad,thumbnailUrl:null};
        const creative=detail.creative||{},story=creative.object_story_spec||{},videoId=story.video_data?.video_id||creative.asset_feed_spec?.videos?.[0]?.video_id;
        const thumbnailUrl=mediaUrl(creative.image_url)||mediaUrl(creative.thumbnail_url);
        if(videoId&&/^\d{5,30}$/.test(String(videoId))){
          try{const video=await graph(String(videoId),link.access_token,{fields:'source,picture'});return {...ad,thumbnailUrl:mediaUrl(video.picture)||thumbnailUrl,mediaType:'video',mediaUrl:mediaUrl(video.source)};}catch{return {...ad,thumbnailUrl,mediaType:'video',mediaUrl:null};}
        }
        return {...ad,thumbnailUrl,mediaType:thumbnailUrl?'image':null,mediaUrl:mediaUrl(creative.image_url)};
      }catch{return {...ad,thumbnailUrl:null,mediaType:null,mediaUrl:null};}
    }));
    const withThumbnailById=new Map(thumbnailRows.map(ad=>[ad.id,ad]));
    return top.map(ad=>withThumbnailById.get(ad.id)||{...ad,thumbnailUrl:null});
  }
  async function preview(link,adId){
    if(typeof adId!=='string'||!/^\d{5,30}$/.test(adId))throw fail('Anúncio inválido.',400);
    const detail=await graph(adId,link.access_token,{fields:'account_id,creative{thumbnail_url,image_url,object_story_spec,asset_feed_spec}'});
    if(String(detail.account_id)!==String(link.meta_account_id))throw fail('Anúncio não pertence à conta vinculada.',404);
    const creative=detail.creative||{},story=creative.object_story_spec||{},videoId=story.video_data?.video_id||creative.asset_feed_spec?.videos?.[0]?.video_id;
    let mediaType='image',mediaUrlValue=mediaUrl(creative.image_url),posterUrl=mediaUrl(creative.image_url)||mediaUrl(creative.thumbnail_url);
    if(videoId&&/^\d{5,30}$/.test(String(videoId))){
      mediaType='video';
      try{const video=await graph(String(videoId),link.access_token,{fields:'source,picture'});mediaUrlValue=mediaUrl(video.source);posterUrl=mediaUrl(video.picture)||posterUrl;}catch{mediaUrlValue=null;}
    }
    if(!mediaUrlValue)throw fail('A Meta não disponibilizou o arquivo de mídia original para este anúncio.',404);
    return {schemaVersion:1,reference:link.reference,adId,mediaType,mediaUrl:mediaUrlValue,posterUrl};
  }
  async function accountInsights(link,period){
    const days=[];let after;const seen=new Set();
    for(let page=0;page<10;page++){
      const payload=await graph(`act_${link.meta_account_id}/insights`,link.access_token,{fields:'date_start,date_stop,spend,clicks,impressions,actions',level:'account',time_increment:'1',time_range:JSON.stringify({since:period.from,until:period.to}),limit:'100',...(after?{after}:{})});
      if(!Array.isArray(payload.data))throw fail('Resposta incompleta da Meta.');
      for(const row of payload.data){const day=normalizeDay(row);if(day.day<period.from||day.day>period.to||!/^\d{4}-\d{2}-\d{2}$/.test(day.day||'')||seen.has(day.day))throw fail('Datas inconsistentes da Meta.');seen.add(day.day);days.push(day);}
      if(!payload.paging?.next)break;
      const next=payload.paging?.cursors?.after;if(!next||next===after||page===9)throw fail('Consulta incompleta; reduza o período.');after=next;
    }
    return days;
  }
  async function results(link,query){
    const period=range(query);
    const [account,days,adResult]=await Promise.all([
      graph(`act_${link.meta_account_id}`,link.access_token,{fields:'currency,timezone_name'}),
      accountInsights(link,period),
      adBreakdown(link,period).then(ads=>({ads,adsState:'available'})).catch(()=>({ads:[],adsState:'unavailable'}))
    ]);
    if(!/^[A-Z]{3}$/.test(account.currency||'')||typeof account.timezone_name!=='string')throw fail('Moeda ou fuso da conta indisponíveis.');
    try{new Intl.DateTimeFormat('pt-BR',{timeZone:account.timezone_name});}catch{throw fail('Fuso da conta indisponível.');}
    const totals={spend:0,clicks:0,impressions:0,metaLeads:0,conversations:0};
    for(const day of days)for(const field of Object.keys(totals))totals[field]+=day[field];
    totals.spend=Math.round(totals.spend*100)/100;
    const {ads,adsState}=adResult;
    return {schemaVersion:1,reference:link.reference,...period,currency:account.currency,timezone:account.timezone_name,totals,days:days.sort((a,b)=>a.day.localeCompare(b.day)),ads,adsState,updatedAt:new Date().toISOString()};
  }
  return {authorize,results,preview};
}
module.exports={range,hash,normalizeDay,primaryResult,createIntegration};
