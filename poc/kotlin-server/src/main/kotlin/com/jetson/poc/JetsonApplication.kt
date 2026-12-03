package com.jetson.poc

import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.runApplication
import org.springframework.boot.CommandLineRunner
import org.springframework.context.annotation.Bean
import org.springframework.core.io.ClassPathResource
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator
import org.springframework.scheduling.annotation.EnableScheduling
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.beans.factory.DisposableBean
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.annotation.JsonSerialize
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer
import org.springframework.stereotype.Service
import org.springframework.stereotype.Component
import org.springframework.beans.factory.annotation.Value
import org.springframework.dao.EmptyResultDataAccessException
import org.springframework.web.filter.OncePerRequestFilter
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.web.bind.annotation.*
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import java.sql.ResultSet
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.Callable
import java.util.concurrent.Executors

@SpringBootApplication
@EnableScheduling
class JetsonApplication {
    @Bean fun schemaRunner(dataSource: javax.sql.DataSource) = CommandLineRunner {
        ResourceDatabasePopulator(ClassPathResource("schema.sql")).execute(dataSource)
    }
}
fun main(args: Array<String>) { runApplication<JetsonApplication>(*args) }

data class Message(val message_id:String,val conversation_id:String,val sender_id:String,val operation_key:String,val payload:String,@get:JsonSerialize(using = ToStringSerializer::class) val position:Long)
data class SendRequest(val operation_key:String,val payload:String)
data class Claimed(val id:Long,val messageId:String,val recipientId:String,val leaseToken:String,val attempts:Int)

class ConflictException: RuntimeException()
class NotMemberException: RuntimeException()
class InvalidRequestException: RuntimeException()

private val canonicalCursorPattern = Regex("0|[1-9][0-9]*")

internal fun parseCanonicalCursor(raw: String): Long {
    if (!canonicalCursorPattern.matches(raw)) throw InvalidRequestException()
    return raw.toLongOrNull() ?: throw InvalidRequestException()
}

@Service
class MessageStore(private val jdbc:JdbcTemplate, manager:PlatformTransactionManager) {
    private val tx=TransactionTemplate(manager)
    private fun map(rs:ResultSet)=Message(rs.getString("message_id"),rs.getString("conversation_id"),rs.getString("sender_id"),rs.getString("operation_key"),rs.getString("payload"),rs.getLong("position"))

    fun send(sender:String,conversation:String,key:String,payload:String):Message {
        if(sender.isBlank()||conversation.isBlank()||key.isBlank()||payload.isBlank()) throw InvalidRequestException()
        return tx.execute {
            jdbc.query("SELECT pg_advisory_xact_lock(hashtextextended(?,0))",{_,_->Unit}, "$sender:$key")
            val member=jdbc.queryForObject("SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=? AND account_id=?)",Boolean::class.javaObjectType,conversation,sender) ?: false
            if(!member) throw NotMemberException()
            val old=jdbc.query("SELECT id AS message_id,conversation_id,sender_id,operation_key,payload,position FROM messages WHERE sender_id=? AND operation_key=?", {rs,_->map(rs)},sender,key)
            if(old.isNotEmpty()) {
                val m=old.first()
                if(m.conversation_id!=conversation||m.payload!=payload) throw ConflictException()
                return@execute m
            }
            val position=jdbc.queryForObject("INSERT INTO conversation_counters(conversation_id,last_position) VALUES(?,1) ON CONFLICT(conversation_id) DO UPDATE SET last_position=conversation_counters.last_position+1 RETURNING last_position",Long::class.javaObjectType,conversation)!!
            val id=UUID.randomUUID().toString()
            jdbc.update("INSERT INTO messages(id,conversation_id,sender_id,operation_key,payload,position) VALUES(?,?,?,?,?,?)",id,conversation,sender,key,payload,position)
            val recipients=jdbc.queryForList("SELECT account_id FROM conversation_members WHERE conversation_id=? AND account_id<>? ORDER BY account_id",String::class.java,conversation,sender)
            if(recipients.size!=1) throw InvalidRequestException()
            jdbc.update("INSERT INTO delivery_outbox(message_id,recipient_id) VALUES(?,?)",id,recipients[0])
            Message(id,conversation,sender,key,payload,position)
        } ?: error("transaction returned no message")
    }

