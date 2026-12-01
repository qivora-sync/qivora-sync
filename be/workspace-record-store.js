/* QIVORA workspace-scoped record sync.
 * Separate tables keep personal sync isolated. Every operation verifies active membership.
 */
'use strict';
const Base = require('./sync-record-store');
const crypto = require('crypto');
const { validateBatch, MAX_PULL_LIMIT } = Base;

function httpError(status, code) { const e = new Error(code); e.status=status; e.code=code; return e; }
function safeInt(value, code='cursor-out-of-range') {
  const n=Number(value); if(!Number.isSafeInteger(n)||n<0) throw httpError(400,code); return n;
}
// Server-authored attribution is derived from the sync envelope. Clients must never persist it inside record data.
const SERVER_META_KEYS=Object.freeze(['createdBy','updatedBy','lastActorId','createdAt']);
const AUDIT_IGNORED_FIELDS=new Set(['id','receiptImage','receiptData','ocrText','rawOcr','rawText','imageData','thumbnail']);
function stripServerMeta(data) {
  if(!data||typeof data!=='object'||Array.isArray(data)) return data;
  const clean={...data}; for(const key of SERVER_META_KEYS) delete clean[key]; return clean;
}
function stable(value) {
  if(Array.isArray(value)) return '['+value.map(stable).join(',')+']';
  if(value && typeof value==='object') return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
async function assertMember(client, spaceId, userId, lock=false) {
  const r=await client.query(
    `SELECT role FROM qivora_shared_space_members
     WHERE space_id=$1 AND user_id=$2 AND status='active' ${lock?'FOR SHARE':''}`,
    [spaceId,userId]
  );
  if(!r.rowCount) throw httpError(403,'workspace-membership-required');
  return r.rows[0].role;
}
function validateTransferPairs(rawOps) {
  if(!Array.isArray(rawOps)) return;
  const groups=new Map();
  for(const op of rawOps){
    if(op?.collection!=='qv_records'||op?.deleted||!op?.data?.transferId)continue;
    const id=String(op.data.transferId);
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id).push(op);
  }
  for(const [id,pair] of groups){
    if(pair.length!==2)throw httpError(400,'workspace-transfer-pair-incomplete');
    const outgoing=pair.find(x=>x.data.type==='transfer_out'),incoming=pair.find(x=>x.data.type==='transfer_in');
    if(!outgoing||!incoming)throw httpError(400,'workspace-transfer-pair-invalid');
    const a=outgoing.data,b=incoming.data;
    const sameCurrency=String(a.currency)===String(b.currency);
    const rate=Number(a.exchangeRate),incomingRate=Number(b.exchangeRate);
    if(String(a.transferId)!==id||String(b.transferId)!==id||
       String(outgoing.recordId)===String(incoming.recordId)||String(a.id)===String(b.id)||
       !String(a.scope||'').trim()||!String(b.scope||'').trim()||String(a.scope)===String(b.scope)||
       String(a.relatedAccountId)!==String(b.scope)||String(b.relatedAccountId)!==String(a.scope)||
       String(a.date||'')!==String(b.date||'')||
       !Number.isFinite(Number(a.amount))||Number(a.amount)<=0||
       !Number.isFinite(Number(b.amount))||Number(b.amount)<=0||
       !/^[A-Z]{3}$/.test(String(a.currency||''))||!/^[A-Z]{3}$/.test(String(b.currency||''))||
       !Number.isFinite(rate)||rate<=0||!Number.isFinite(incomingRate)||incomingRate<=0||
       Math.abs(rate-incomingRate)>0.0000001||(sameCurrency&&Math.abs(rate-1)>0.0000001))
      throw httpError(400,'workspace-transfer-pair-invalid');
    const expected=Number((Number(a.amount)*(sameCurrency?1:rate)).toFixed(2));
    if(Math.abs(expected-Number(b.amount))>0.001)throw httpError(400,'workspace-transfer-pair-invalid');
  }
}

