import { createServer, IncomingMessage, ServerResponse } from "node:http";
import pg from "pg";
const { Pool } = pg;
import { Store, ConflictError, NotMemberError, ForbiddenError, InvalidRequestError } from "./store.js";
import { AuthStore, AuthError } from "./auth.js";
import { ContactsStore, ContactError } from "./contacts.js";
import { ChannelsStore, ChannelError } from "./channels.js";
import { CrmStore, CrmError } from "./crm.js";
import { ConsentStore, ConsentError } from "./consent.js";
import { CampaignStore, CampaignError } from "./campaigns.js";
import { RateLimitStore } from "./rate-limit.js";
import { SseConnectionRegistry } from "./sse-limits.js";
import { SseConnectionStore } from "./sse-store.js";

const poolMax=Number(process.env.DATABASE_POOL_MAX??"10");
if(!Number.isInteger(poolMax)||poolMax<4||poolMax>100) throw new Error("DATABASE_POOL_MAX must be between 4 and 100");
const pool = new Pool({connectionString:process.env.DATABASE_URL,max:poolMax});
const store = new Store(pool);
const auth = new AuthStore(pool);
const contacts = new ContactsStore(pool);
const channels = new ChannelsStore(pool);
const crm = new CrmStore(pool);
const consent = new ConsentStore(pool);
const campaigns = new CampaignStore(pool);
const rateLimits = new RateLimitStore(pool);
function boundedPositiveInt(name:string, fallback:number, min:number, max:number):number {
  const raw=process.env[name];
  const value=raw===undefined?fallback:Number(raw);
  if(!Number.isSafeInteger(value)||value<min||value>max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}
const sseMaxConnections=boundedPositiveInt("SSE_MAX_CONNECTIONS",1000,1,100000);
const sseMaxConnectionsPerAccount=boundedPositiveInt("SSE_MAX_CONNECTIONS_PER_ACCOUNT",5,1,100000);
const sseMaxConnectionsPerIp=boundedPositiveInt("SSE_MAX_CONNECTIONS_PER_IP",20,1,100000);
const sseConnections=new SseConnectionRegistry(
  sseMaxConnections,
  sseMaxConnectionsPerAccount,
  sseMaxConnectionsPerIp
);
const sseStore=new SseConnectionStore(pool,{
  maxGlobal:sseMaxConnections,
  maxPerAccount:sseMaxConnectionsPerAccount,
  maxPerPeer:sseMaxConnectionsPerIp
});
const sseMaxLifetimeMs=boundedPositiveInt("SSE_MAX_LIFETIME_MS",900000,60000,3600000);
const sseLeaseRenewalMs=10000;
const testRateLimitScale = process.env.NODE_ENV === "test"
  ? Number(process.env.JETSON_TEST_RATE_LIMIT_SCALE ?? "1")
  : 1;
if (!Number.isFinite(testRateLimitScale) || testRateLimitScale < 1 || testRateLimitScale > 10000) {
  throw new Error("JETSON_TEST_RATE_LIMIT_SCALE must be between 1 and 10000");
}
const schema = await (await import("node:fs/promises")).readFile(new URL("../schema.sql",import.meta.url),"utf8");
for (const statement of schema.split(";").map(s=>s.trim()).filter(Boolean)) await pool.query(statement);
const deliveryWorkerConcurrency=Number(process.env.DELIVERY_WORKER_CONCURRENCY??"4");
const deliveryWorkerBatchSize=Number(process.env.DELIVERY_WORKER_BATCH_SIZE??String(deliveryWorkerConcurrency*10));
if(!Number.isInteger(deliveryWorkerConcurrency)||deliveryWorkerConcurrency<1||deliveryWorkerConcurrency>32||
   deliveryWorkerConcurrency>poolMax-2||!Number.isInteger(deliveryWorkerBatchSize)||
   deliveryWorkerBatchSize<deliveryWorkerConcurrency||deliveryWorkerBatchSize>500) {
  throw new Error("invalid delivery worker configuration or insufficient DATABASE_POOL_MAX headroom");
}
const abort = new AbortController();
void store.runWorker(abort.signal,{batchSize:deliveryWorkerBatchSize,concurrency:deliveryWorkerConcurrency,leaseMs:30000});
void campaigns.runWorker(store,abort.signal);

function bearer(req:IncomingMessage):string {
  const value=req.headers.authorization;
  const match=typeof value==="string"?value.match(/^Bearer ([A-Za-z0-9_-]{40,64})$/):null;
  return match?.[1]??"";
}
// Test-only identity shim. It is disabled by default and cannot run in production.
async function account(req:IncomingMessage):Promise<string> {
  const token=bearer(req);
  if(token) return (await auth.authenticate(token))?.id??"";
  if(process.env.NODE_ENV==="production" || process.env.JETSON_ALLOW_TEST_IDENTITY!=="true") return "";
  const value=req.headers["x-test-account"];
  return typeof value==="string"?value.trim():"";
}
function json(res:ServerResponse,status:number,value:unknown) {
  res.writeHead(status,{"content-type":"application/json","cache-control":"no-store","pragma":"no-cache"});
  res.end(JSON.stringify(value));
}
async function body(req:IncomingMessage):Promise<Record<string,unknown>> {
  if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new InvalidRequestError();
  const chunks:Buffer[]=[];
  let size=0;
  for await (const chunk of req) {
    const part=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    size+=part.length;
    if(size>65536) throw new InvalidRequestError();
    chunks.push(part);
  }
  let parsed:unknown;
  try { parsed=JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new InvalidRequestError(); }
  if(!parsed || typeof parsed!=="object" || Array.isArray(parsed)) throw new InvalidRequestError();
  return parsed as Record<string,unknown>;
}
function requiredString(input:Record<string,unknown>,key:string,max:number):string {
  const value=input[key];
  if(typeof value!=="string"||value.length<1||value.length>max)throw new InvalidRequestError();
  return value;
}
async function enforceRateLimit(res:ServerResponse,key:string,capacity:number,refillPerSecond:number):Promise<boolean> {
  try {
    const result=await rateLimits.consume(
      key,
      capacity * testRateLimitScale,
      refillPerSecond * testRateLimitScale
    );
    if(result.allowed)return true;
    res.writeHead(429,{"content-type":"application/json","cache-control":"no-store","retry-after":String(result.retryAfterSeconds)});
    res.end(JSON.stringify({error:"rate limit exceeded",retry_after_seconds:result.retryAfterSeconds}));
    return false;
  } catch {
    // Fail closed: an unavailable shared limiter must not silently disable abuse controls.
    json(res,503,{error:"temporarily unavailable"});
    return false;
  }
}
const server=createServer(async(req,res)=>{
  try {
    const url=new URL(req.url??"/","http://localhost");
    if(req.method==="GET" && url.pathname==="/healthz"){res.writeHead(204);res.end();return;}
    if(url.pathname.startsWith("/v1/")) {
      // Use the transport peer address only. Forwarded headers are untrusted until
      // an explicit trusted-proxy deployment contract exists.
      const peer=req.socket.remoteAddress??"unknown";
      const authRoute=url.pathname==="/v1/auth/register" || url.pathname==="/v1/auth/login";
      if(!await enforceRateLimit(res,"ip:"+(authRoute?"auth":"api")+":"+peer,authRoute?10:300,authRoute?0.1:10))return;
    }

    if(req.method==="POST" && url.pathname==="/v1/auth/register") {
      const input=await body(req);
      const result=await auth.register(requiredString(input,"username",24),requiredString(input,"password",128),requiredString(input,"display_name",48));
      json(res,201,{account:result.account,access_token:result.token,token_type:"Bearer",expires_at:result.expires_at});return;
    }
    if(req.method==="POST" && url.pathname==="/v1/auth/login") {
      const input=await body(req);
      const result=await auth.login(requiredString(input,"username",24),requiredString(input,"password",128));
      json(res,200,{account:result.account,access_token:result.token,token_type:"Bearer",expires_at:result.expires_at});return;
    }

    const user=await account(req);
    if(!user){json(res,401,{error:"authentication required"});return;}
    if(!await enforceRateLimit(res,"account:"+user,120,2))return;
    if(req.method==="POST" && ((url.pathname.startsWith("/v1/conversations/") && url.pathname.endsWith("/messages") && url.pathname.split("/").length===5) ||
       (url.pathname.startsWith("/v1/messages/") && url.pathname.endsWith("/forward") && url.pathname.split("/").length===5))) {
      if(!await enforceRateLimit(res,"account:message-write:"+user,30,1))return;
    }
    if(req.method==="POST" && url.pathname==="/v1/contacts/requests" &&
       !await enforceRateLimit(res,"account:contact-request:"+user,5,1/60))return;
    if(req.method==="POST" && url.pathname==="/v1/conversations/groups" &&
       !await enforceRateLimit(res,"account:group-create:"+user,5,1/60))return;
    if(req.method==="POST" && url.pathname==="/v1/channels" &&
       !await enforceRateLimit(res,"account:channel-create:"+user,3,1/300))return;
    if(req.method==="POST" && url.pathname==="/v1/business/campaigns" &&
       !await enforceRateLimit(res,"account:campaign-draft:"+user,5,1/60))return;
    // Costly discovery and fan-out operations have narrower account-scoped budgets.
    if(req.method==="GET" && url.pathname==="/v1/users/search" &&
       !await enforceRateLimit(res,"account:user-search:"+user,20,1/3))return;
    if(req.method==="GET" && url.pathname==="/v1/channels/search" &&
       !await enforceRateLimit(res,"account:channel-search:"+user,30,1/2))return;
    if(req.method==="GET" && /^\/v1\/conversations\/[^/]+\/search$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:message-search:"+user,30,1/2))return;
    if(req.method==="POST" && /^\/v1\/conversations\/[^/]+\/members$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:group-member-add:"+user,5,1/60))return;
    if(req.method==="POST" && /^\/v1\/channels\/[^/]+\/admins$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:channel-admin-add:"+user,5,1/60))return;
    if(req.method==="POST" && /^\/v1\/channels\/[^/]+\/join$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:channel-join:"+user,10,1/30))return;
    if(req.method==="POST" && /^\/v1\/business\/customers\/[^/]+\/notes$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:crm-note-create:"+user,30,1/10))return;
    if((req.method==="POST" || req.method==="DELETE") && /^\/v1\/messages\/[^/]+\/reactions$/.test(url.pathname) &&
       !await enforceRateLimit(res,"account:message-reaction:"+user,60,1))return;
    if(req.method==="POST" && url.pathname==="/v1/business/customers" &&
       !await enforceRateLimit(res,"account:crm-customer-create:"+user,30,1/10))return;
    if(req.method==="PATCH" && url.pathname.startsWith("/v1/business/customers/") &&
       url.pathname.split("/").length===5 &&
       !await enforceRateLimit(res,"account:crm-customer-update:"+user,60,1))return;
    if(req.method==="POST" && url.pathname.startsWith("/v1/contacts/requests/") &&
       (url.pathname.endsWith("/accept") || url.pathname.endsWith("/decline")) &&
       !await enforceRateLimit(res,"account:contact-request-response:"+user,20,1/3))return;
    if(req.method==="DELETE" &&
       ((url.pathname.startsWith("/v1/conversations/") && (url.pathname.endsWith("/membership") || (url.pathname.split("/").length===6 && url.pathname.includes("/members/")))) ||
        (url.pathname.startsWith("/v1/channels/") && url.pathname.endsWith("/membership"))) &&
       !await enforceRateLimit(res,"account:membership-change:"+user,10,1/10))return;
    if((req.method==="POST" && url.pathname.startsWith("/v1/conversations/") && url.pathname.endsWith("/pins")) ||
       (req.method==="DELETE" && url.pathname.startsWith("/v1/conversations/") && url.pathname.includes("/pins/"))) {
      if(!await enforceRateLimit(res,"account:conversation-pin:"+user,20,1/5))return;
    }
    if(req.method==="GET" && url.pathname==="/v1/me") {
      const me=await auth.me(user);
      if(!me){json(res,401,{error:"authentication required"});return;}
      json(res,200,{account:me});return;
    }
    if(req.method==="POST" && url.pathname==="/v1/auth/logout") {
      const token=bearer(req);
      if(token)await auth.logout(token);
      res.writeHead(204,{"cache-control":"no-store"});res.end();return;
    }
    if(req.method==="GET" && url.pathname==="/v1/me/business-offers") {
      json(res,200,await consent.getOfferPreference(user));return;
    }
    if(req.method==="PUT" && url.pathname==="/v1/me/business-offers") {
      const input=await body(req);
      if(typeof input.enabled!=="boolean") throw new InvalidRequestError();
      json(res,200,await consent.setOfferPreference(user,input.enabled));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/me/business-consents") {
      json(res,200,await consent.listBusinessConsents(user));return;
    }
    if(req.method==="PUT" && url.pathname==="/v1/me/business-consents") {
      const input=await body(req);
      if(typeof input.granted!=="boolean") throw new InvalidRequestError();
      json(res,200,await consent.setBusinessConsent(user,requiredString(input,"business_account_id",128),input.granted));return;
    }
    if(req.method==="POST" && url.pathname==="/v1/business/campaigns") {
      const input=await body(req);
      json(res,201,await campaigns.createDraft(user,requiredString(input,"title",100),requiredString(input,"body",4000)));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/business/campaigns") {
      json(res,200,await campaigns.listDrafts(user));return;
    }
    const campaignStatus=url.pathname.match(/^\/v1\/business\/campaigns\/([^/]+)\/status$/);
    if(req.method==="GET" && campaignStatus) {
      json(res,200,await campaigns.statusSummary(user,decodeURIComponent(campaignStatus[1]!)));return;
    }
    const campaignCancel=url.pathname.match(/^\/v1\/business\/campaigns\/([^/]+)$/);
    if(req.method==="PATCH" && campaignCancel) {
      const input=await body(req);
      json(res,200,await campaigns.updateDraft(user,decodeURIComponent(campaignCancel[1]!),requiredString(input,"title",100),requiredString(input,"body",4000)));return;
    }
    if(req.method==="DELETE" && campaignCancel) {
      json(res,200,await campaigns.cancelCampaign(user,decodeURIComponent(campaignCancel[1]!)));return;
    }
    const campaignPreview=url.pathname.match(/^\/v1\/business\/campaigns\/([^/]+)\/preview$/);
    if(req.method==="GET" && campaignPreview) {
      json(res,200,await campaigns.preview(user,decodeURIComponent(campaignPreview[1]!)));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/business/customers") {
      json(res,200,await crm.listCustomers(user));return;
    }
    if(req.method==="POST" && url.pathname==="/v1/business/customers") {
      const input=await body(req);
      json(res,201,await crm.createCustomer(user,requiredString(input,"username",24)));return;
    }
    const crmNotes=url.pathname.match(/^\/v1\/business\/customers\/([^/]+)\/notes$/);
    if(req.method==="GET" && crmNotes) {
      json(res,200,await crm.listNotes(user,decodeURIComponent(crmNotes[1]!)));return;
    }
    if(req.method==="POST" && crmNotes) {
      const input=await body(req);
      json(res,201,await crm.addNote(user,decodeURIComponent(crmNotes[1]!),requiredString(input,"body",4000)));return;
    }
    const crmCustomer=url.pathname.match(/^\/v1\/business\/customers\/([^/]+)$/);
    if(req.method==="PATCH" && crmCustomer) {
      const input=await body(req);
      json(res,200,await crm.updateStatus(user,decodeURIComponent(crmCustomer[1]!),requiredString(input,"status",24)));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/users/search") {
      const q=url.searchParams.get("q")??"";
      json(res,200,await contacts.search(user,q));return;
    }
    if(req.method==="POST" && url.pathname==="/v1/contacts/requests") {
      const input=await body(req);
      const request=await contacts.request(user,requiredString(input,"username",24));
      json(res,201,{request});return;
    }
    if(req.method==="GET" && url.pathname==="/v1/contacts/requests") {
      json(res,200,await contacts.requests(user));return;
    }
    const decline=url.pathname.match(/^\/v1\/contacts\/requests\/([^/]+)\/decline$/);
    if(req.method==="POST" && decline) {
      await contacts.decline(user,decodeURIComponent(decline[1]!));
      res.writeHead(204);res.end();return;
    }
    const accept=url.pathname.match(/^\/v1\/contacts\/requests\/([^/]+)\/accept$/);
    if(req.method==="POST" && accept) {
      const result=await contacts.accept(user,decodeURIComponent(accept[1]!));
      json(res,200,result);return;
    }
    if(req.method==="GET" && url.pathname==="/v1/contacts") {
      json(res,200,await contacts.list(user));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/channels/search") {
      json(res,200,await channels.search(url.searchParams.get("q")??""));return;
    }
    if(req.method==="POST" && url.pathname==="/v1/channels") {
      const input=await body(req);
      const description=input.description===undefined ? "" : typeof input.description==="string" ? input.description : (()=>{throw new InvalidRequestError();})();
      const channel=await channels.create(user,requiredString(input,"title",80),requiredString(input,"slug",32),
        typeof input.visibility==="string" ? input.visibility : "",description);
      json(res,201,channel);return;
    }
    const channelAdmins=url.pathname.match(/^\/v1\/channels\/([^/]+)\/admins$/);
    if(req.method==="POST" && channelAdmins) {
      const input=await body(req);
      await channels.addAdmin(user,decodeURIComponent(channelAdmins[1]!),requiredString(input,"username",24));
      res.writeHead(204);res.end();return;
    }
    const channelMembership=url.pathname.match(/^\/v1\/channels\/([^/]+)\/membership$/);
    if(req.method==="DELETE" && channelMembership) {
      await channels.leave(user,decodeURIComponent(channelMembership[1]!));
      res.writeHead(204);res.end();return;
    }
    const joinChannel=url.pathname.match(/^\/v1\/channels\/([^/]+)\/join$/);
    if(req.method==="POST" && joinChannel) {
      const input=await body(req);
      const inviteCode=input.invite_code===undefined ? "" : typeof input.invite_code==="string" ? input.invite_code : (()=>{throw new InvalidRequestError();})();
      json(res,200,await channels.join(user,decodeURIComponent(joinChannel[1]!),inviteCode));return;
    }
    const groupRoute=url.pathname.match(/^\/v1\/conversations\/([^/]+)$/);
    if(req.method==="PATCH" && groupRoute) {
      const input=await body(req);
      await contacts.renameGroup(user,decodeURIComponent(groupRoute[1]!),requiredString(input,"title",80));
      res.writeHead(204);res.end();return;
    }
    const groupMembers=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/members$/);
    if(req.method==="POST" && groupMembers) {
      const input=await body(req);
      if(!Array.isArray(input.usernames) || input.usernames.some(value=>typeof value!=="string")) throw new InvalidRequestError();
      json(res,200,await contacts.addGroupMembers(user,decodeURIComponent(groupMembers[1]!),input.usernames as string[]));return;
    }
    const removeGroupMember=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/members\/([^/]+)$/);
    if(req.method==="DELETE" && removeGroupMember) {
      await contacts.removeGroupMember(user,decodeURIComponent(removeGroupMember[1]!),decodeURIComponent(removeGroupMember[2]!));
      res.writeHead(204);res.end();return;
    }
    const leaveGroup=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/membership$/);
    if(req.method==="DELETE" && leaveGroup) {
      await contacts.leaveGroup(user,decodeURIComponent(leaveGroup[1]!));
      res.writeHead(204);res.end();return;
    }
    if(req.method==="POST" && url.pathname==="/v1/conversations/groups") {
      const input=await body(req);
      if(!Array.isArray(input.usernames) || input.usernames.some(value=>typeof value!=="string")) throw new InvalidRequestError();
      const group=await contacts.createGroup(user,requiredString(input,"title",80),input.usernames as string[]);
      json(res,201,group);return;
    }
    if(req.method==="GET" && url.pathname==="/v1/me/inbox") {
      const folder=url.searchParams.get("folder")??"primary";
      if(folder!=="primary" && folder!=="business_offers") throw new InvalidRequestError();
      const beforeCreatedAt=url.searchParams.get("before_created_at"), beforeMessageId=url.searchParams.get("before_message_id");
      const limit=Number(url.searchParams.get("limit")??50);
      if(!Number.isSafeInteger(limit)||limit<1||limit>100 || ((beforeCreatedAt===null)!==(beforeMessageId===null))) throw new InvalidRequestError();
      json(res,200,await store.listInbox(user,folder,beforeCreatedAt,beforeMessageId,limit));return;
    }
    if(req.method==="GET" && url.pathname==="/v1/conversations") {
      json(res,200,await contacts.conversations(user));return;
    }
    if(req.method==="POST" && url.pathname==="/v1/conversations/direct") {
      const input=await body(req);
      const conversation_id=await contacts.directConversation(user,requiredString(input,"username",24));
      json(res,200,{conversation_id});return;
    }
    const messageSearch=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/search$/);
    if(req.method==="GET" && messageSearch) {
      const query=url.searchParams.get("q")??"";
      const limit=Number(url.searchParams.get("limit")??20);
      if(!Number.isSafeInteger(limit)||limit<1||limit>50) throw new InvalidRequestError();
      json(res,200,await store.searchMessages(user,decodeURIComponent(messageSearch[1]!),query,limit));return;
    }
    const match=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/messages$/);
    if(req.method==="POST" && match) {
      const input=await body(req);
      if(typeof input.operation_key!=="string" || typeof input.payload!=="string" ||
         input.operation_key.length<1 || input.operation_key.length>200 ||
         input.payload.length<1 || input.payload.length>32768 ||
         (input.reply_to_message_id!==undefined && (typeof input.reply_to_message_id!=="string" || input.reply_to_message_id.length<1 || input.reply_to_message_id.length>128))) throw new InvalidRequestError();
      const message=await store.send(user,decodeURIComponent(match[1]!),input.operation_key,input.payload,(input.reply_to_message_id as string|undefined)??null);
      json(res,202,message);return;
    }
    if(req.method==="GET" && match) {
      const after=url.searchParams.get("after")??"0";
      const messages=await store.history(user,decodeURIComponent(match[1]!),after,50);
      json(res,200,messages);return;
    }
    const events=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/events$/);
    if(req.method==="GET" && events) {
      const conversation=decodeURIComponent(events[1]!);
      const rawCursor=req.headers["last-event-id"]??url.searchParams.get("after")??"0";
      if(typeof rawCursor!=="string")throw new InvalidRequestError();
      let cursor: string = rawCursor;
      // Verify membership before reserving a long-lived connection.
      await store.inbox(user,conversation,cursor,1);
      const peer=req.socket.remoteAddress??"unknown";
      let sharedAdmission:Awaited<ReturnType<SseConnectionStore["acquire"]>>;
      try {
        sharedAdmission=await sseStore.acquire(user,peer);
      } catch {
        json(res,503,{error:"SSE admission temporarily unavailable"});
        return;
      }
      if(!sharedAdmission.leaseId) {
        const status=sharedAdmission.rejectedBy==="global"?503:429;
        res.writeHead(status,{"content-type":"application/json","cache-control":"no-store","retry-after":"5"});
        res.end(JSON.stringify({error:"SSE connection limit reached",retry_after_seconds:5}));
        return;
      }
      const sharedLeaseId=sharedAdmission.leaseId;
      const admission=sseConnections.tryAcquire(user,peer);
      if(!admission.lease) {
        void sseStore.release(sharedLeaseId).catch(()=>undefined);
        const status=admission.rejectedBy==="global"?503:429;
        res.writeHead(status,{"content-type":"application/json","cache-control":"no-store","retry-after":"5"});
        res.end(JSON.stringify({error:"SSE connection limit reached",retry_after_seconds:5}));
        return;
      }
      res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache, no-transform","connection":"keep-alive","x-accel-buffering":"no"});
      let closed=false;
      let polling=false;
      let pollTimer:NodeJS.Timeout|undefined;
      let renewalTimer:NodeJS.Timeout|undefined;
      const cleanup=()=>{
        if(closed)return;
        closed=true;
        if(pollTimer)clearTimeout(pollTimer);
        if(renewalTimer)clearTimeout(renewalTimer);
        clearTimeout(lifetimeTimer);
        admission.lease!.release();
        void sseStore.release(sharedLeaseId).catch(()=>undefined);
      };
      const lifetimeTimer=setTimeout(()=>{cleanup();res.end();},sseMaxLifetimeMs);
      admission.lease!.setCloseHandler(()=>{cleanup();res.end();});
      const renewLease=async()=>{
        if(closed)return;
        try {
          if(!await sseStore.renew(sharedLeaseId)){cleanup();res.end();return;}
        } catch {
          cleanup();res.end();return;
        }
        if(!closed)renewalTimer=setTimeout(()=>void renewLease(),sseLeaseRenewalMs);
      };
      renewalTimer=setTimeout(()=>void renewLease(),sseLeaseRenewalMs);
      const poll=async()=>{
        if(closed||polling)return;
        polling=true;
        try {
          const messages=await store.inbox(user,conversation,cursor,25);
          if(closed)return;
          for(const message of messages) {
            const writable=res.write(`id: ${message.position}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`);
            cursor=String(message.position);
            // Do not accumulate an unbounded per-client response buffer. The client
            // reconnects from its last received Last-Event-ID after a slow-reader close.
            if(!writable){cleanup();res.end();return;}
          }
          if(!messages.length&&!res.write(": keepalive\n\n")) {
            cleanup();res.end();return;
          }
        } catch {
          cleanup();res.end();return;
        } finally {
          polling=false;
        }
        if(!closed)pollTimer=setTimeout(()=>void poll(),750);
      };
      res.on("close",cleanup);
      res.on("error",cleanup);
      void poll();
      return;
    }
    const messageEvents=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/updates$/);
    if(req.method==="GET" && messageEvents) {
      const after=Number(url.searchParams.get("after")??0);
      if(!Number.isSafeInteger(after)||after<0) throw new InvalidRequestError();
      json(res,200,await store.events(user,decodeURIComponent(messageEvents[1]!),after,100));return;
    }
    const forwardRoute=url.pathname.match(/^\/v1\/messages\/([^/]+)\/forward$/);
    if(req.method==="POST" && forwardRoute) {
      const input=await body(req);
      const target=requiredString(input,"target_conversation_id",128);
      const operationKey=requiredString(input,"operation_key",200);
      json(res,202,await store.forward(user,decodeURIComponent(forwardRoute[1]!),target,operationKey));return;
    }
    const pins=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/pins$/);
    if(req.method==="GET" && pins) {
      json(res,200,await store.pinnedMessages(user,decodeURIComponent(pins[1]!)));return;
    }
    if(req.method==="POST" && pins) {
      const input=await body(req);
      json(res,200,await store.pinMessage(user,decodeURIComponent(pins[1]!),requiredString(input,"message_id",128)));return;
    }
    const unpin=url.pathname.match(/^\/v1\/conversations\/([^/]+)\/pins\/([^/]+)$/);
    if(req.method==="DELETE" && unpin) {
      await store.unpinMessage(user,decodeURIComponent(unpin[1]!),decodeURIComponent(unpin[2]!));
      res.writeHead(204);res.end();return;
    }
    const messageEdit=url.pathname.match(/^\/v1\/messages\/([^/]+)$/);
    if(req.method==="PATCH" && messageEdit) {
      const input=await body(req);
      const payload=requiredString(input,"payload",32768);
      json(res,200,await store.editMessage(user,decodeURIComponent(messageEdit[1]!),payload));return;
    }
    if(req.method==="DELETE" && messageEdit) {
      await store.deleteMessage(user,decodeURIComponent(messageEdit[1]!));
      res.writeHead(204);res.end();return;
    }
    const reaction=url.pathname.match(/^\/v1\/messages\/([^/]+)\/reactions$/);
    if(req.method==="GET" && reaction) {
      json(res,200,await store.listReactions(user,decodeURIComponent(reaction[1]!)));return;
    }
    if(req.method==="POST" && reaction) {
      const input=await body(req);
      await store.addReaction(user,decodeURIComponent(reaction[1]!),requiredString(input,"emoji",32));
      res.writeHead(204);res.end();return;
    }
    if(req.method==="DELETE" && reaction) {
      const input=await body(req);
      await store.removeReaction(user,decodeURIComponent(reaction[1]!),requiredString(input,"emoji",32));
      res.writeHead(204);res.end();return;
    }
    const read=url.pathname.match(/^\/v1\/messages\/([^/]+)\/read$/);
    if(req.method==="POST" && read) {
      await store.markRead(user,decodeURIComponent(read[1]!));res.writeHead(204);res.end();return;
    }
    const readReceipts=url.pathname.match(/^\/v1\/messages\/([^/]+)\/read-receipts$/);
    if(req.method==="GET" && readReceipts) {
      json(res,200,await store.readReceipts(user,decodeURIComponent(readReceipts[1]!)));return;
    }
    const ack=url.pathname.match(/^\/v1\/messages\/([^/]+)\/ack$/);
    if(req.method==="POST" && ack) {
      await store.acknowledge(user,decodeURIComponent(ack[1]!));res.writeHead(204);res.end();return;
    }
    json(res,404,{error:"not found"});
  } catch(e) {
    if(e instanceof CampaignError) {
      if(e.code==="invalid") json(res,400,{error:"invalid campaign request"});
      else if(e.code==="not_entitled") json(res,403,{error:"campaigns are not enabled for this business"});
      else if(e.code==="conflict") json(res,409,{error:"campaign is no longer an editable draft or cannot be cancelled"});
      else json(res,404,{error:"campaign not found"});
    }
    else if(e instanceof ConsentError) {
      if(e.code==="invalid") json(res,400,{error:"invalid business consent request"});
      else if(e.code==="preference_disabled") json(res,409,{error:"enable business offers before granting sender consent"});
      else json(res,404,{error:"accepted contact not found"});
    }
    else if(e instanceof CrmError) {
      if(e.code==="invalid") json(res,400,{error:"invalid CRM request"});
      else if(e.code==="forbidden") json(res,403,{error:"CRM operation not permitted"});
      else json(res,404,{error:"CRM customer not found"});
    }
    else if(e instanceof ChannelError) {
      if(e.code==="invalid") json(res,400,{error:"invalid channel data"});
      else if(e.code==="exists") json(res,409,{error:"channel slug unavailable"});
      else if(e.code==="forbidden") json(res,403,{error:"channel operation not permitted"});
      else json(res,404,{error:"channel not found or invite invalid"});
    }
    else if(e instanceof ContactError) {
      if(e.code==="invalid") json(res,400,{error:"invalid request"});
      else if(e.code==="not_recipient") json(res,403,{error:"only the recipient can accept this request"});
      else if(e.code==="already_contact") json(res,409,{error:"already a contact"});
      else if(e.code==="reverse_pending") json(res,409,{error:"an incoming request already exists"});
      else if(e.code==="forbidden") json(res,403,{error:"group owner permission required"});
      else json(res,404,{error:"user or request not found"});
    }
    else if(e instanceof AuthError) {
      if(e.code==="exists")json(res,409,{error:"username unavailable"});
      else if(e.code==="invalid")json(res,400,{error:"invalid registration data"});
      else if(e.code==="rate_limited") json(res,429,{error:"too many login attempts; try again later"});
      else json(res,401,{error:"invalid credentials"});
    }
    else if(e instanceof ConflictError) json(res,409,{error:"operation key conflict"});
    else if(e instanceof ForbiddenError) json(res,403,{error:"operation not permitted"});
    else if(e instanceof NotMemberError) json(res,403,{error:"not a conversation member"});
    else if(e instanceof InvalidRequestError || e instanceof URIError) json(res,400,{error:"invalid request"});
    else json(res,500,{error:"internal error"});
  }
});
server.listen(Number(process.env.PORT??8081),"0.0.0.0");
process.on("SIGTERM",()=>{sseConnections.beginDrain();abort.abort();server.close(()=>void pool.end());});