    fun history(account:String,conversation:String,after:Long,limit:Int=50):List<Message> {
        if(account.isBlank()||conversation.isBlank()||after<0||limit !in 1..100) throw InvalidRequestException()
        val member=jdbc.queryForObject("SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=? AND account_id=?)",Boolean::class.javaObjectType,conversation,account) ?: false
        if(!member) throw NotMemberException()
        return jdbc.query("SELECT id AS message_id,conversation_id,sender_id,operation_key,payload,position FROM messages WHERE conversation_id=? AND position>? ORDER BY position LIMIT ?",{rs,_->map(rs)},conversation,after,limit)
    }

    fun claim(limit:Int=40,leaseMs:Long=30000):List<Claimed> {
        val token=UUID.randomUUID().toString()
        return jdbc.query("""WITH candidates AS (
            SELECT id FROM delivery_outbox WHERE available_at<=now()
            AND (state IN ('pending','retry_wait') OR (state='processing' AND lease_until<now()))
            ORDER BY id FOR UPDATE SKIP LOCKED LIMIT ?)
            UPDATE delivery_outbox o SET state='processing',attempt_count=o.attempt_count+1,
            lease_until=now()+(? * interval '1 millisecond'),lease_token=?,last_error=NULL
            FROM candidates WHERE o.id=candidates.id
            RETURNING o.id,o.message_id,o.recipient_id,o.lease_token,o.attempt_count""",
            {rs,_->Claimed(rs.getLong("id"),rs.getString("message_id"),rs.getString("recipient_id"),rs.getString("lease_token"),rs.getInt("attempt_count"))},limit,leaseMs,token)
    }

    fun dispatch(item:Claimed) {
        tx.execute {
            jdbc.update("""INSERT INTO recipient_inbox(message_id,recipient_id,conversation_id,position)
                SELECT id,?,conversation_id,position FROM messages WHERE id=?
                ON CONFLICT(message_id,recipient_id) DO NOTHING""",item.recipientId,item.messageId)
            val count=jdbc.update("""UPDATE delivery_outbox SET state='completed',completed_at=now(),lease_until=NULL,lease_token=NULL
                WHERE id=? AND state='processing' AND lease_token=? AND lease_until>clock_timestamp()""",item.id,item.leaseToken)
            if(count!=1) error("outbox lease lost")
        }
    }

    fun retry(item:Claimed,error:Throwable) {
        val terminal=item.attempts>=8
        val delay=if(terminal) 0L else minOf(1L shl item.attempts,256L)*1000
        val count=jdbc.update("""UPDATE delivery_outbox SET state=?,available_at=now()+(? * interval '1 millisecond'),
            lease_until=NULL,lease_token=NULL,last_error=? WHERE id=? AND state='processing' AND lease_token=? AND lease_until>clock_timestamp()""",
            if(terminal)"terminal_failure" else "retry_wait",delay,error.message.orEmpty().take(500),item.id,item.leaseToken)
        if(count!=1) error("outbox lease lost while retrying")
    }

    fun inbox(account:String,conversation:String,after:Long):List<Message> {
        if(account.isBlank()||conversation.isBlank()||after<0) throw InvalidRequestException()
        val member=jdbc.queryForObject("SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=? AND account_id=?)",Boolean::class.javaObjectType,conversation,account) ?: false
        if(!member) throw NotMemberException()
        return jdbc.query("""SELECT m.id AS message_id,m.conversation_id,m.sender_id,m.operation_key,m.payload,m.position
            FROM recipient_inbox i JOIN messages m ON m.id=i.message_id
            WHERE i.recipient_id=? AND i.conversation_id=? AND i.position>? ORDER BY i.position LIMIT 50""",
            {rs,_->map(rs)},account,conversation,after)
    }