async function pushChanges(pool, spaceId, actorId, rawOps) {
  validateTransferPairs(rawOps);
  const ops=validateBatch(rawOps).map(op=>op.deleted?op:{...op,data:stripServerMeta(op.data)});
  const client=await pool.connect(), accepted=[],duplicates=[];
  try {
    await client.query('BEGIN');
    await assertMember(client,spaceId,actorId,true);
    await client.query(`INSERT INTO qivora_workspace_sync_cursors(space_id,last_cursor)
      VALUES($1,0) ON CONFLICT(space_id) DO NOTHING`,[spaceId]);
    const c=await client.query('SELECT last_cursor FROM qivora_workspace_sync_cursors WHERE space_id=$1 FOR UPDATE',[spaceId]);
    let cursor=safeInt(c.rows[0]?.last_cursor??0);
    for(const op of ops) {
      const prior=await client.query(`SELECT result FROM qivora_workspace_sync_operations
        WHERE space_id=$1 AND operation_id=$2`,[spaceId,op.opId]);
      const request={collection:op.collection,recordId:op.recordId,baseVersion:op.baseVersion,deleted:op.deleted,data:op.data};
      if(prior.rowCount) {
        const priorRequest=prior.rows[0].result.request;
        const priorNormalized=priorRequest&&!priorRequest.deleted?{...priorRequest,data:stripServerMeta(priorRequest.data)}:priorRequest;
        if(!priorRequest || stable(priorNormalized)!==stable(request)) {
          await client.query('ROLLBACK');
          return {conflict:true,reason:'idempotency-key-reused',operationId:op.opId};
        }
        const {request:_internal,...publicResult}=prior.rows[0].result;
        duplicates.push(publicResult); continue;
      }
      const currentResult=await client.query(`SELECT version,deleted,data,created_by,updated_by
        FROM qivora_workspace_sync_records WHERE space_id=$1 AND collection=$2 AND record_id=$3 FOR UPDATE`,
        [spaceId,op.collection,op.recordId]);
      const current=currentResult.rows[0]||{version:0,deleted:false,data:null};
      const version=safeInt(current.version??0,'record-version-out-of-range');
      if(version!==op.baseVersion) {
        await client.query('ROLLBACK');
        return {conflict:true,operationId:op.opId,collection:op.collection,recordId:op.recordId,
          expectedVersion:op.baseVersion,current:{version,deleted:Boolean(current.deleted),data:current.deleted?null:current.data}};
      }
      const next=version+1; cursor+=1;
      const createdBy=current.created_by||actorId;
      const beforeData=current.data||null;
      const change={cursor,operationId:op.opId,collection:op.collection,recordId:op.recordId,
        version:next,deleted:op.deleted,data:op.deleted?null:op.data,
        createdBy:String(createdBy),updatedBy:String(actorId)};
      await client.query(`INSERT INTO qivora_workspace_sync_records
        (space_id,collection,record_id,version,deleted,data,created_by,updated_by,updated_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,NOW())
        ON CONFLICT(space_id,collection,record_id) DO UPDATE SET
        version=EXCLUDED.version,deleted=EXCLUDED.deleted,data=EXCLUDED.data,
        updated_by=EXCLUDED.updated_by,updated_at=NOW()`,
        [spaceId,op.collection,op.recordId,next,op.deleted,op.deleted?null:JSON.stringify(op.data),createdBy,actorId]);
      await client.query(`INSERT INTO qivora_workspace_sync_changes
        (space_id,cursor,operation_id,collection,record_id,version,deleted,data,actor_id,created_by,created_at,before_data,after_data,event_type)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,NOW(),$11::jsonb,$12::jsonb,$13)`,
        [spaceId,cursor,op.opId,op.collection,op.recordId,next,op.deleted,op.deleted?null:JSON.stringify(op.data),actorId,createdBy,
          beforeData?JSON.stringify(beforeData):null,op.deleted?null:JSON.stringify(op.data),!beforeData?'create':op.deleted?'delete':'update']);
      await client.query(`INSERT INTO qivora_workspace_sync_operations(space_id,operation_id,result)
        VALUES($1,$2,$3::jsonb)`,
        [spaceId,op.opId,JSON.stringify({...change,ok:true,request})]);
      accepted.push(change);
    }
    if(accepted.length) {
      await client.query('UPDATE qivora_workspace_sync_cursors SET last_cursor=$2,updated_at=NOW() WHERE space_id=$1',[spaceId,cursor]);
      await client.query('SELECT pg_notify($1,$2)',['qivora_sync_updates',
        JSON.stringify({workspaceId:String(spaceId),cursor,kind:'workspace-record-changes'})]);
    }
    await client.query('COMMIT');
    return {ok:true,accepted,duplicates,cursor};
  } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { client.release(); }
}
async function pullChanges(pool,spaceId,userId,rawCursor,rawLimit=200) {
  const cursor=safeInt(rawCursor), limit=Math.min(MAX_PULL_LIMIT,Math.max(1,safeInt(rawLimit,'invalid-limit')||200));
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await assertMember(client,spaceId,userId,true);
    const r=await client.query(`SELECT cursor,operation_id,collection,record_id,version,deleted,data,
      actor_id,created_by,created_at FROM qivora_workspace_sync_changes
      WHERE space_id=$1 AND cursor>$2 ORDER BY cursor LIMIT $3`,[spaceId,cursor,limit+1]);
    const hasMore=r.rows.length>limit, rows=hasMore?r.rows.slice(0,limit):r.rows;
    const changes=rows.map(x=>({cursor:safeInt(x.cursor),operationId:x.operation_id,collection:x.collection,
      recordId:x.record_id,version:safeInt(x.version,'record-version-out-of-range'),deleted:Boolean(x.deleted),
      data:x.deleted?null:x.data,actorId:String(x.actor_id),createdBy:String(x.created_by),createdAt:x.created_at}));
    const c=await client.query('SELECT last_cursor FROM qivora_workspace_sync_cursors WHERE space_id=$1',[spaceId]);
    const serverCursor=safeInt(c.rows[0]?.last_cursor??0);
    await client.query('COMMIT');
    return {ok:true,changes,cursor:changes.length?changes[changes.length-1].cursor:cursor,serverCursor,hasMore};
  } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { client.release(); }
}
async function getHistory(pool,spaceId,userId,rawBeforeCursor='0',rawLimit='30',collection='qv_records') {
  const beforeCursor=safeInt(rawBeforeCursor,'invalid-history-cursor');
  const limit=Math.min(100,Math.max(1,safeInt(rawLimit,'invalid-history-limit')||30));
  if(collection!=='qv_records')throw httpError(400,'history-collection-not-supported');
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await assertMember(client,spaceId,userId,true);
    const result=await client.query(`SELECT c.cursor,c.operation_id,c.collection,c.record_id,c.version,c.deleted,
      c.actor_id,c.created_by,c.created_at,c.before_data,c.after_data,c.event_type,
      actor.email AS actor_email,creator.email AS creator_email,
      COALESCE(c.after_data->>'merchant',c.before_data->>'merchant',c.after_data->>'source',c.before_data->>'source','') AS record_label
      FROM qivora_workspace_sync_changes c
      LEFT JOIN qivora_users actor ON actor.id=c.actor_id
      LEFT JOIN qivora_users creator ON creator.id=c.created_by
      WHERE c.space_id=$1 AND c.collection=$2 AND ($3::bigint=0 OR c.cursor<$3)
      ORDER BY c.cursor DESC LIMIT $4`,[spaceId,collection,beforeCursor,limit+1]);
    const hasMore=result.rows.length>limit,rows=hasMore?result.rows.slice(0,limit):result.rows;
    const items=rows.map(row=>{
      const before=row.before_data&&typeof row.before_data==='object'?row.before_data:{};
      const after=row.after_data&&typeof row.after_data==='object'?row.after_data:{};
      const keys=new Set([...Object.keys(before),...Object.keys(after)]);
      const fields=[];
      for(const field of keys){
        if(AUDIT_IGNORED_FIELDS.has(field)||stable(before[field])===stable(after[field]))continue;
        fields.push({field,from:before[field]===undefined?null:before[field],to:after[field]===undefined?null:after[field]});
      }
      return {cursor:safeInt(row.cursor),operationId:row.operation_id,collection:row.collection,recordId:row.record_id,
        version:safeInt(row.version),eventType:row.event_type||(Number(row.version)===1?'create':row.deleted?'delete':'update'),
        deleted:Boolean(row.deleted),actorId:String(row.actor_id),actorEmail:row.actor_email||null,
        createdBy:String(row.created_by),creatorEmail:row.creator_email||null,createdAt:row.created_at,
        recordLabel:String(row.record_label||''),fields};
    });
    await client.query('COMMIT');
    return {ok:true,items,hasMore,nextBeforeCursor:items.length?items[items.length-1].cursor:null};
  } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { client.release(); }
}

