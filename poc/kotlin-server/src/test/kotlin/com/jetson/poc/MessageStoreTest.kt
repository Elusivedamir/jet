package com.jetson.poc

import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Assertions.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import java.util.concurrent.Executors

@SpringBootTest(webEnvironment=SpringBootTest.WebEnvironment.NONE, properties=["jet.worker.enabled=false"])
class MessageStoreTest @Autowired constructor(private val store:MessageStore,private val jdbc:JdbcTemplate) {
    @BeforeEach fun reset() {
        jdbc.execute("TRUNCATE delivery_receipts,recipient_inbox,delivery_outbox,messages,conversation_counters,conversation_members,conversations CASCADE")
        jdbc.execute("INSERT INTO conversations(id) VALUES('room-a'),('room-b')")
        jdbc.execute("INSERT INTO conversation_members(conversation_id,account_id) VALUES('room-a','alice'),('room-a','bob'),('room-b','alice'),('room-b','carol')")
    }

    @Test fun idempotentSendAndOutbox() {
        val first=store.send("alice","room-a","op-1","hello")
        val second=store.send("alice","room-a","op-1","hello")
        assertEquals(first.message_id,second.message_id)
        assertEquals(1,jdbc.queryForObject("SELECT count(*) FROM delivery_outbox",Int::class.java))
    }

    @Test fun operationKeyConflict() {
        store.send("alice","room-a","op-2","hello")
        assertThrows(ConflictException::class.java) { store.send("alice","room-a","op-2","changed") }
        assertThrows(ConflictException::class.java) { store.send("alice","room-b","op-2","hello") }
    }

    @Test fun concurrentRetryCreatesOneMessage() {
        val pool=Executors.newFixedThreadPool(12)
        try {
            val results=(1..12).map { pool.submit<Message> { store.send("alice","room-a","parallel","same") } }.map { it.get() }
            assertEquals(1,results.map { it.message_id }.toSet().size)
        } finally { pool.shutdownNow() }
    }

    @Test fun inboxAndAcknowledgementAreRecipientScoped() {
        val message=store.send("alice","room-a","delivery","payload")
        val claimed=store.claim()
        assertTrue(claimed.isNotEmpty())
        claimed.forEach { store.dispatch(it) }
        assertTrue(store.inbox("bob","room-a",0).any { it.message_id==message.message_id })
        store.acknowledge("bob",message.message_id)
        assertThrows(NotMemberException::class.java) { store.acknowledge("mallory",message.message_id) }
    }

    @Test fun expiredOutboxLeaseFencesStaleWorker() {
        store.send("alice","room-a","lease","fenced")
        val first=store.claim(1,1000).single()
        jdbc.update("UPDATE delivery_outbox SET lease_until=now()-interval '1 second' WHERE id=?",first.id)
        val second=store.claim(1,1000).single()
        assertNotEquals(first.leaseToken,second.leaseToken)
        assertThrows(IllegalStateException::class.java) { store.dispatch(first) }
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM recipient_inbox",Int::class.java))
        store.dispatch(second)
    }

    @Test fun expiredLeaseCannotDispatchOrRetryBeforeReclaim() {
        val message=store.send("alice","room-a","lease-expired","expired")
        val item=store.claim(1,1000).single()
        jdbc.update("UPDATE delivery_outbox SET lease_until=now()-interval '1 second' WHERE id=?",item.id)
        assertThrows(IllegalStateException::class.java) { store.dispatch(item) }
        assertThrows(IllegalStateException::class.java) { store.retry(item,RuntimeException("late failure")) }
        assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM recipient_inbox WHERE message_id=?",Int::class.java,message.message_id))
    }

    @Test fun parallelWorkersClaimDistinctRowsAndRetryLimitTerminates() {
        (1..10).forEach { store.send("alice","room-a","parallel-claim-$it","payload") }
        val pool=Executors.newFixedThreadPool(5)
        val items=try {
            (1..5).map { pool.submit<List<Claimed>> { store.claim(2,5000) } }.flatMap { it.get() }
        } finally { pool.shutdownNow() }
        assertEquals(10,items.size)
        assertEquals(10,items.map { it.id }.toSet().size)
        val terminal=items.first().copy(attempts=8)
        store.retry(terminal,RuntimeException("final injected failure"))
        assertEquals("terminal_failure",jdbc.queryForObject("SELECT state FROM delivery_outbox WHERE id=?",String::class.java,terminal.id))
    }


    @Test fun outboxInsertFailureRollsBackMessageAndSequenceAtomically() {
        jdbc.execute("CREATE OR REPLACE FUNCTION reject_delivery_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected outbox failure'; END; $$")
        jdbc.execute("CREATE TRIGGER reject_delivery_outbox_trigger BEFORE INSERT ON delivery_outbox FOR EACH ROW EXECUTE FUNCTION reject_delivery_outbox()")
        try {
            assertThrows(RuntimeException::class.java) { store.send("alice","room-a","rollback-op","must rollback") }
            assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM messages",Int::class.java))
            assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM delivery_outbox",Int::class.java))
            assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM conversation_counters",Int::class.java))
        } finally {
            jdbc.execute("DROP TRIGGER IF EXISTS reject_delivery_outbox_trigger ON delivery_outbox")
            jdbc.execute("DROP FUNCTION IF EXISTS reject_delivery_outbox()")
        }
    }


    @Test fun canonicalCursorParserRejectsAmbiguousNumbers() {
        listOf("01", "000", "+1", "-1", " 1", "1 ", "9223372036854775808").forEach { raw ->
            assertThrows(InvalidRequestException::class.java) { parseCanonicalCursor(raw) }
        }
        assertEquals(0L, parseCanonicalCursor("0"))
        assertEquals(7L, parseCanonicalCursor("7"))
    }
}