    fun acknowledge(account:String,message:String) {
        val count=jdbc.update("""INSERT INTO delivery_receipts(message_id,recipient_id)
            SELECT message_id,recipient_id FROM recipient_inbox WHERE message_id=? AND recipient_id=?
            ON CONFLICT(message_id,recipient_id) DO NOTHING""",message,account)
        if(count==0) {
            val exists=jdbc.queryForObject("SELECT EXISTS(SELECT 1 FROM delivery_receipts WHERE message_id=? AND recipient_id=?)",Boolean::class.javaObjectType,message,account)?:false
            if(!exists) throw NotMemberException()
        }
    }
}

@Service
@ConditionalOnProperty(name=["jet.worker.enabled"], havingValue="true", matchIfMissing=true)
class OutboxScheduler(
    private val store:MessageStore,
    @Value("\${DELIVERY_WORKER_BATCH_SIZE:40}") private val batchSize:Int,
    @Value("\${DELIVERY_WORKER_CONCURRENCY:4}") private val concurrency:Int,
    @Value("\${DELIVERY_WORKER_LEASE_MS:30000}") private val leaseMs:Long
) : DisposableBean {
    init {
        require(batchSize in 1..500)
        require(concurrency in 1..32 && concurrency <= batchSize)
        require(leaseMs in 1000..120000)
    }
    private val workers=Executors.newFixedThreadPool(concurrency)

    @Scheduled(fixedDelay=250)
    fun poll() {
        try {
            val items=store.claim(batchSize,leaseMs)
            val tasks=items.map { item ->
                Callable {
                    try { store.dispatch(item) }
                    catch(e:Exception) { store.retry(item,e) }
                }
            }
            workers.invokeAll(tasks).forEach { it.get() }
        } catch(_:Exception) { /* transient DB failure; next poll retries */ }
    }

    override fun destroy() {
        workers.shutdownNow()
    }
}

@Component
class TestIdentityGuard(
    private val jdbc:JdbcTemplate,
    private val rateLimits:RateLimitStore,
    @Value("\${JETSON_ALLOW_TEST_IDENTITY:false}") private val allowTestIdentity:Boolean,
    @Value("\${NODE_ENV:}") private val nodeEnv:String
) : OncePerRequestFilter() {
    private val bearerPattern=Regex("^Bearer ([A-Za-z0-9_-]{40,64})$")

    override fun doFilterInternal(
        request:HttpServletRequest,
        response:HttpServletResponse,
        filterChain:FilterChain
    ) {
        if(!request.requestURI.startsWith("/v1/")) {
            filterChain.doFilter(request,response)
            return
        }
        if(!enforceRateLimit(response,"ip:api:"+(request.remoteAddr ?: "unknown"),300.0,10.0)) return

        val authorization=request.getHeader("Authorization")
        val account = if(authorization != null) {
            bearerPattern.matchEntire(authorization)?.groupValues?.get(1)?.let { authenticate(it) }
        } else if(allowTestIdentity && !nodeEnv.equals("production", ignoreCase=true)) {
            request.getHeader("X-Test-Account")?.trim()?.takeIf { it.isNotEmpty() }
        } else null

        if(account.isNullOrBlank()) {
            response.status=401
            response.contentType="application/json"
            response.writer.write("""{"error":"authentication required"}""")
            return
        }
        if(!enforceRateLimit(response,"account:"+account,120.0,2.0)) return
        if(request.method.equals("POST",ignoreCase=true) &&
            Regex("^/v1/conversations/[^/]+/messages$").matches(request.requestURI) &&
            !enforceRateLimit(response,"account:message-write:"+account,30.0,1.0)) return

        request.setAttribute("authenticatedAccount",account)
        filterChain.doFilter(request,response)
    }

    private fun enforceRateLimit(
        response:HttpServletResponse,
        key:String,
        capacity:Double,
        refillPerSecond:Double
    ):Boolean {
        val result=try {
            rateLimits.consume(key,capacity,refillPerSecond)
        } catch(_:Exception) {
            response.status=503
            response.contentType="application/json"
            response.writer.write("""{"error":"temporarily unavailable"}""")
            return false
        }
        if(!result.allowed) {
            response.status=429
            response.setHeader("Retry-After",result.retryAfterSeconds.toString())
            response.contentType="application/json"
            response.writer.write("""{"error":"rate limit exceeded","retry_after_seconds":${result.retryAfterSeconds}}""")
            return false
        }
        return true
    }

    private fun authenticate(token:String):String? {
        val digest=MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8))
        val tokenHash=digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return try {
            jdbc.queryForObject(
                "SELECT a.id FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>now()",
                String::class.java,
                tokenHash
            )
        } catch(_:EmptyResultDataAccessException) {
            null
        }
    }
}