async function getBootstrap(pool,spaceId,userId) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN'); await assertMember(client,spaceId,userId,true);
    const c=await client.query('SELECT last_cursor FROM qivora_workspace_sync_cursors WHERE space_id=$1',[spaceId]);
    const r=await client.query(`SELECT collection,record_id,version,deleted,data,created_by,updated_by
      FROM qivora_workspace_sync_records WHERE space_id=$1 ORDER BY collection,record_id`,[spaceId]);
    // Return only active members of this already-authorized workspace. This lets
    // clients render human-readable attribution without exposing UUIDs or emails
    // from unrelated accounts/workspaces.
    const membersResult=await client.query(`SELECT m.user_id,u.email,m.role,m.joined_at
      FROM qivora_shared_space_members m
      JOIN qivora_users u ON u.id=m.user_id
      WHERE m.space_id=$1 AND m.status='active'
      ORDER BY CASE WHEN m.role='owner' THEN 0 ELSE 1 END,m.joined_at,m.user_id`,[spaceId]);
    const records=r.rows.filter(x=>!x.deleted).map(x=>({collection:x.collection,id:x.record_id,
      version:safeInt(x.version),data:x.data,createdBy:String(x.created_by),updatedBy:String(x.updated_by)}));
    const tombstones=r.rows.filter(x=>x.deleted).map(x=>({collection:x.collection,recordId:x.record_id,version:safeInt(x.version)}));
    const members=membersResult.rows.map(x=>({userId:String(x.user_id),email:String(x.email),role:String(x.role)}));
    await client.query('COMMIT');
    return {ok:true,records,tombstones,members,cursor:safeInt(c.rows[0]?.last_cursor??0)};
  } catch(e) { await client.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { client.release(); }
}
module.exports={stripServerMeta,pushChanges,pullChanges,getBootstrap,getHistory,assertMember,validateTransferPairs};