@RestController
class MessageController(private val store:MessageStore) {
    private val mapper=ObjectMapper()
    @GetMapping("/healthz") fun health():ResponseEntity<Void> = ResponseEntity.noContent().build()
    @PostMapping("/v1/conversations/{conversation}/messages")
    fun send(@RequestAttribute("authenticatedAccount") account:String,@PathVariable conversation:String,@RequestBody request:SendRequest):ResponseEntity<Message> =
        ResponseEntity.accepted().body(store.send(account,conversation,request.operation_key,request.payload))

    @GetMapping("/v1/conversations/{conversation}/messages")
    fun history(@RequestAttribute("authenticatedAccount") account:String,@PathVariable conversation:String,@RequestParam(defaultValue="0") after:String):List<Message> =
        store.history(account,conversation,parseCanonicalCursor(after))

    @GetMapping("/v1/conversations/{conversation}/events",produces=[MediaType.TEXT_EVENT_STREAM_VALUE])
    fun events(@RequestAttribute("authenticatedAccount") account:String,@PathVariable conversation:String,@RequestParam(defaultValue="0") after:String,@RequestHeader(value="Last-Event-ID",required=false) lastEventId:String?):StreamingResponseBody {
        store.inbox(account,conversation,0)
        val resume=if(lastEventId.isNullOrEmpty()) parseCanonicalCursor(after) else parseCanonicalCursor(lastEventId)
        return StreamingResponseBody { output ->
            var cursor=resume
            while(!Thread.currentThread().isInterrupted) {
                val messages=store.inbox(account,conversation,cursor)
                for(message in messages) {
                    val json=mapper.writeValueAsString(message)
                    output.write("id: ${message.position}\nevent: message\ndata: $json\n\n".toByteArray())
                    output.flush(); cursor=message.position
                }
                if(messages.isEmpty()) { output.write(": keepalive\n\n".toByteArray()); output.flush() }
                Thread.sleep(750)
            }
        }
    }

    @PostMapping("/v1/messages/{message}/ack")
    fun acknowledge(@RequestAttribute("authenticatedAccount") account:String,@PathVariable message:String):ResponseEntity<Void> {
        store.acknowledge(account,message); return ResponseEntity.noContent().build()
    }
}

@RestControllerAdvice
class ErrorAdvice {
    @ExceptionHandler(ConflictException::class) fun conflict()=ResponseEntity.status(409).body(mapOf("error" to "operation key conflict"))
    @ExceptionHandler(NotMemberException::class) fun forbidden()=ResponseEntity.status(403).body(mapOf("error" to "not a conversation member"))
    @ExceptionHandler(InvalidRequestException::class) fun invalid()=ResponseEntity.badRequest().body(mapOf("error" to "invalid request"))
}
